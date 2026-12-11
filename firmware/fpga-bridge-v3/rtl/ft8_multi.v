// FT8 channels (the ft8 design, 0.27): NCH of ft8_chan's spectrograms, each of its own 3 kHz
// sub-band, from one set of arithmetic. Each channel's rows are bit for bit those of an ft8_chan at
// its NCO (sim/tb_ft8m.v), apart from when they are taken (below).
//
// Shared: the mixer's multipliers and sine tables, the CIC's adders, the FIR's MAC and coefficients,
// the FFT (memory, multiplier, tables), the levels and the four row slots for the S3. Per channel:
// the NCO phase, the CIC's state (registers handed round as the channels take turns), the FIR's
// delay line and the ring of the last 1024 channel samples (block RAM, a channel's part each).
//
//   mix     each input sample is mixed NCH times, a channel a clock (nco_inc[32 c +: 32])
//   CIC     the same decimation for all: every 5th sample of every channel goes on
//   FIR     every 6th CIC output: the 288-tap MAC runs for channel 0, then 1, ...
//   ring    channel c's samples at [c * 1024 ...]
//   FFT     every 256 channel samples: channel 0 then (STG samples later) channel 1, then (STG
//           more) channel 2 ... one FFT, Hann and level pass takes ~83,000 clocks and a channel
//           sample comes every 33,750 (96 kHz input at 108 MHz), so each channel's FFT waits until
//           the one before it is done; its window is the 1024 samples ending STG * c samples
//           after the hop (1.25 ms * c at STG 4), so nothing in the ring is overwritten under it
//
// A row is ft8_chan's (epoch, hop, bins 64..963) with the channel's number at byte 902. A row that
// finds the four slots full, or whose turn comes too late, is lost (`lost`). Channels off (`enable`)
// still run their front end (the channels take turns in a fixed order); they make no rows, and
// channel 0's samples go out (`ch_valid`) only while it is on.
`timescale 1ns/1ps
`default_nettype none
module ft8_multi #(
    parameter integer NCH = 3,               // 2..4
    parameter integer STG = 4                // channel samples between one channel's FFT and the next's
) (
    input  wire        clk,
    input  wire        rst,
    input  wire        in_valid,
    input  wire [23:0] in_i,
    input  wire [23:0] in_q,
    input  wire [NCH-1:0]    enable,
    input  wire [32*NCH-1:0] nco_inc,
    input  wire [7:0]  ofs,
    input  wire        align,            // one clock: hop 0 starts now
    input  wire        pop,              // one clock: the oldest row is read
    input  wire        rewind,           // one clock: read the oldest row from its start
    input  wire        port_next,
    output reg  [7:0]  port_data,
    output reg  [2:0]  avail,
    output reg  [7:0]  lost,
    output reg  [7:0]  epoch,
    output reg  [7:0]  rows_made,
    output wire        ch_valid,         // one clock: a channel 0 sample, {I, Q} 18 bits each
    output wire [35:0] ch_data
);
    localparam [1:0] LAST = NCH - 1;

    // ── mix: NCH clocks per input sample, a channel each ──
    reg  [31:0] phr [0:NCH-1];            // the phases, the channel in turn at [0] (handed round)
    reg  [31:0] inc_r;                    // its increment, picked a clock ahead (timing)
    reg  [1:0]  ich;
    reg         iss;
    reg  [8:0]  ph;
    reg  signed [23:0] xi, xq;
    reg  [4:0]  mv;
    reg  [1:0]  mt0, mt1, mt2, mt3, mt4;  // the channel along the mixer's stages
    wire [15:0] sin_q, cos_q;
    wf_sin_rom u_sin (.clk(clk), .a(ph), .q(sin_q));
    wf_sin_rom u_cos (.clk(clk), .a(ph + 9'd128), .q(cos_q));
    reg  [15:0] sin_r, cos_r;
    always @(posedge clk) begin sin_r <= sin_q; cos_r <= cos_q; end
    reg  signed [39:0] p1, p2, p3, p4;
    reg  signed [24:0] mi, mq;
    wire signed [40:0] s12 = p1 + p2, s34 = p3 - p4;
    integer pi_;
    always @(posedge clk) begin
        mv <= {mv[3:0], iss};
        mt0 <= ich; mt1 <= mt0; mt2 <= mt1; mt3 <= mt2; mt4 <= mt3;
        if (rst) begin
            iss <= 1'b0; ich <= 2'd0;
            for (pi_ = 0; pi_ < NCH; pi_ = pi_ + 1) phr[pi_] <= 32'd0;
        end else begin
            if (in_valid) begin xi <= in_i; xq <= in_q; iss <= 1'b1; ich <= 2'd0; inc_r <= nco_inc[31:0]; end
            else if (iss) begin
                if (ich == LAST) iss <= 1'b0;
                else inc_r <= nco_inc[32 * (ich + 2'd1) +: 32];
                ich <= ich + 2'd1;
            end
            if (iss) begin
                ph <= phr[0][31:23];
                for (pi_ = 0; pi_ < NCH - 1; pi_ = pi_ + 1) phr[pi_] <= phr[pi_ + 1];
                phr[NCH-1] <= phr[0] + inc_r;
            end
        end
        if (mv[2]) begin
            p1 <= xi * $signed(cos_r);
            p2 <= xq * $signed(sin_r);
            p3 <= xq * $signed(cos_r);
            p4 <= xi * $signed(sin_r);
        end
        if (mv[3]) begin
            mi <= s12[39:15];
            mq <= s34[39:15];
        end
    end

    // ── CIC, / 5: the state of the channel in turn at [0], handed round ──
    localparam integer CW = 34;
    reg  signed [CW-1:0] ii1 [0:NCH-1], ii2 [0:NCH-1], ii3 [0:NCH-1];
    reg  signed [CW-1:0] iq1 [0:NCH-1], iq2 [0:NCH-1], iq3 [0:NCH-1];
    reg  signed [CW-1:0] di1 [0:NCH-1], di2 [0:NCH-1], di3 [0:NCH-1];
    reg  signed [CW-1:0] dq1 [0:NCH-1], dq2 [0:NCH-1], dq3 [0:NCH-1];
    reg  signed [CW-1:0] ci1, ci2, ci3, cq1, cq2, cq3;
    reg  [2:0] c5;
    reg  [4:0] cv;
    reg  [1:0] ct0, ct1, ct2, ct3, ct4;  // the channel along the combs
    reg  signed [CW+11:0] cs_i, cs_q;
    integer k;
    always @(posedge clk) begin
        cv <= {cv[3:0], 1'b0};
        ct1 <= ct0; ct2 <= ct1; ct3 <= ct2; ct4 <= ct3;
        if (rst) begin
            for (k = 0; k < NCH; k = k + 1) begin
                ii1[k] <= 0; ii2[k] <= 0; ii3[k] <= 0; iq1[k] <= 0; iq2[k] <= 0; iq3[k] <= 0;
                di1[k] <= 0; di2[k] <= 0; di3[k] <= 0; dq1[k] <= 0; dq2[k] <= 0; dq3[k] <= 0;
            end
            ci1 <= 0; ci2 <= 0; ci3 <= 0; cq1 <= 0; cq2 <= 0; cq3 <= 0;
            c5 <= 3'd0; cv <= 5'd0;
        end else begin
            if (mv[4]) begin                 // channel mt4's sample: its integrators at [0], to the end
                for (k = 0; k < NCH - 1; k = k + 1) begin
                    ii1[k] <= ii1[k+1]; ii2[k] <= ii2[k+1]; ii3[k] <= ii3[k+1];
                    iq1[k] <= iq1[k+1]; iq2[k] <= iq2[k+1]; iq3[k] <= iq3[k+1];
                end
                ii1[NCH-1] <= ii1[0] + mi; ii2[NCH-1] <= ii2[0] + ii1[0]; ii3[NCH-1] <= ii3[0] + ii2[0];
                iq1[NCH-1] <= iq1[0] + mq; iq2[NCH-1] <= iq2[0] + iq1[0]; iq3[NCH-1] <= iq3[0] + iq2[0];
                if (c5 == 3'd4) begin cv[0] <= 1'b1; ct0 <= mt4; end
                if (mt4 == LAST) c5 <= (c5 == 3'd4) ? 3'd0 : c5 + 3'd1;
            end
            // the combs: the channel just integrated is at the end (ii3[NCH-1]); each comb's delay
            // state turns round the same way, a channel a clock
            if (cv[0]) begin
                ci1 <= ii3[NCH-1] - di1[0]; cq1 <= iq3[NCH-1] - dq1[0];
                for (k = 0; k < NCH - 1; k = k + 1) begin di1[k] <= di1[k+1]; dq1[k] <= dq1[k+1]; end
                di1[NCH-1] <= ii3[NCH-1]; dq1[NCH-1] <= iq3[NCH-1];
            end
            if (cv[1]) begin
                ci2 <= ci1 - di2[0]; cq2 <= cq1 - dq2[0];
                for (k = 0; k < NCH - 1; k = k + 1) begin di2[k] <= di2[k+1]; dq2[k] <= dq2[k+1]; end
                di2[NCH-1] <= ci1; dq2[NCH-1] <= cq1;
            end
            if (cv[2]) begin
                ci3 <= ci2 - di3[0]; cq3 <= cq2 - dq3[0];
                for (k = 0; k < NCH - 1; k = k + 1) begin di3[k] <= di3[k+1]; dq3[k] <= dq3[k+1]; end
                di3[NCH-1] <= ci2; dq3[NCH-1] <= cq2;
            end
            if (cv[3]) begin cs_i <= ci3 * $signed(12'sd1049); cs_q <= cq3 * $signed(12'sd1049); end
        end
    end
    function signed [23:0] sat24(input signed [CW+11:0] v);
        if (v > 46'sd8388607)       sat24 = 24'sd8388607;
        else if (v < -46'sd8388607) sat24 = -24'sd8388607;
        else                        sat24 = v[23:0];
    endfunction
    wire signed [CW+11:0] cs_i_s = cs_i >>> 17, cs_q_s = cs_q >>> 17;

    // ── the FIR's delay lines (512 a channel) and the MAC ──
    reg [23:0] dl_i [0:NCH*512-1];
    reg [23:0] dl_q [0:NCH*512-1];
    reg [8:0]  dwp, dra;
    reg [1:0]  dwc, drc;
    reg [23:0] dli, dlq;
    reg        dwe;
    reg [23:0] dwi, dwq;
    always @(posedge clk) begin
        if (dwe) begin dl_i[{dwc, dwp}] <= dwi; dl_q[{dwc, dwp}] <= dwq; end
        dli <= dl_i[{drc, dra}];
        dlq <= dl_q[{drc, dra}];
    end
    reg  [8:0]  ca;
    wire [17:0] coef;
    ft8_fir_rom u_fir (.clk(clk), .a(ca), .q(coef));

    reg  [2:0] c6;
    reg        fir_go, fir_run;
    reg  [8:0] fbase, ft;
    reg  [1:0] fch;                        // the channel in the MAC
    reg  [3:0] fv;
    reg  signed [41:0] fpi, fpq;
    reg  signed [50:0] fai, faq;
    reg        fout;                       // one clock: fai/faq hold channel fch's new output
    always @(posedge clk) begin
        dwe <= 1'b0; fir_go <= 1'b0; fout <= 1'b0;
        if (rst) begin
            dwp <= 9'd0; c6 <= 3'd0; fir_run <= 1'b0; fv <= 4'd0; fch <= 2'd0;
        end else begin
            if (cv[4]) begin
                dwe <= 1'b1; dwc <= ct4; dwi <= sat24(cs_i_s); dwq <= sat24(cs_q_s);
                if (ct4 == LAST) begin
                    if (c6 == 3'd5) begin c6 <= 3'd0; fir_go <= 1'b1; end
                    else c6 <= c6 + 3'd1;
                end
            end
            if (dwe && dwc == LAST) dwp <= dwp + 9'd1;
            fv <= {fv[2:0], fir_run};
            if (fir_go && !fir_run) begin
                fir_run <= 1'b1; fbase <= dwp - 9'd1; ft <= 9'd0; fch <= 2'd0; fai <= 51'sd0; faq <= 51'sd0;
            end
            if (fir_run) begin
                drc <= fch; dra <= fbase - ft; ca <= ft;
                if (ft == 9'd287) fir_run <= 1'b0;
                ft <= ft + 9'd1;
            end
            if (fv[1]) begin fpi <= $signed(dli) * $signed(coef); fpq <= $signed(dlq) * $signed(coef); end
            if (fv[2]) begin fai <= fai + fpi; faq <= faq + fpq; end
            if (fv[3:2] == 2'b10) fout <= 1'b1;
            // a channel's output is out (taken this clock): the next channel's run
            if (fout && fch != LAST) begin
                fir_run <= 1'b1; ft <= 9'd0; fch <= fch + 2'd1; fai <= 51'sd0; faq <= 51'sd0;
            end
        end
    end
    function signed [17:0] sat18(input signed [50:0] v);
        if (v > 51'sd131071)       sat18 = 18'sd131071;
        else if (v < -51'sd131071) sat18 = -18'sd131071;
        else                       sat18 = v[17:0];
    endfunction
    wire signed [50:0] fai_s = fai >>> 20, faq_s = faq >>> 20;

    // ── the rings of channel samples ──
    reg [35:0] ring [0:NCH*1024-1];
    reg [9:0]  rwp, rra;
    reg [1:0]  rwc, rrc;
    reg [35:0] rrd;
    reg        rwe;
    reg [35:0] rwd;
    assign ch_valid = rwe && rwc == 2'd0 && enable[0];
    assign ch_data = rwd;
    always @(posedge clk) begin
        if (rwe) ring[{rwc, rwp}] <= rwd;
        rrd <= ring[{rrc, rra}];
    end

    // ── the FFT memory and tables ──
    reg [71:0] fram [0:1023];
    reg [9:0]  fra, fwa;
    reg [71:0] frd, fwd;
    reg        fwe;
    always @(posedge clk) begin
        if (fwe) fram[fwa] <= fwd;
        frd <= fram[fra];
    end
    reg  [9:0]  hna;
    wire [15:0] hann_q;
    ft8_hann_rom u_hann (.clk(clk), .a(hna), .q(hann_q));
    reg  [8:0]  twa;
    wire [35:0] tw_q;
    ft8_tw_rom u_tw (.clk(clk), .a(twa), .q(tw_q));
    reg  [5:0]  lga;
    wire [7:0]  lg_q;
    ft8_log_rom u_log (.clk(clk), .a(lga), .q(lg_q));

    // the rows for the S3: 4 slots of 1024 bytes
    reg [7:0]  obuf [0:4095];
    reg [11:0] owa;
    reg [7:0]  owd;
    reg        owe;
    reg [1:0]  wslot, rslot;
    reg [9:0]  rptr;
    always @(posedge clk) begin
        if (owe) obuf[owa] <= owd;
        port_data <= obuf[{rslot, rptr}];
    end

    function [9:0] bitrev10(input [9:0] v);
        bitrev10 = {v[0], v[1], v[2], v[3], v[4], v[5], v[6], v[7], v[8], v[9]};
    endfunction
    function [5:0] msb36(input [35:0] v);
        integer i;
        begin
            msb36 = 6'd0;
            for (i = 0; i < 36; i = i + 1) if (v[i]) msb36 = i[5:0];
        end
    endfunction

    // ── control ──
    localparam [5:0] S_IDLE = 6'd0,
                     C_A = 6'd1, C_B = 6'd2, C_C = 6'd3, C_D = 6'd4, C_E = 6'd5,
                     F_A = 6'd6, F_B = 6'd7, F_GA = 6'd8, F_GB = 6'd9,
                     F_M0 = 6'd10, F_M1 = 6'd11, F_M2 = 6'd12, F_M3 = 6'd13, F_M4 = 6'd14, F_M5 = 6'd15,
                     F_WA = 6'd16, F_WB = 6'd17,
                     G_RD = 6'd18, G_W = 6'd19, G_AB = 6'd20, G_MX = 6'd21, G_E = 6'd22, G_SH = 6'd23,
                     G_SQ = 6'd24, G_SUM = 6'd25, G_PE = 6'd26, G_PF = 6'd27, G_LUT = 6'd28, G_LQ = 6'd29,
                     G_V = 6'd30, G_WR = 6'd31, H_0 = 6'd32, H_1 = 6'd33, H_END = 6'd34,
                     F_WC = 6'd39, G_AC = 6'd40;
    reg [5:0]  st;
    reg [7:0]  hc;                         // channel samples into the current hop
    reg [7:0]  hop, row_hop, row_epoch;
    reg [NCH-1:0] pend;                    // channels whose FFT of this hop is still to come
    reg [7:0]  since;                      // channel samples since the hop
    reg [9:0]  b_rp;                       // the rings' oldest sample at the hop
    reg [1:0]  cch;                        // the channel in the FFT
    reg [9:0]  n;
    reg signed [33:0] wpi, wpq;
    reg [3:0]  stage;
    reg [8:0]  bj;
    wire [9:0]  half  = 10'd1 << stage;
    wire [8:0]  kk    = bj & (half[8:0] - 9'd1);
    wire [8:0]  grp   = bj >> stage;
    wire [10:0] a_sh  = {2'b0, grp} << (stage + 4'd1);
    wire [9:0]  a_adr = a_sh[9:0] | {1'b0, kk};
    wire [9:0]  b_adr = a_adr | half;
    wire [8:0]  tw_k  = kk << (4'd9 - stage);
    reg  signed [35:0] xa_re, xa_im, xb_re, xb_im;
    reg  signed [35:0] ma;
    reg  signed [17:0] mb;
    reg  signed [53:0] mp;
    always @(posedge clk) mp <= ma * mb;
    reg  signed [54:0] acc_re, acc_im;
    wire signed [35:0] t_re = acc_re[51:16];
    wire signed [35:0] t_im = acc_im[51:16];
    reg  signed [17:0] tw_c, tw_ns;
    always @(posedge clk) begin tw_c <= tw_q[35:18]; tw_ns <= -$signed(tw_q[17:0]); end
    reg [9:0]  j;
    reg [35:0] are, aim, amx;
    reg        n_re, n_im;
    reg [5:0]  e, sh, pe;
    reg [16:0] re17, im17;
    reg [33:0] sqr, sqi;
    reg [34:0] pw;
    reg [34:0] pwn;
    reg [5:0]  pf;
    reg [14:0] lq;
    reg [25:0] lv;
    wire [9:0] v10 = lv[25:16];
    wire [6:0] lexp = {1'b0, pe} + {sh, 1'b0};
    wire [10:0] vo = {1'b0, v10} - {3'd0, ofs};

    // the next channel due: the lowest pending one whose STG * c samples have come
    reg        due;
    reg [1:0]  due_c;
    integer    q;
    always @(*) begin
        due = 1'b0; due_c = 2'd0;
        for (q = NCH - 1; q >= 0; q = q - 1)
            if (pend[q] && since >= STG * q) begin due = 1'b1; due_c = q[1:0]; end
    end
    wire [9:0] due_off = STG * due_c;
    // the window's start for the channel in the FFT (STG * its number after the hop's)
    reg [9:0] due_off_r;
    always @(posedge clk) if (st == S_IDLE) due_off_r <= due_off;
    wire       sample_in = fout && fch == LAST;   // the last channel's sample of this instant
    // the MAC between instants: every channel's ring holds the same newest instant (mid-instant, the
    // channels before the MAC's have the next one already: a window's oldest sample gone)
    wire       mac_idle = !fir_run && fv == 4'd0 && !fout;

    always @(posedge clk) begin
        rwe <= 1'b0; fwe <= 1'b0; owe <= 1'b0;
        if (rst) begin
            st <= S_IDLE; rwp <= 10'd0; hc <= 8'd0; hop <= 8'd0; epoch <= 8'd0; pend <= {NCH{1'b0}}; since <= 8'd0;
            wslot <= 2'd0; rslot <= 2'd0; rptr <= 10'd0; avail <= 3'd0; lost <= 8'd0; rows_made <= 8'd0;
        end else begin
            // channel samples into the rings; every 256th instant completes a hop
            if (fout) begin
                rwe <= 1'b1; rwc <= fch;
                rwd <= {sat18(fai_s), sat18(faq_s)};
            end
            if (rwe && rwc == LAST) rwp <= rwp + 10'd1;
            if (sample_in) begin
                if (since != 8'hFF) since <= since + 8'd1;
                if (hc == 8'd255) begin
                    hc <= 8'd0;
                    if (pend != {NCH{1'b0}}) lost <= lost + 8'd1;      // a channel's turn never came
                    pend <= enable; since <= 8'd0;
                    b_rp <= rwp + 10'd1; row_hop <= hop; row_epoch <= epoch;
                    hop <= hop + 8'd1;
                end else hc <= hc + 8'd1;
            end
            if (align) begin hc <= 8'd0; hop <= 8'd0; epoch <= epoch + 8'd1; end

            // the S3's side
            if (rewind) rptr <= 10'd0;
            else if (port_next) rptr <= rptr + 10'd1;

            case (st)
                S_IDLE: if (due && mac_idle) begin
                    pend[due_c] <= 1'b0;
                    // its window's oldest sample is overwritten with the next instant: too late, or no slot
                    if (since != STG * due_c || avail == 3'd4) lost <= lost + 8'd1;
                    else begin cch <= due_c; rrc <= due_c; n <= 10'd0; st <= C_A; end
                end
                C_A: begin rra <= b_rp + due_off_r + n; hna <= n; st <= C_B; end
                C_B: st <= C_C;
                C_C: begin
                    wpi <= $signed(rrd[35:18]) * $signed({1'b0, hann_q});
                    wpq <= $signed(rrd[17:0]) * $signed({1'b0, hann_q});
                    st <= C_D;
                end
                C_D: begin
                    fwe <= 1'b1; fwa <= bitrev10(n);
                    fwd <= {{18{wpi[33]}}, wpi[33:16], {18{wpq[33]}}, wpq[33:16]};
                    n <= n + 10'd1;
                    if (n == 10'd1023) begin stage <= 4'd0; bj <= 9'd0; st <= F_A; end
                    else st <= C_A;
                end
                F_A:  begin fra <= a_adr; twa <= tw_k; st <= F_B; end
                F_B:  begin fra <= b_adr; st <= F_GA; end
                F_GA: begin xa_re <= frd[71:36]; xa_im <= frd[35:0]; st <= F_GB; end
                F_GB: begin xb_re <= frd[71:36]; xb_im <= frd[35:0]; st <= F_M0; end
                F_M0: begin ma <= xb_re; mb <= tw_c; st <= F_M1; end
                F_M1: begin ma <= xb_im; mb <= tw_ns; st <= F_M2; end
                F_M2: begin ma <= xb_re; mb <= tw_ns; acc_re <= mp; st <= F_M3; end
                F_M3: begin ma <= xb_im; mb <= tw_c; acc_re <= acc_re - mp; st <= F_M4; end
                F_M4: begin acc_im <= mp; xa_re <= xa_re + t_re; xb_re <= xa_re - t_re; st <= F_M5; end
                F_M5: begin acc_im <= acc_im + mp; st <= F_WA; end
                F_WA: begin xa_im <= xa_im + t_im; xb_im <= xa_im - t_im; st <= F_WB; end
                F_WB: begin fwe <= 1'b1; fwa <= a_adr; fwd <= {xa_re, xa_im}; st <= F_WC; end
                F_WC: begin
                    fwe <= 1'b1; fwa <= b_adr; fwd <= {xb_re, xb_im};
                    bj <= bj + 9'd1;
                    if (bj == 9'd511) begin
                        if (stage == 4'd9) st <= H_0;
                        else begin stage <= stage + 4'd1; st <= F_A; end
                    end else st <= F_A;
                end
                H_0: begin owe <= 1'b1; owa <= {wslot, 10'd0}; owd <= row_epoch; st <= H_1; end
                H_1: begin owe <= 1'b1; owa <= {wslot, 10'd1}; owd <= row_hop; j <= 10'd64; st <= G_RD; end
                G_RD:  begin fra <= j - 10'd512; st <= G_W; end
                G_W:   begin
                    // the row's channel (byte 902), with its first bin: in before the row is counted
                    if (j == 10'd64) begin owe <= 1'b1; owa <= {wslot, 10'd902}; owd <= {6'd0, cch}; end
                    st <= 6'd38;
                end
                6'd38: begin xa_re <= frd[71:36]; xa_im <= frd[35:0]; st <= G_AB; end
                G_AB:  begin
                    are <= xa_re[35] ? ~xa_re : xa_re; aim <= xa_im[35] ? ~xa_im : xa_im;
                    n_re <= xa_re[35]; n_im <= xa_im[35];
                    st <= G_AC;
                end
                G_AC:  begin are <= are + {35'd0, n_re}; aim <= aim + {35'd0, n_im}; st <= G_MX; end
                G_MX:  begin amx <= (are > aim) ? are : aim; st <= G_E; end
                G_E:   begin e <= msb36(amx); st <= G_SH; end
                G_SH:  begin sh <= (e > 6'd16) ? e - 6'd16 : 6'd0; st <= G_SQ; end
                G_SQ:  begin re17 <= (are >> sh); im17 <= (aim >> sh); st <= G_SUM; end
                G_SUM: begin sqr <= re17 * re17; sqi <= im17 * im17; st <= G_PE; end
                G_PE:  begin pw <= {1'b0, sqr} + {1'b0, sqi}; st <= G_PF; end
                G_PF:  begin pe <= msb36({1'b0, pw}); st <= G_LUT; end
                G_LUT: begin pwn <= pw << (6'd34 - pe); st <= G_LQ; end
                G_LQ:  begin lga <= pwn[33:28]; st <= G_V; end
                G_V:   st <= G_WR;
                G_WR:  begin lq <= {lexp, 8'd0} + {7'd0, lg_q}; st <= H_END; end
                H_END: begin lv <= lq * 26'd1541; st <= 6'd35; end
                6'd35: st <= 6'd36;
                6'd36: begin
                    owe <= 1'b1; owa <= {wslot, j - 10'd62};
                    owd <= (pw == 35'd0) ? 8'd0 : vo[10] ? 8'd0 : (vo[9:8] != 2'd0) ? 8'd255 : vo[7:0];
                    j <= j + 10'd1;
                    if (j == 10'd963) st <= 6'd37;
                    else st <= G_RD;
                end
                6'd37: begin
                    wslot <= wslot + 2'd1;
                    rows_made <= rows_made + 8'd1;
                    st <= S_IDLE;
                end
                default: st <= S_IDLE;
            endcase

            if (st == 6'd37 && !(pop && avail != 3'd0)) avail <= avail + 3'd1;
            else if (st != 6'd37 && pop && avail != 3'd0) avail <= avail - 3'd1;
            if (pop && avail != 3'd0) begin rslot <= rslot + 2'd1; rptr <= 10'd0; end
        end
    end
endmodule
`default_nettype wire
