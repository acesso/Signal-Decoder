// The station display's waterfall: one row of 256 colour indexes from the
// I/Q, computed here (nothing comes from the S3).
//
//   mix     I/Q times e^(-j phase), the phase advancing nco_inc per sample:
//           the frequency nco_inc * fs / 2^32 moves to the middle of the row
//   zoom    a 3rd-order CIC decimator by 2^zoom (0..6): span fs / 2^zoom
//   window  256 points, Hann
//   FFT     256-point radix-2, in place, 36-bit fixed point (no scaling: the
//           input is limited to 27 bits, so nothing can overflow)
//   level   L = 16 * log2(|X|), |X| ~ max + 3/8 min (one L unit = 0.376 dB)
//   row     the mean L of 2^avg_log FFTs per bin, then
//           idx = (L - floor) * gain_q4 / 16, clamped to 0..255.
//           All 256 bins, the lowest frequency first (pixel 128 is
//           the NCO frequency). The floor is the rows' mean level minus
//           3 dB, followed slowly (auto), or floor_l (manual).
//
// Frames that arrive while an FFT runs are skipped: the waterfall does not
// need contiguous blocks. At 96 kHz and zoom 4 one FFT is 42.7 ms of signal
// and takes ~20 k clocks.
`timescale 1ns/1ps
`default_nettype none
module wf_core (
    input  wire        clk,
    input  wire        rst,
    input  wire        in_valid,
    input  wire [23:0] in_i,
    input  wire [23:0] in_q,
    input  wire [31:0] nco_inc,
    input  wire [2:0]  zoom,           // 7 counts as 6
    input  wire [2:0]  avg_log,
    input  wire        manual_floor,
    input  wire [15:0] floor_l,
    input  wire [7:0]  gain_q4,
    output reg         row_ready,      // one clock: a new row is in the row buffer
    output reg  [15:0] floor_est,      // the auto floor, L units
    output reg  [7:0]  rows,           // rows made (wraps)
    input  wire [7:0]  row_addr,       // the row buffer's read port (1 clock)
    output reg  [7:0]  row_idx
);
    // ── mix ──
    reg  [31:0] phase;
    reg  [8:0]  ph;
    reg  signed [23:0] xi, xq;
    reg  [3:0]  mv;
    wire [15:0] sin_q, cos_q;
    wf_sin_rom u_sin (.clk(clk), .a(ph), .q(sin_q));
    wf_sin_rom u_cos (.clk(clk), .a(ph + 9'd128), .q(cos_q));
    reg  signed [39:0] p1, p2, p3, p4;
    reg  signed [24:0] mi, mq;
    wire signed [40:0] s12 = p1 + p2, s34 = p3 - p4;
    always @(posedge clk) begin
        mv <= {mv[2:0], in_valid};
        if (rst) phase <= 32'd0;
        else if (in_valid) begin
            xi <= in_i; xq <= in_q;
            ph <= phase[31:23];
            phase <= phase + nco_inc;
        end
        if (mv[1]) begin
            p1 <= xi * $signed(cos_q);
            p2 <= xq * $signed(sin_q);
            p3 <= xq * $signed(cos_q);
            p4 <= xi * $signed(sin_q);
        end
        if (mv[2]) begin
            mi <= s12[39:15];              // (I + jQ)(cos - j sin)
            mq <= s34[39:15];
        end
    end
    wire mix_valid = mv[3];

    // ── zoom: CIC, 3 stages, R = 2^z ──
    localparam integer CW = 43;           // 25 + 3 * 6
    wire [2:0] z = (zoom == 3'd7) ? 3'd6 : zoom;
    wire [6:0] rlast = (7'd1 << z) - 7'd1;
    reg  signed [CW-1:0] ii1, ii2, ii3, iq1, iq2, iq3;
    reg  signed [CW-1:0] di1, di2, di3, dq1, dq2, dq3;
    reg  signed [CW-1:0] ci1, ci2, ci3, cq1, cq2, cq3;
    reg  [6:0] dcnt;
    reg  [7:0] cv;
    always @(posedge clk) begin
        cv <= {cv[6:0], 1'b0};
        if (rst) begin
            ii1 <= 0; ii2 <= 0; ii3 <= 0; iq1 <= 0; iq2 <= 0; iq3 <= 0;
            di1 <= 0; di2 <= 0; di3 <= 0; dq1 <= 0; dq2 <= 0; dq3 <= 0;
            ci1 <= 0; ci2 <= 0; ci3 <= 0; cq1 <= 0; cq2 <= 0; cq3 <= 0;
            dcnt <= 7'd0; cv <= 8'd0;
        end else begin
            if (mix_valid) begin
                ii1 <= ii1 + mi; ii2 <= ii2 + ii1; ii3 <= ii3 + ii2;
                iq1 <= iq1 + mq; iq2 <= iq2 + iq1; iq3 <= iq3 + iq2;
                if (dcnt >= rlast) begin dcnt <= 7'd0; cv[0] <= 1'b1; end
                else dcnt <= dcnt + 7'd1;
            end
            if (cv[0]) begin ci1 <= ii3 - di1; di1 <= ii3; cq1 <= iq3 - dq1; dq1 <= iq3; end
            if (cv[1]) begin ci2 <= ci1 - di2; di2 <= ci1; cq2 <= cq1 - dq2; dq2 <= cq1; end
            if (cv[2]) begin ci3 <= ci2 - di3; di3 <= ci2; cq3 <= cq2 - dq3; dq3 <= cq2; end
        end
    end
    // unity gain for a tone is a shift of 3z; keep z/2 of it (the noise per
    // sample falls as the band narrows) and two more bits of resolution
    reg  [3:0] sh;
    always @(posedge clk) sh <= {z, 1'b0} + {1'b0, z} - {2'b0, z[2:1]};
    wire signed [CW+1:0] yi_w = $signed({ci3, 2'b00}) >>> sh;
    wire signed [CW+1:0] yq_w = $signed({cq3, 2'b00}) >>> sh;
    reg  signed [CW+1:0] ys_i, ys_q;
    function signed [26:0] sat27(input signed [CW+1:0] v);
        if (v > 45'sd67108863)       sat27 = 27'sd67108863;
        else if (v < -45'sd67108863) sat27 = -27'sd67108863;
        else                         sat27 = v[26:0];
    endfunction

    // ── the FFT memory: {re, im}, 36 bits each ──
    reg [71:0] fram [0:255];
    reg [7:0]  fra, fwa;
    reg [71:0] frd, fwd;
    reg        fwe;
    always @(posedge clk) begin
        if (fwe) fram[fwa] <= fwd;
        frd <= fram[fra];
    end
    // the level accumulators
    reg [17:0] accm [0:255];
    reg [7:0]  aca, awa;
    reg [17:0] acd, awd;
    reg        awe;
    always @(posedge clk) begin
        if (awe) accm[awa] <= awd;
        acd <= accm[aca];
    end
    // the row buffer
    reg [7:0] rowbuf [0:255];
    reg [7:0] rbwa, rbwd;
    reg       rbwe;
    always @(posedge clk) begin
        if (rbwe) rowbuf[rbwa] <= rbwd;
        row_idx <= rowbuf[row_addr];
    end

    reg  [7:0]  wn;                       // window position while collecting
    wire [15:0] hann_q;
    wf_hann_rom u_hann (.clk(clk), .a(wn), .q(hann_q));
    reg  [6:0]  twa;
    wire [35:0] tw_q;
    wf_tw_rom u_tw (.clk(clk), .a(twa), .q(tw_q));

    function [7:0] bitrev8(input [7:0] v);
        bitrev8 = {v[0], v[1], v[2], v[3], v[4], v[5], v[6], v[7]};
    endfunction

    // ── control ──
    localparam [4:0] S_COLLECT = 5'd0,
                     F_A = 5'd1, F_B = 5'd2, F_GA = 5'd3, F_GB = 5'd4,
                     F_M0 = 5'd5, F_M1 = 5'd6, F_M2 = 5'd7, F_M3 = 5'd8, F_M4 = 5'd9, F_M5 = 5'd10,
                     F_WA = 5'd11, F_WB = 5'd12,
                     G_RD = 5'd13, G_W = 5'd14, G_AB = 5'd15, G_MG = 5'd16, G_E = 5'd17, G_L = 5'd18, G_ACC = 5'd19,
                     R_RD = 5'd20, R_W = 5'd21, R_AV = 5'd22, R_MUL = 5'd23, R_WR = 5'd24, R_END = 5'd25,
                     G_CMP = 5'd26, G_L2 = 5'd27, R_SUB = 5'd28, G_Q = 5'd29;
    reg [4:0] st;

    // collecting: the windowed sample, written bit-reversed
    reg signed [26:0] wy_i, wy_q;
    reg signed [43:0] wp_i, wp_q;
    reg        [15:0] hann_r;
    always @(posedge clk) begin
        if (cv[3]) begin ys_i <= yi_w; ys_q <= yq_w; end
        if (cv[4]) begin wy_i <= sat27(ys_i); wy_q <= sat27(ys_q); end
        hann_r <= hann_q;                         // registered once more (timing)
        if (cv[6]) begin
            wp_i <= wy_i * $signed({1'b0, hann_r});
            wp_q <= wy_q * $signed({1'b0, hann_r});
        end
    end

    // butterfly addressing (DIT, bit-reversed input, natural-order output)
    reg  [2:0] stage;
    reg  [6:0] bj;
    wire [7:0] half  = 8'd1 << stage;
    wire [6:0] kk    = bj & (half[6:0] - 7'd1);
    wire [6:0] grp   = bj >> stage;
    wire [8:0] a_sh  = {2'b0, grp} << ({1'b0, stage} + 4'd1);
    wire [7:0] a_adr = a_sh[7:0] | {1'b0, kk};
    wire [7:0] b_adr = a_adr | half;
    wire [6:0] tw_k  = kk << (3'd7 - stage);

    reg  signed [35:0] xa_re, xa_im, xb_re, xb_im;
    reg  signed [35:0] ma;
    reg  signed [17:0] mb;
    reg  signed [53:0] mp;
    always @(posedge clk) mp <= ma * mb;
    reg  signed [54:0] acc_re, acc_im;
    wire signed [35:0] t_re = acc_re[51:16];
    wire signed [35:0] t_im = acc_im[51:16];
    wire signed [17:0] tw_ns = -$signed(tw_q[17:0]);

    // levels
    reg  [7:0]  m;                        // bin
    reg  [35:0] amx, amn, mag, abs_re, abs_im;
    reg  [71:0] frq;                           // the bin, registered out of the RAM (timing)
    reg  [3:0]  mfrac;
    reg  signed [18:0] ldiff;
    reg  [5:0]  e;
    reg  [9:0]  lv;
    reg  [6:0]  fcount;
    wire [6:0]  flast = (7'd1 << avg_log) - 7'd1;
    function [35:0] absv(input signed [35:0] v);
        absv = v[35] ? -v : v;
    endfunction
    function [5:0] msb36(input [35:0] v);
        integer i;
        begin
            msb36 = 6'd0;
            for (i = 0; i < 36; i = i + 1) if (v[i]) msb36 = i[5:0];
        end
    endfunction
    wire [35:0] mag_n = mag << (6'd35 - e);    // the top one at bit 35

    // the row
    reg  [7:0]  px;
    reg  [17:0] lavg;
    reg  signed [27:0] lprod;
    reg  [17:0] rsum;
    reg         have_floor;
    wire signed [18:0] fl_eff = manual_floor ? $signed({3'd0, floor_l}) : ($signed({3'd0, floor_est}) - 19'sd8);
    wire [15:0] navg = rsum[17:8];                // the mean of the 256 bins
    wire signed [17:0] fdiff = $signed({2'b0, navg}) - $signed({2'b0, floor_est});
    wire [15:0] fstep = {{2{fdiff[17]}}, fdiff[15:2]};

    always @(posedge clk) begin
        fwe <= 1'b0; awe <= 1'b0; rbwe <= 1'b0; row_ready <= 1'b0;
        if (rst) begin
            st <= S_COLLECT; wn <= 8'd0; stage <= 3'd0; bj <= 7'd0; m <= 8'd0; fcount <= 7'd0;
            px <= 8'd0; rsum <= 18'd0; floor_est <= 16'd0; have_floor <= 1'b0; rows <= 8'd0;
            fra <= 8'd0; aca <= 8'd0; twa <= 7'd0;
        end else case (st)
            S_COLLECT: if (cv[7]) begin
                fwe <= 1'b1;
                fwa <= bitrev8(wn);
                fwd <= {{7{wp_i[43]}}, wp_i[43:15], {7{wp_q[43]}}, wp_q[43:15]};
                wn  <= wn + 8'd1;
                if (wn == 8'd255) begin stage <= 3'd0; bj <= 7'd0; st <= F_A; end
            end
            // ── FFT ──
            F_A:  begin fra <= a_adr; twa <= tw_k; st <= F_B; end
            F_B:  begin fra <= b_adr; st <= F_GA; end
            F_GA: begin xa_re <= frd[71:36]; xa_im <= frd[35:0]; st <= F_GB; end
            F_GB: begin xb_re <= frd[71:36]; xb_im <= frd[35:0]; st <= F_M0; end
            // t = xb * (cos - j sin): four products through the one multiplier
            F_M0: begin ma <= xb_re; mb <= tw_q[35:18]; st <= F_M1; end
            F_M1: begin ma <= xb_im; mb <= tw_ns; st <= F_M2; end
            F_M2: begin ma <= xb_re; mb <= tw_ns; acc_re <= mp; st <= F_M3; end
            F_M3: begin ma <= xb_im; mb <= tw_q[35:18]; acc_re <= acc_re - mp; st <= F_M4; end
            F_M4: begin acc_im <= mp; st <= F_M5; end
            F_M5: begin acc_im <= acc_im + mp; st <= F_WA; end
            F_WA: begin fwe <= 1'b1; fwa <= a_adr; fwd <= {xa_re + t_re, xa_im + t_im}; st <= F_WB; end
            F_WB: begin
                fwe <= 1'b1; fwa <= b_adr; fwd <= {xa_re - t_re, xa_im - t_im};
                bj <= bj + 7'd1;
                if (bj == 7'd127) begin
                    if (stage == 3'd7) begin m <= 8'd0; st <= G_RD; end
                    else begin stage <= stage + 3'd1; st <= F_A; end
                end else st <= F_A;
            end
            // ── levels into the accumulators ──
            G_RD:  begin fra <= m; aca <= m; st <= G_W; end
            G_W:   st <= G_Q;
            G_Q:   begin frq <= frd; st <= G_AB; end
            G_AB:  begin abs_re <= absv(frq[71:36]); abs_im <= absv(frq[35:0]); st <= G_CMP; end
            G_CMP: begin
                if (abs_re > abs_im) begin amx <= abs_re; amn <= abs_im; end
                else begin amx <= abs_im; amn <= abs_re; end
                st <= G_MG;
            end
            G_MG:  begin mag <= amx + (amn >> 2) + (amn >> 3); st <= G_E; end
            G_E:   begin e <= msb36(mag); st <= G_L; end
            G_L:   begin mfrac <= mag_n[34:31]; st <= G_L2; end
            G_L2:  begin lv <= (mag == 36'd0) ? 10'd0 : {e, mfrac}; st <= G_ACC; end
            G_ACC: begin
                awe <= 1'b1; awa <= m;
                awd <= (fcount == 7'd0) ? {8'd0, lv} : acd + {8'd0, lv};
                m <= m + 8'd1;
                if (m == 8'd255) begin
                    if (fcount >= flast) begin fcount <= 7'd0; px <= 8'd0; rsum <= 18'd0; st <= R_RD; end
                    else begin fcount <= fcount + 7'd1; wn <= 8'd0; st <= S_COLLECT; end
                end else st <= G_RD;
            end
            // ── the row: pixel p shows bin p - 128 ──
            R_RD:  begin aca <= px + 8'd128; st <= R_W; end
            R_W:   st <= R_AV;
            R_AV:  begin lavg <= acd >> avg_log; st <= R_SUB; end
            R_SUB: begin ldiff <= $signed({1'b0, lavg}) - fl_eff; rsum <= rsum + lavg; st <= R_MUL; end
            R_MUL: begin lprod <= ldiff * $signed({1'b0, gain_q4}); st <= R_WR; end
            R_WR:  begin
                rbwe <= 1'b1; rbwa <= px;
                rbwd <= (lprod <= 0) ? 8'd0 : (lprod >= 28'sd4080) ? 8'd255 : lprod[11:4];
                px <= px + 8'd1;
                st <= (px == 8'd255) ? R_END : R_RD;
            end
            R_END: begin
                row_ready <= 1'b1;
                rows <= rows + 8'd1;
                if (!have_floor) begin floor_est <= navg; have_floor <= 1'b1; end
                else floor_est <= floor_est + fstep;
                wn <= 8'd0;
                st <= S_COLLECT;
            end
            default: st <= S_COLLECT;
        endcase
    end
endmodule
`default_nettype wire
