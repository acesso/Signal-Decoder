// The full-span monitor (design 0.13): a 4096-point FFT of the whole 96 kHz
// every 2048 frames (50 % overlap: 46.9 a second, 23.4 Hz bins), from the I/Q
// ring in the DDR3. It runs in the DDR3's user clock.
//
// Each FFT: the newest whole 4096 frames of the ring (256 reads of 16 frames),
// Hann windowed (the window from the twiddles' cosine table), 18-bit I and Q
// into the working RAM in bit-reversed order; 12 radix-2 DIT stages in place,
// one butterfly every 2 clocks (a read slot and a write slot), with block
// floating point (a stage's inputs halved when any value going into it
// reached a quarter of the range); then each bin's level,
// L = 16 * log2(|X|) + 16 * (halvings) (0.376 dB a unit), halved into 8 bits
// (0.75 dB a unit), out in frequency order (address 0 = -48 kHz, 2048 = 0 Hz,
// 4095 = +48 kHz - 23.4 Hz). |X| ~ max(|re|, |im|) + 3/8 min (within 0.6 dB).
//
// Ring reads: a toggle on m_tog asks for the 8 beats (16 frames) at m_beat;
// iq_ring answers with m_valid beats, then m_done.
//
// With cmc_en (0.26) the levels come from the common-mode canceller (mon_cmc) instead: each bin
// read with its mirror, one bin every ~110 clocks.
`timescale 1ns/1ps
`default_nettype none
module mon_fft #(
    parameter integer RING_BEATS = 2_880_000
) (
    input  wire         clk,
    input  wire         rst,
    input  wire         enable,
    input  wire         cmc_en,         // the common-mode canceller (0.26)
    input  wire         running,
    input  wire [31:0]  head,
    input  wire [31:0]  f0,
    output reg          m_tog,
    output reg  [21:0]  m_beat,
    input  wire         m_valid,
    input  wire [127:0] m_data,
    input  wire         m_done,
    output reg          o_we,
    output reg  [11:0]  o_addr,
    output reg  [7:0]   o_level,
    output reg          frame_tog,
    output reg  [15:0]  frames,
    output wire [13:0]  status         // {state, waiting, block}: MON_STAT
);
    // ── the cosine table: C[k] = round(131071 cos(2 pi k / 4096)), k = 0..1023 ──
    reg [17:0] ctab [0:1023];
`ifdef SIM
    initial $readmemh("mon_cos.hex", ctab);              // simulations run in rtl/
`else
    initial $readmemh("../../rtl/mon_cos.hex", ctab);    // the Gowin build runs in out/bridge
`endif
    reg  [9:0]  ca_a, ca_b;
    reg  [17:0] cq_a, cq_b;
    always @(posedge clk) begin cq_a <= ctab[ca_a]; cq_b <= ctab[ca_b]; end
    // cos(2 pi k / 4096) for k = 0..4095 from the quarter: {negate, zero, table index}
    function [11:0] cos_ref(input [11:0] k);
        reg [9:0] r;
        begin
            r = k[9:0];
            case (k[11:10])
                2'd0: cos_ref = {1'b0, 1'b0, r};
                2'd1: cos_ref = (r == 10'd0) ? {1'b0, 1'b1, 10'd0} : {1'b1, 1'b0, 10'd0 - r};   // -C[1024 - r]
                2'd2: cos_ref = {1'b1, 1'b0, r};
                default: cos_ref = (r == 10'd0) ? {1'b0, 1'b1, 10'd0} : {1'b0, 1'b0, 10'd0 - r};
            endcase
        end
    endfunction
    function [11:0] sin_ref(input [11:0] k);      // sin(x) = cos(x - pi/2)
        sin_ref = cos_ref(k - 12'd1024);
    endfunction
    function signed [17:0] tval(input neg, input z, input [17:0] q);
        tval = z ? 18'sd0 : (neg ? -$signed(q) : $signed(q));
    endfunction

    // ── the working RAM: 4096 x {re, im}, 18 bits each, two ports ──
    reg [35:0] mem [0:4095];
    reg [11:0] pa_a, pa_b;
    reg        pw_a, pw_b;
    reg [35:0] pd_a, pd_b, pq_a, pq_b;
    // write-through ports (Gowin's DPB has no read-before-write; the data read in a write
    // clock is never used here)
    always @(posedge clk) begin if (pw_a) begin mem[pa_a] <= pd_a; pq_a <= pd_a; end else pq_a <= mem[pa_a]; end
    always @(posedge clk) begin if (pw_b) begin mem[pa_b] <= pd_b; pq_b <= pd_b; end else pq_b <= mem[pa_b]; end

    function [11:0] bitrev12(input [11:0] v);
        integer i;
        for (i = 0; i < 12; i = i + 1) bitrev12[i] = v[11 - i];
    endfunction
    function signed [17:0] half(input signed [17:0] v, input g);
        half = g ? (v >>> 1) : v;
    endfunction
    function signed [17:0] sat18(input signed [19:0] v);
        sat18 = (v > 20'sd131071) ? 18'sd131071 : (v < -20'sd131072) ? -18'sd131072 : v[17:0];
    endfunction
    function big(input signed [17:0] v);           // at a quarter of the range or more
        big = (v >= 18'sd32768) || (v <= -18'sd32768);
    endfunction
    function [16:0] abs18(input signed [17:0] v);
        abs18 = v[17] ? (~v[16:0] + 17'd1) : v[16:0];
    endfunction
    function signed [17:0] win18(input [31:0] s, input [15:0] w);   // the 24-bit sample x w / 2^22
        reg signed [40:0] p;
        begin p = $signed(s[31:8]) * $signed({1'b0, w}); win18 = p[39:22]; end
    endfunction
    function [8:0] log16(input [18:0] m);           // 16 * log2(m): the leading one's place and 4 bits after it
        integer p, i;
        reg [18:0] t;
        begin
            p = 0;
            for (i = 0; i < 19; i = i + 1) if (m[i]) p = i;
            t = m << (18 - p);
            log16 = (m == 19'd0) ? 9'd0 : {p[4:0], t[17:14]};
        end
    endfunction

    localparam [3:0] S_IDLE = 4'd0, S_LOAD = 4'd1, S_STAGE = 4'd2, S_BF = 4'd3, S_DRAIN = 4'd4,
                     S_OUT = 4'd5, S_DONE = 4'd6, S_SETTLE = 4'd7,
                     S_CA = 4'd8, S_CB = 4'd9, S_CC = 4'd10, S_CD = 4'd11;
    reg [3:0]  st;
    reg [31:0] next_end;             // the frame (from f0) after the next FFT's block
    reg [21:0] end_beat;             // the ring beat of next_end, kept wrapped (no division)
    reg [21:0] cur_beat;             // the next block's beat
    reg [8:0]  blk;                  // the 16-frame block being read
    reg        waiting;              // a ring read asked for, not done
    reg [3:0]  stage;
    reg [11:0] bj;
    reg        phase;                // 0 read slot, 1 write slot
    reg        grow, grow_next;
    reg [4:0]  bexp;
    reg [12:0] oi;
    assign status = {st, waiting, blk};

    // ── loading: a beat (2 frames) -> the window lookups -> windowed, into the RAM bit-reversed ──
    reg [11:0] ln;
    reg        l_v1, l_v2;
    reg [63:0] l1_f0, l1_f1, l2_f0, l2_f1;
    reg [11:0] l1_n, l2_n;
    reg        cn_a, cz_a, cn_b, cz_b, cn2_a, cz2_a, cn2_b, cz2_b;   // staged with the table's answer
    wire signed [17:0] cs_a = tval(cn2_a, cz2_a, cq_a);
    wire signed [17:0] cs_b = tval(cn2_b, cz2_b, cq_b);
    reg  signed [17:0] csr_a, csr_b;                // the table's answer signed, registered (timing,
    reg         l_v2b;                              // 0.21: the BRAM's output through the sign and the
    reg  [63:0] l2b_f0, l2b_f1;                     // subtraction into the DSP missed the DDR3's clock)
    reg  [11:0] l2b_n;
    wire signed [19:0] hx_a = 20'sd131072 - csr_a;  // (1 - cos) x 131072: 1..262143
    wire signed [19:0] hx_b = 20'sd131072 - csr_b;
    // registered steps (timing): the window values; the products; then the RAM
    reg  [15:0] hw_a, hw_b;
    reg  [63:0] l3_f0, l3_f1;
    reg  [11:0] l3_n, l4_n;
    reg         l_v3, l_v4;
    reg  signed [17:0] w0i, w0q, w1i, w1q;

    // ── the butterfly pipeline: issue (read slot) E0; data E1; operands E2; products E3; t E4;
    //    written E5 (a write slot: issue + 5 is odd) ──
    reg [11:0] i0_p [0:4];
    reg [11:0] i1_p [0:4];
    reg [4:0]  b_v;
    reg        tw_nc, tw_zc, tw_ns, tw_zs;          // bj's twiddle flags (from the issue on)
    reg        nx_nc, nx_zc, nx_ns, nx_zs;          // bj + 1's, looked up with the table address
    reg signed [17:0] tw_r, tw_i;                   // bj's twiddle, signed, the clock after the issue
    reg signed [17:0] ar, ai, br, bi, wr, wi, a2r, a2i;
    reg signed [35:0] p_rr, p_ii, p_ri, p_ir;
    reg signed [18:0] tr, ti;
    wire signed [17:0] o0r = sat18({a2r[17], a2r[17], a2r} + {tr[18], tr});
    wire signed [17:0] o0i = sat18({a2i[17], a2i[17], a2i} + {ti[18], ti});
    wire signed [17:0] o1r = sat18({a2r[17], a2r[17], a2r} - {tr[18], tr});
    wire signed [17:0] o1i = sat18({a2i[17], a2i[17], a2i} - {ti[18], ti});
    // the next butterfly's addresses and twiddle, registered (timing): bj moves in a read slot and is
    // steady through the write slot after it, when these are computed for the next read slot
    // The twiddle is looked up one butterfly ahead (timing, 0.18: the table's answer went through the
    // negation straight into the multipliers): each issue sets the table to bj + 1's twiddle (bf_k1)
    // and moves the flags looked up for bj into tw_*; the table holds bj's answer through the clock
    // after the issue, when tw_r/tw_i take it, signed; the multipliers' operands come from those.
    reg  [11:0] bf_i0, bf_i1, bf_k1;
    always @(posedge clk) begin
        bf_i0 <= ((bj >> stage) << (stage + 4'd1)) | (bj & ((12'd1 << stage) - 12'd1));
        bf_i1 <= (((bj >> stage) << (stage + 4'd1)) | (bj & ((12'd1 << stage) - 12'd1))) + (12'd1 << stage);
        bf_k1 <= ((bj + 12'd1) & ((12'd1 << stage) - 12'd1)) << (4'd11 - stage);
    end
    // the ring's fill, registered (timing)
    reg [31:0] avail;

    // ── the level of a bin ──
    reg [16:0] mx, mn, xr_q, xi_q;
    reg [35:0] pq_r;                    // the RAM's word registered before |.| (timing, 0.22)
    reg [18:0] mag;
    reg [8:0]  lev;

    // ── the common-mode canceller (0.26): X(k) on port a, X(-k) on port b ──
    reg        c_start, c_on;
    wire       c_done;
    wire [7:0] c_level;
    mon_cmc u_cmc (
        .clk(clk), .rst(rst), .start(c_start), .k(oi[11:0]),
        .xpr($signed(pq_a[35:18])), .xpi($signed(pq_a[17:0])), .xmr($signed(pq_b[35:18])), .xmi($signed(pq_b[17:0])),
        .bexp(bexp), .done(c_done), .level(c_level)
    );

    integer k;
    always @(posedge clk) begin
        pw_a <= 1'b0; pw_b <= 1'b0; o_we <= 1'b0; c_start <= 1'b0;
        if (rst) begin
            st <= S_IDLE; m_tog <= 1'b0; m_beat <= 22'd0; next_end <= 32'd4096; end_beat <= 22'd2048; cur_beat <= 22'd0; frame_tog <= 1'b0; frames <= 16'd0;
            b_v <= 5'd0; l_v1 <= 1'b0; l_v2 <= 1'b0; l_v2b <= 1'b0; l_v3 <= 1'b0; l_v4 <= 1'b0; waiting <= 1'b0; grow <= 1'b0; grow_next <= 1'b0; bexp <= 5'd0;
        end else begin
            // loading
            l_v1 <= 1'b0;
            if (st == S_LOAD && m_valid) begin
                l1_f0 <= m_data[63:0]; l1_f1 <= m_data[127:64]; l1_n <= ln; l_v1 <= 1'b1;
                {cn_a, cz_a, ca_a} <= cos_ref(ln);
                {cn_b, cz_b, ca_b} <= cos_ref(ln + 12'd1);
                ln <= ln + 12'd2;
            end
            l_v2 <= l_v1; l2_f0 <= l1_f0; l2_f1 <= l1_f1; l2_n <= l1_n;
            cn2_a <= cn_a; cz2_a <= cz_a; cn2_b <= cn_b; cz2_b <= cz_b;
            // +2: the table's answer, signed
            l_v2b <= l_v2; l2b_f0 <= l2_f0; l2b_f1 <= l2_f1; l2b_n <= l2_n;
            csr_a <= cs_a; csr_b <= cs_b;
            // +3: the window (Hann, 0..65535)
            l_v3 <= l_v2b; l3_f0 <= l2b_f0; l3_f1 <= l2b_f1; l3_n <= l2b_n;
            hw_a <= hx_a[17:2]; hw_b <= hx_b[17:2];
            // +4: the windowed samples
            l_v4 <= l_v3; l4_n <= l3_n;
            w0i <= win18(l3_f0[31:0], hw_a); w0q <= win18(l3_f0[63:32], hw_a);
            w1i <= win18(l3_f1[31:0], hw_b); w1q <= win18(l3_f1[63:32], hw_b);
            // +5: into the RAM, bit-reversed
            if (l_v4) begin
                pa_a <= bitrev12(l4_n); pa_b <= bitrev12(l4_n + 12'd1); pw_a <= 1'b1; pw_b <= 1'b1;
                pd_a <= {w0i, w0q}; pd_b <= {w1i, w1q};
                if (big(w0i) || big(w0q) || big(w1i) || big(w1q)) grow_next <= 1'b1;
            end
            // the butterflies
            b_v <= {b_v[3:0], 1'b0};
            for (k = 1; k < 5; k = k + 1) begin i0_p[k] <= i0_p[k - 1]; i1_p[k] <= i1_p[k - 1]; end
            if (b_v[0]) begin tw_r <= tval(tw_nc, tw_zc, cq_a); tw_i <= tval(tw_ns, tw_zs, cq_b); end
            if (b_v[1]) begin
                ar <= half($signed(pq_a[35:18]), grow); ai <= half($signed(pq_a[17:0]), grow);
                br <= half($signed(pq_b[35:18]), grow); bi <= half($signed(pq_b[17:0]), grow);
                wr <= tw_r; wi <= tw_i;
            end
            if (b_v[2]) begin                         // t = b W, W = cos - j sin
                p_rr <= br * wr; p_ii <= bi * wi; p_ri <= br * wi; p_ir <= bi * wr;
                a2r <= ar; a2i <= ai;
            end
            if (b_v[3]) begin
                tr <= (p_rr + p_ii) >>> 17;           // the table's 131071 is 1.0
                ti <= (p_ir - p_ri) >>> 17;
            end
            // the level pipeline (S_OUT): address E0, data E1, registered E2, max/min E3, |X| E4, L E5,
            // out E6
            begin : lv
                pq_r <= pq_a;
                xr_q <= abs18($signed(pq_r[35:18])); xi_q <= abs18($signed(pq_r[17:0]));
                mx <= (xr_q > xi_q) ? xr_q : xi_q; mn <= (xr_q > xi_q) ? xi_q : xr_q;
                mag <= {2'b0, mx} + {4'b0, mn[16:2]} + {5'b0, mn[16:3]};
                lev <= log16(mag) + {bexp, 4'd0};
            end
            avail <= head - f0;
            case (st)
                S_IDLE: if (enable && running && !avail[31] && avail >= next_end + 32'd2048) begin   // (avail[31]: head behind f0, no data)
                    // late (more than a hop behind): skip a hop a clock until the newest block
                    next_end <= next_end + 32'd2048;
                    end_beat <= (end_beat + 22'd1024 >= RING_BEATS) ? end_beat + 22'd1024 - RING_BEATS : end_beat + 22'd1024;
                end else if (enable && running && !avail[31] && avail >= next_end) begin
                    cur_beat <= (end_beat >= 22'd2048) ? end_beat - 22'd2048 : end_beat + RING_BEATS - 22'd2048;
                    blk <= 9'd0; ln <= 12'd0; waiting <= 1'b0; grow_next <= 1'b0; c_on <= cmc_en;
                    st <= S_LOAD;
                end
                S_LOAD: begin
                    if (!waiting && blk != 9'd256) begin
                        m_tog <= ~m_tog; waiting <= 1'b1; m_beat <= cur_beat;
                    end
                    if (m_done) begin
                        waiting <= 1'b0; blk <= blk + 9'd1;
                        cur_beat <= (cur_beat + 22'd8 >= RING_BEATS) ? cur_beat + 22'd8 - RING_BEATS : cur_beat + 22'd8;
                    end
                    if (blk == 9'd256 && !l_v1 && !l_v2 && !l_v2b && !l_v3 && !l_v4) begin
                        st <= S_STAGE; stage <= 4'd0; bexp <= 5'd0;
                        grow <= grow_next; grow_next <= 1'b0;
                    end
                end
                S_STAGE: begin
                    bj <= 12'd0; phase <= 1'b0; st <= S_SETTLE;
                    {nx_nc, nx_zc, ca_a} <= cos_ref(12'd0);    // bj 0's twiddle: k = 0 in every stage
                    {nx_ns, nx_zs, ca_b} <= sin_ref(12'd0);
                end
                S_SETTLE: st <= S_BF;                                       // the addresses for bj 0
                S_BF, S_DRAIN: begin
                    phase <= ~phase;
                    if (st == S_BF && !phase) begin
                        i0_p[0] <= bf_i0; i1_p[0] <= bf_i1;
                        pa_a <= bf_i0; pa_b <= bf_i1;
                        tw_nc <= nx_nc; tw_zc <= nx_zc; tw_ns <= nx_ns; tw_zs <= nx_zs;
                        {nx_nc, nx_zc, ca_a} <= cos_ref(bf_k1);
                        {nx_ns, nx_zs, ca_b} <= sin_ref(bf_k1);
                        b_v[0] <= 1'b1;
                        bj <= bj + 12'd1;
                        if (bj == 12'd2047) st <= S_DRAIN;
                    end else if (phase && b_v[4]) begin
                        pa_a <= i0_p[4]; pa_b <= i1_p[4]; pw_a <= 1'b1; pw_b <= 1'b1;
                        pd_a <= {o0r, o0i}; pd_b <= {o1r, o1i};
                        if (big(o0r) || big(o0i) || big(o1r) || big(o1i)) grow_next <= 1'b1;
                    end
                    if (st == S_DRAIN && b_v == 5'd0 && !phase) begin
                        if (grow) bexp <= bexp + 5'd1;
                        grow <= grow_next; grow_next <= 1'b0;
                        if (stage == 4'd11) begin st <= c_on ? S_CA : S_OUT; oi <= 13'd0; end
                        else begin stage <= stage + 4'd1; st <= S_STAGE; end
                    end
                end
                S_OUT: begin
                    pa_a <= oi[11:0];
                    oi <= oi + 13'd1;
                    if (oi >= 13'd7) begin
                        o_we <= 1'b1;
                        o_addr <= (oi[11:0] - 12'd7) ^ 12'd2048;       // frequency order
                        o_level <= lev[8:1];
                    end
                    if (oi == 13'd4102) st <= S_DONE;
                end
                // the canceller's output: both ports' addresses, the RAM's answer two clocks on, then a bin
                S_CA: begin pa_a <= oi[11:0]; pa_b <= 12'd0 - oi[11:0]; st <= S_CB; end
                S_CB: st <= S_CC;
                S_CC: begin c_start <= 1'b1; st <= S_CD; end
                S_CD: if (c_done) begin
                    o_we <= 1'b1; o_addr <= oi[11:0] ^ 12'd2048; o_level <= c_level;
                    oi <= oi + 13'd1;
                    st <= (oi[11:0] == 12'd4095) ? S_DONE : S_CA;
                end
                S_DONE: begin
                    frame_tog <= ~frame_tog; frames <= frames + 16'd1;
                    next_end <= next_end + 32'd2048;
                    end_beat <= (end_beat + 22'd1024 >= RING_BEATS) ? end_beat + 22'd1024 - RING_BEATS : end_beat + 22'd1024;
                    st <= S_IDLE;
                end
                default: st <= S_IDLE;
            endcase
        end
    end
endmodule
`default_nettype wire
