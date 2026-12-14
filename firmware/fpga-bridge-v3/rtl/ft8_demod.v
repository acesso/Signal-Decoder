// The deep FT8 decoder's demodulator (0.28): one candidate of a window, from the FT8 channels'
// samples in the DDR3 (ch_store) to the 79 x 8 symbol DFTs the S3 makes its bit metrics from. The
// model is esp32-cat-bridge/main/ft8_deep.c with ft8d_ds_mode 3 (the same integers, bit for bit:
// sim/tb_demod.v); on 24 recorded 40 m windows it decodes as the S3's FFT path (246 against 247).
//
//   A  downsampling to 200 Hz. The window's samples are read again for every stage 1 output (N1 of
//      them, reads of 32 beats: the DDR3's bandwidth instead of a delay line), mixed to the band's
//      middle (tone 3.5) by a 32-bit NCO and a 1,024-step sine table, and filtered by stage 1 (N1
//      taps, decimating by 16). Stage 2 (N2 taps at 200 Hz, the FFT path's sharp taper) runs from a
//      block RAM of stage 1's outputs. Its NY outputs y go to the DDR3, one a beat at YBASE: a run of
//      32 is then one read, wherever it starts.
//   B  the fine sync: the 21 Costas symbols' power at 11 fine frequencies x 21 starts, first every
//      other one, then the 8 neighbours of the best (coh_sync_fx). Each symbol is a read of 32 beats.
//   C  the 79 x 8 DFTs at the best start and frequency, {zr, zi} 24 bits each, one a beat at OBASE
//      + 0x800 obuf + 8 s + k, and all 8 tones' power in the Costas symbols (tot).
//
// Stage 1's samples outside the window (0 .. 47999) and stage 2's inputs outside 0 .. 2999 are 0, as
// in the model; so are symbols that start before 0 or end after 3000 (read, then zeroed). The DFTs
// turn from the band's middle: each is the float path's times a constant and (-1)^s.
//
// Runs in the DDR3's user clock as a client of ch_store: one request at a time (rq until rq_ack); a
// write's 8 beats are pulled from wd (wd_pull, the first at the ack); the reads' beats come on rd_v,
// in order. busy falls when the last DFTs are handed to the store: a read through it comes after
// them. 253,000 clocks a candidate (2.5 ms at 100 MHz), 92 % of it A's reads.
`timescale 1ns/1ps
`default_nettype none
module ft8_demod #(
    parameter integer N1   = 64,                // stage 1's taps (a multiple of 32, at most 64)
    parameter integer N2   = 65,                // stage 2's (odd, at most 127)
    parameter integer GAIN = 4,                 // bits of gain after stage 1
    parameter integer RB   = 18,                // the sample ring's beats, log2
    parameter [23:0] YBASE = 24'h042000,        // the y beats (past the ring and its 64 beats' copy)
    parameter [23:0] OBASE = 24'h043000         // the DFTs (two buffers: + 0, + 0x800)
) (
    input  wire         clk,
    input  wire         rst,
    input  wire         go,                     // one clock, while !busy
    input  wire [1:0]   ch,
    input  wire [RB-1:0] win,                   // the ring's beat of the window's sample 0
    input  wire [31:0]  step,                   // the mixer's phase step a sample (the band's middle)
    input  wire [31:0]  ph0,                    // its phase at sample 16 (ys - NZM) - N1 / 2 + 1
    input  wire signed [12:0] ys,               // the first y (200 Hz samples into the window): i0 - 11
    input  wire         obuf,
    output reg          busy,
    output reg  [51:0]  best,                   // the best start's Costas power
    output reg  [51:0]  tot,                    // all 8 tones' power in its Costas symbols
    output reg  [4:0]   bi,                     // the best start - ys (0 .. 22)
    output reg  [3:0]   bd,                     // the best fine step (0 .. 10: -2.5 .. +2.5 Hz)
    // ch_store's client port
    output reg          rq,
    output reg          rq_wr,
    output reg  [23:0]  rq_beat,
    output reg  [5:0]   rq_len,                 // beats - 1
    input  wire         rq_ack,
    input  wire         wd_pull,
    output wire [127:0] wd,
    input  wire         rd_v,
    input  wire [127:0] rd_d
);
    localparam integer NZM = (N2 - 1) / 2;      // stage 2's half length
    localparam integer NY  = 2552;              // 2 x 11 + 79 x 32 = 2550, to a multiple of 8
    localparam integer NZ  = NY + 2 * NZM;
    localparam integer NC  = N1 / 32;           // reads a stage 1 output
    localparam integer SH1 = 17 - GAIN;

    // to 18 bits, saturated: the top bits all the sign's, or the limit (no wide compares)
    function signed [17:0] sat18(input signed [29:0] v);
        sat18 = (&v[29:17] || ~|v[29:17]) ? v[17:0] : v[29] ? -18'sd131072 : 18'sd131071;
    endfunction
    function [9:0] rnd10(input [31:0] p);       // the nearest of 1,024 steps
        rnd10 = p[31:22] + {9'd0, p[21]};
    endfunction
    // tone k at fine step d, from the band's middle: (2k - 7) / 64 of a turn + (d - 5) 2^32 / 400
    function [31:0] tw_step(input [2:0] k, input [3:0] d);
        reg [31:0] ds;
        reg [5:0]  t;
        begin
            case (d)
                4'd0: ds = 32'hFCCCCCCE; 4'd1: ds = 32'hFD70A3D8; 4'd2: ds = 32'hFE147AE2;
                4'd3: ds = 32'hFEB851EC; 4'd4: ds = 32'hFF5C28F6; 4'd6: ds = 32'h00A3D70A;
                4'd7: ds = 32'h0147AE14; 4'd8: ds = 32'h01EB851E; 4'd9: ds = 32'h028F5C28;
                4'd10: ds = 32'h03333332; default: ds = 32'h00000000;
            endcase
            t = {2'd0, k, 1'b0} - 6'd7;
            tw_step = ds + {t, 26'd0};
        end
    endfunction

    // ── the tables ──
    // {sin, cos}(2 pi i / 1024) * 131071 for i < 512 (block RAM, one read); the other half is minus
    reg  [35:0] sinm [0:511];
    // stage 2's taps and stage 1's 32 different ones (LUTs: t and N1 - 1 - t share one; stage 2's in
    // LUTs too from 0.29, the ft8 design's block RAMs all taken)
    reg  signed [17:0] h2m [0:127] /* synthesis syn_romstyle = "distributed_rom" */;
    reg  signed [17:0] h1m [0:31] /* synthesis syn_romstyle = "distributed_rom" */;
`ifdef SIM
    initial begin $readmemh("dm_sin.hex", sinm); $readmemh("dm_h1.hex", h1m); $readmemh("dm_h2.hex", h2m); end
`else
    initial begin $readmemh("../../rtl/dm_sin.hex", sinm); $readmemh("../../rtl/dm_h1.hex", h1m); $readmemh("../../rtl/dm_h2.hex", h2m); end
`endif
    reg  [9:0]  sa;                             // the angle: the mixer's in A, the twiddles' in B and C
    reg  [35:0] sc_q;
    reg         sneg;
    always @(posedge clk) begin sc_q <= sinm[sa[8:0]]; sneg <= sa[9]; end
    wire signed [17:0] sn_q = sneg ? -$signed(sc_q[35:18]) : $signed(sc_q[35:18]);
    wire signed [17:0] cs_q = sneg ? -$signed(sc_q[17:0]) : $signed(sc_q[17:0]);
    reg  [5:0]  ca1;                            // stage 1's tap
    reg  [6:0]  ca2;                            // stage 2's
    reg  signed [17:0] h1_q, h2_q;
    always @(posedge clk) begin h1_q <= h1m[ca1[5] ? ~ca1[4:0] : ca1[4:0]]; h2_q <= h2m[ca2]; end
    // stage 1's outputs (z, by their number mod 256)
    reg  [35:0] zm [0:255];
    reg  [7:0]  zra;
    reg  [35:0] zq;
    always @(posedge clk) zq <= zm[zra];

    localparam [2:0] P_IDLE = 3'd0, P_A = 3'd1, P_B1 = 3'd2, P_B2 = 3'd3, P_C = 3'd4;
    reg  [2:0]  pst;
    reg  [1:0]  chr;
    reg  [RB-1:0] winr;
    reg  [31:0] stepr;
    reg  signed [12:0] ysr;
    reg         obr;

    // ── the write buffer (y in A, the DFTs in C) ──
    reg  [47:0] wbuf [0:15] /* synthesis syn_ramstyle = "distributed_ram" */;
    reg  [11:0] wprod, wsent;                   // beats made; beats handed over (a multiple of 8)
    reg  [3:0]  wbase, wk;
    reg         wbusy;                          // a write's beats being pulled
    assign wd = {80'd0, wbuf[wbase + wk]};

    // ══ A ══
    // the reads: stage 1 output aj (0 .. NZ - 1), read ac of it, from the window's sample an
    reg  [11:0] aj;
    reg  [0:0]  ac;
    reg  signed [17:0] an;
    reg  [11:0] fy;                             // the y stage 2 is on (0 .. NY)
    wire        a_more = aj < NZ && aj < fy + 12'd192;
    // the beats: tap ct of output cj, the window's sample cn, its phase cph (cphz: the output's first)
    reg  [5:0]  ct;
    reg  [11:0] cj;
    reg  signed [17:0] cn;
    reg  [31:0] cph, cphz;
    reg  [11:0] zw;                             // outputs written
    reg         v1, v2, v3, v4, v4q, v5, v6, v7;
    reg  [5:0]  t1, t2, t3, t4, t4q, t5;
    reg  [11:0] j1, j2, j3, j4, j4q, j5, j6, j7;
    // (0.29, timing at the DDR3's 100 MHz: the sums before their saturations each a clock of their own)
    reg  signed [47:0] mxr_q, mxi_q, zrr_q, zri_q, yrr_q, yri_q;
    reg         zin_q;
    reg  signed [17:0] a1r, a1i, a2r, a2i, xr, xi;
    reg  signed [35:0] m1, m2, m3, m4, q1, q2;
    reg  signed [47:0] acr, aci;
    // the products of A and stage 2 as nets of their own (syn_keep): their sums and accumulations in
    // the fabric, not in a DSP with them. Fused (multiply-add, multiply-accumulate) they came out 0 on the
    // chip (0.29), right in the simulations
    wire signed [35:0] m1k /* synthesis syn_keep = 1 */ = m1;
    wire signed [35:0] m2k /* synthesis syn_keep = 1 */ = m2;
    wire signed [35:0] m3k /* synthesis syn_keep = 1 */ = m3;
    wire signed [35:0] m4k /* synthesis syn_keep = 1 */ = m4;
    wire signed [35:0] q1k /* synthesis syn_keep = 1 */ = q1;
    wire signed [35:0] q2k /* synthesis syn_keep = 1 */ = q2;
    wire signed [47:0] mxr = $signed({{12{m1k[35]}}, m1k}) + m2k + 48'sd65536;
    wire signed [47:0] mxi = $signed({{12{m3k[35]}}, m3k}) - m4k + 48'sd65536;
    wire signed [47:0] zrr = acr + (48'sd1 <<< (SH1 - 1)), zri = aci + (48'sd1 <<< (SH1 - 1));
    wire signed [13:0] zabs = ysr - NZM + $signed({2'b00, j6});
    // stage 2: y fy, tap fk
    reg  [6:0]  fk;
    reg         frun;
    reg         g1, g2, g3, g4, g5, gf1, gf2, gf3, gl1, gl2, gl3, gl4;
    reg  signed [35:0] r1, r2;
    wire signed [35:0] r1k /* synthesis syn_keep = 1 */ = r1;
    wire signed [35:0] r2k /* synthesis syn_keep = 1 */ = r2;
    reg  signed [47:0] yar, yai;
    wire signed [47:0] yrr = yar + 48'sd65536, yri = yai + 48'sd65536;

    // ══ B, C: runs of 32 y beats ══
    // the runs to request: start i0 + idt (+ 32 isym), fine step id; Costas place / tone ik
    reg  [3:0]  id;
    reg  signed [5:0] idt;
    reg  [6:0]  isym;
    reg  [2:0]  ik;
    reg         idone;                          // this phase's runs all requested
    reg  [3:0]  fq, nfine;                      // the fine trial (0 .. 8, around cd0 / ci0); fine trials
    reg  [3:0]  cd0;
    reg  signed [5:0] ci0;
    reg  [2:0]  costas;
    always @(*) case (ik)
        3'd0: costas = 3'd3; 3'd1: costas = 3'd1; 3'd2: costas = 3'd4; 3'd3: costas = 3'd0;
        3'd4: costas = 3'd6; 3'd5: costas = 3'd5; default: costas = 3'd2;
    endcase
    wire signed [13:0] ist = ysr + 14'sd11 + idt + $signed({2'b00, isym, 5'd0});
    wire        ivalid = ist >= 0 && ist <= 14'sd2968;
    wire [11:0] irel = ist - ysr;
    wire        isc = pst == P_C;
    wire        ilast = !isc && isym == 7'd78 && ik == 3'd6;
    wire        itot = isc && (isym < 7'd7 || (isym >= 7'd36 && isym < 7'd43) || isym >= 7'd72);
    // a descriptor: {C, valid, last of a trial, a Costas symbol (C), tone, d, start - ys}
    wire [15:0] idesc = {isc, ivalid, ilast, itot, isc ? ik : costas, id, idt[4:0] + 5'd11};
    // the next fine trial after q: d = cd0 + q / 3 - 1, i = ci0 + q % 3 - 1, not the middle, d in 0 .. 10
    function [3:0] fnext(input [3:0] q, input [3:0] c);
        integer n;
        begin
            fnext = 4'd9;
            for (n = 8; n >= 0; n = n - 1)
                if (n > q && n != 4 && !(n < 3 && c == 4'd0) && !(n >= 6 && c == 4'd10)) fnext = n;
        end
    endfunction
    function [3:0] ffirst(input [3:0] c);
        ffirst = c == 4'd0 ? 4'd3 : 4'd0;
    endfunction
    function [1:0] fdiv3(input [3:0] q); fdiv3 = q >= 4'd6 ? 2'd2 : q >= 4'd3 ? 2'd1 : 2'd0; endfunction
    function [1:0] fmod3(input [3:0] q); fmod3 = q - 4'd3 * fdiv3(q); endfunction
    wire [3:0] fn = fnext(fq, cd0);
    // the descriptors of the runs requested, in order
    reg  [15:0] dq [0:7] /* synthesis syn_ramstyle = "distributed_ram" */;
    reg  [2:0]  dq_w, dq_r;
    reg  [3:0]  dq_n;
    wire [15:0] dh = dq[dq_r];
    // the beats: tap bt of the run in hand
    reg  [4:0]  bt;
    reg  [15:0] bdsc;
    reg  [31:0] bstep, bph;
    reg         k1v, k2v, k3v, k1f, k2f, k3f, k1l, k2l, k3l;
    reg  [15:0] k1d, k2d, k3d;
    reg  signed [17:0] y1r, y1i, y2r, y2i;
    // a run's sums y e^{-j phase}, each in a DSP put down by hand (dm_macc: inferred, they came out as
    // the run's last tap alone on the chip, 0.29), two clocks after y2: as the products a clock, then
    // the sums, with y2 0 between beats
    wire signed [53:0] bar, bai;
    dm_macc #(.SUB(0)) u_bar (.clk(clk), .a0(y2r), .b0(cs_q), .a1(y2i), .b1(sn_q), .first(k2v && k2f), .s(bar));
    dm_macc #(.SUB(1)) u_bai (.clk(clk), .a0(y2i), .b0(cs_q), .a1(y2r), .b1(sn_q), .first(k2v && k2f), .s(bai));
    // a run's result
    reg         e4, e5, e6, e7;
    reg  [15:0] e4d, e5d, e6d, e7d;
    reg  signed [23:0] zr, zi;
    reg  signed [23:0] sqa;
    reg  [47:0] sq, sq1;
    reg  [51:0] ssum;
    reg         bfirst;
    reg  [6:0]  ntr;                            // trials done
    wire [47:0] sqk /* synthesis syn_keep = 1 */ = sq;
    wire [51:0] snew = ssum + {4'd0, sq1} + {4'd0, sqk};

    wire push = rq && rq_ack && !rq_wr && pst != P_A;
    wire pop  = rd_v && pst != P_A && bt == 5'd0;

    always @(posedge clk) begin
        if (rst) begin
            pst <= P_IDLE; busy <= 1'b0; rq <= 1'b0; wbusy <= 1'b0;
            v1 <= 0; v2 <= 0; v3 <= 0; v4 <= 0; v4q <= 0; v5 <= 0; v6 <= 0; v7 <= 0; frun <= 0; g1 <= 0; g2 <= 0; g3 <= 0; g4 <= 0; g5 <= 0;
            k1v <= 0; k2v <= 0; k3v <= 0; e4 <= 0; e5 <= 0; e6 <= 0; e7 <= 0;
            dq_w <= 0; dq_r <= 0; dq_n <= 0; bt <= 0;
        end else begin
            // ── the phases ──
            case (pst)
                P_IDLE: if (go) begin
                    busy <= 1'b1; pst <= P_A;
                    chr <= ch; winr <= win; stepr <= step; ysr <= ys; obr <= obuf;
                    aj <= 12'd0; ac <= 1'b0; an <= ($signed({{5{ys[12]}}, ys}) - NZM) * 16 - (N1 / 2 - 1);
                    ct <= 6'd0; cj <= 12'd0; cn <= ($signed({{5{ys[12]}}, ys}) - NZM) * 16 - (N1 / 2 - 1);
                    cph <= ph0; cphz <= ph0; zw <= 12'd0; fy <= 12'd0; wprod <= 12'd0; wsent <= 12'd0;
                end
                P_A: if (wsent == NY) begin
                    pst <= P_B1; id <= 4'd0; idt <= -6'sd10; isym <= 7'd0; ik <= 3'd0; idone <= 1'b0;
                    ntr <= 7'd0; ssum <= 52'd0; bfirst <= 1'b1; nfine <= 4'd0;
                end
                P_B1: if (idone && ntr == 7'd66) begin
                    pst <= P_B2; cd0 <= bd; ci0 <= $signed({1'b0, bi}) - 6'sd11;
                    fq <= ffirst(bd); id <= bd + {2'd0, fdiv3(ffirst(bd))} - 4'd1;
                    idt <= $signed({1'b0, bi}) - 6'sd12;
                    isym <= 7'd0; ik <= 3'd0; idone <= 1'b0;
                end
                P_B2: if (idone && ntr == 7'd66 + {3'd0, nfine}) begin
                    pst <= P_C; id <= bd; idt <= $signed({1'b0, bi}) - 6'sd11; isym <= 7'd0; ik <= 3'd0;
                    idone <= 1'b0; wprod <= 12'd0; wsent <= 12'd0; tot <= 52'd0;
                end
                P_C: if (wsent == 12'd632) begin pst <= P_IDLE; busy <= 1'b0; end
                default: pst <= P_IDLE;
            endcase

            // ── requests: writes first, then A's reads, or B's and C's ──
            if (rq && rq_ack) begin
                rq <= 1'b0;
                if (!rq_wr && pst == P_A) begin
                    ac <= ac + 1'b1;
                    if (ac == NC - 1) begin ac <= 1'b0; aj <= aj + 12'd1; an <= an + 18'sd16; end
                end else if (!rq_wr && isc) begin
                    ik <= ik + 3'd1;
                    if (ik == 3'd7) begin isym <= isym + 7'd1; if (isym == 7'd78) idone <= 1'b1; end
                end else if (!rq_wr) begin
                    if (ik != 3'd6) begin ik <= ik + 3'd1; isym <= isym + 7'd1; end
                    else if (isym != 7'd78) begin ik <= 3'd0; isym <= isym + 7'd30; end
                    else begin                    // a trial's last run: the next trial
                        ik <= 3'd0; isym <= 7'd0;
                        if (pst == P_B1) begin
                            if (idt != 6'sd10) idt <= idt + 6'sd2;
                            else begin idt <= -6'sd10; id <= id + 4'd2; if (id == 4'd10) idone <= 1'b1; end
                        end else begin
                            nfine <= nfine + 4'd1;
                            fq <= fn;
                            if (fn == 4'd9) idone <= 1'b1;
                            id <= cd0 + {2'd0, fdiv3(fn)} - 4'd1;
                            idt <= ci0 + $signed({4'd0, fmod3(fn)}) - 6'sd1;
                        end
                    end
                end
            end else if (!rq && !wbusy) begin
                if (wprod - wsent >= 12'd8) begin
                    rq <= 1'b1; rq_wr <= 1'b1; rq_len <= 6'd7; wbusy <= 1'b1; wk <= 4'd0; wbase <= wsent[3:0];
                    rq_beat <= (isc ? OBASE + {12'd0, obr, 11'd0} : YBASE) + {12'd0, wsent};
                end else if (pst == P_A && a_more) begin
                    rq <= 1'b1; rq_wr <= 1'b0; rq_len <= 6'd31;
                    rq_beat <= {{(24 - RB){1'b0}}, winr + an[RB-1:0] + {{(RB - 6){1'b0}}, ac, 5'd0}};
                end else if ((pst == P_B1 || pst == P_B2 || isc) && !idone && dq_n < 4'd6) begin
                    rq <= 1'b1; rq_wr <= 1'b0; rq_len <= 6'd31;
                    rq_beat <= YBASE + {12'd0, ivalid ? irel : 12'd0};
                end
            end
            if (wbusy && wd_pull) begin
                wk <= wk + 4'd1;
                if (wk == 4'd7) begin wbusy <= 1'b0; wsent <= wsent + 12'd8; end
            end
            if (push) dq[dq_w] <= idesc;
            dq_w <= dq_w + {2'd0, push};
            dq_r <= dq_r + {2'd0, pop};
            dq_n <= dq_n + {3'd0, push} - {3'd0, pop};

            // ══ A: the beats, mixed and through stage 1 ══
            v1 <= rd_v && pst == P_A;
            if (rd_v && pst == P_A) begin
                t1 <= ct; j1 <= cj;
                a1r <= (cn >= 0 && cn < 18'sd48000) ? $signed(rd_d[36 * chr + 18 +: 18]) : 18'sd0;
                a1i <= (cn >= 0 && cn < 18'sd48000) ? $signed(rd_d[36 * chr +: 18]) : 18'sd0;
                if (ct != N1 - 1) begin ct <= ct + 6'd1; cn <= cn + 18'sd1; cph <= cph + stepr; end
                else begin
                    ct <= 6'd0; cj <= cj + 12'd1; cn <= cn - (N1 - 1) + 16;
                    cphz <= cphz + {stepr[27:0], 4'd0}; cph <= cphz + {stepr[27:0], 4'd0};
                end
            end
            // the sine table's angle (its value two clocks on)
            if (pst == P_A) sa <= rnd10(cph);
            else sa <= rnd10((rd_v && bt == 5'd0) ? 32'd0 : bph);
            v2 <= v1; t2 <= t1; j2 <= j1; a2r <= a1r; a2i <= a1i;
            v3 <= v2; t3 <= t2; j3 <= j2; ca1 <= t3;
            m1 <= a2r * cs_q; m2 <= a2i * sn_q; m3 <= a2i * cs_q; m4 <= a2r * sn_q;   // x e^{-j phase}
            v4 <= v3; t4 <= t3; j4 <= j3;
            mxr_q <= mxr; mxi_q <= mxi;
            v4q <= v4; t4q <= t4; j4q <= j4;
            xr <= sat18(mxr_q[46:17]);
            xi <= sat18(mxi_q[46:17]);
            v5 <= v4q; t5 <= t4q; j5 <= j4q;
            q1 <= h1_q * xr; q2 <= h1_q * xi;
            v6 <= v5 && t5 == N1 - 1; j6 <= j5;
            if (v5) begin
                acr <= (t5 == 6'd0 ? 48'sd0 : acr) + q1k;
                aci <= (t5 == 6'd0 ? 48'sd0 : aci) + q2k;
            end
            v7 <= v6; j7 <= j6; zrr_q <= zrr; zri_q <= zri; zin_q <= zabs >= 0 && zabs < 14'sd3000;
            if (v7) begin                        // a stage 1 output: 0 outside the window
                zm[j7[7:0]] <= zin_q ? {sat18(zrr_q[SH1 + 29:SH1]), sat18(zri_q[SH1 + 29:SH1])} : 36'd0;
                zw <= j7 + 12'd1;
            end

            // ══ stage 2: y fy from stage 1's fy .. fy + N2 - 1 ══
            if (pst == P_A && !frun && fy < NY && zw >= fy + N2 && wprod - wsent < 12'd13) begin frun <= 1'b1; fk <= 7'd0; end
            g1 <= frun; gf1 <= fk == 7'd0; gl1 <= fk == N2 - 1;
            if (frun) begin
                zra <= fy[7:0] + (N2 - 1) - fk; ca2 <= fk;
                fk <= fk + 7'd1;
                if (fk == N2 - 1) begin frun <= 1'b0; fy <= fy + 12'd1; end
            end
            g2 <= g1; gf2 <= gf1; gl2 <= gl1;
            g3 <= g2; gf3 <= gf2; gl3 <= gl2;
            r1 <= h2_q * $signed(zq[35:18]); r2 <= h2_q * $signed(zq[17:0]);
            if (g3) begin
                yar <= (gf3 ? 48'sd0 : yar) + r1k;
                yai <= (gf3 ? 48'sd0 : yai) + r2k;
            end
            g4 <= g3 && gl3;
            g5 <= g4; yrr_q <= yrr; yri_q <= yri;
            if (g5) begin
                wbuf[wprod[3:0]] <= {12'd0, sat18(yrr_q[46:17]), sat18(yri_q[46:17])};
                wprod <= wprod + 12'd1;
            end

            // ══ B, C: the beats (a run's first takes its descriptor) ══
            k1v <= rd_v && pst != P_A;
            if (rd_v && pst != P_A) begin
                bt <= bt + 5'd1;
                k1f <= bt == 5'd0; k1l <= bt == 5'd31;
                k1d <= bt == 5'd0 ? dh : bdsc;
                y1r <= (bt == 5'd0 ? dh[14] : bdsc[14]) ? $signed(rd_d[35:18]) : 18'sd0;
                y1i <= (bt == 5'd0 ? dh[14] : bdsc[14]) ? $signed(rd_d[17:0]) : 18'sd0;
                if (bt == 5'd0) begin
                    bdsc <= dh;
                    bstep <= tw_step(dh[11:9], dh[8:5]);
                    bph <= tw_step(dh[11:9], dh[8:5]);   // the phase of tap 1 (tap 0's is 0)
                end else bph <= bph + bstep;
            end
            k2v <= k1v; k2f <= k1f; k2l <= k1l; k2d <= k1d;
            y2r <= k1v ? y1r : 18'sd0; y2i <= k1v ? y1i : 18'sd0;      // (0: the sums hold)
            k3v <= k2v; k3f <= k2f; k3l <= k2l; k3d <= k2d;
            e4 <= k3v && k3l; e4d <= k3d;
            // the run's sums >> 17, then their squares (one multiplier, two clocks)
            if (e4) begin zr <= bar[40:17]; zi <= bai[40:17]; end
            e5 <= e4; e5d <= e4d;
            sqa = e5 ? zr : zi;
            sq <= sqa * sqa;
            e6 <= e5; e6d <= e5d;
            if (e6) sq1 <= sq;
            e7 <= e6; e7d <= e6d;
            if (e7) begin
                if (!e7d[15]) begin             // B: a Costas symbol of a trial
                    if (e7d[13]) begin
                        ssum <= 52'd0;
                        ntr <= ntr + 7'd1;
                        if (bfirst || snew > best) begin best <= snew; bi <= e7d[4:0]; bd <= e7d[8:5]; bfirst <= 1'b0; end
                    end else ssum <= snew;
                end else begin                  // C: a DFT out
                    wbuf[wprod[3:0]] <= {zr, zi};
                    wprod <= wprod + 12'd1;
                    if (e7d[12]) tot <= tot + {4'd0, sq1} + {4'd0, sqk};
                end
            end
        end
    end
endmodule
`default_nettype wire
