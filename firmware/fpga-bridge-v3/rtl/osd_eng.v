// OSD (ordered statistics decoding) for the (174,91) code: the deep FT8 decoder's last resort for a
// candidate BP left (MODE-DESIGNS.md, the ft8 design). Bit for bit the integer model in
// esp32-cat-bridge/main/ft8_deep.c (osd_decode_q, 6-bit reliabilities at 3 steps a unit), which
// decodes as the S3's floats do on recorded windows:
//
//   the bits by reliability, most first (a counting sort: ties by the bit's index); the generator
//   reduced over GF(2) on those columns until 91 are independent (the basis); the basis bits' hard
//   decisions re-encoded (cw0); then cw0 with one basis row added (depth 1) and with two of the last
//   `pairs` rows added (depth 2); the nearest to the hard decisions (the reliabilities of the bits
//   that differ, summed; the first of equals) wins; with a reference, its distance from the
//   reference's decisions instead. The S3 checks its CRC and the distance.
//
// The 91 x 174 matrix in block RAM as half rows of 87 bits (osd_eng's mm: three blocks), a half row
// read a clock (back two clocks on), the generator's parity bits in a fourth (osd_gen.hex,
// tools/gen_osd_rom.ts). The distances from tables (osd_tab, 11 block RAMs): each group of 8 bits of
// a half row has the sum of its reliabilities for each of its 256 masks, filled at the start of each
// call; a candidate's half row is 11 lookups and a sum, its two halves added (a 174-input adder tree
// did not fit beside the rest).
`timescale 1ns/1ps
`default_nettype none
module osd_eng (
    input  wire        clk,
    input  wire        rst,
    input  wire        in_we,              // a byte of the LLRs (in_sel 0) or the reference (1)
    input  wire        in_sel,
    input  wire [7:0]  in_addr,            // 0..173
    input  wire [7:0]  in_data,            // bit 6 the hard decision, bits 5:0 the reliability
    input  wire        start,              // a pulse
    input  wire [1:0]  depth,
    input  wire [6:0]  pairs,              // depth 2: pairs among the last `pairs` basis rows (<= 91)
    input  wire        use_ref,
    output reg         busy,
    output reg         full,               // 91 independent columns were found (else: no codeword)
    output reg  [15:0] best,               // the winner's distance
    input  wire [4:0]  rd_byte,            // the winner, 8 bits a byte, bit 0 first (22 bytes)
    output wire [7:0]  rd_data
);
    localparam integer N = 174, K = 91, H = 87;

    // ── the inputs ──
    reg  [N-1:0] hd, hr;                    // the hard decisions, the reference's
    always @(posedge clk) if (in_we && !busy) begin
        if (!in_sel) hd[in_addr] <= in_data[6];
        else hr[in_addr] <= in_data[6];
    end

    // ── memories ──
    reg  [7:0]  cnt  [0:63] /* synthesis syn_ramstyle = "distributed_ram" */;    // the sort's counts, then places
    // one block RAM, 256 bytes each: the reliabilities (the sort's), the reference's, the order (the
    // bits, most reliable first), the basis columns. A read a clock, at an address set in the state
    // before the word is used (each read registered where the LUT RAMs' were); writes a clock late
    // (each read long after)
    localparam [1:0] O_REL = 2'd0, O_RREF = 2'd1, O_ORD = 2'd2, O_BAS = 2'd3;
    reg  [7:0]  om [0:1023];
    reg  [9:0]  ora, owa;
    reg  [7:0]  oq, owd;
    reg         owe;
    always @(posedge clk) begin
        if (owe) om[owa] <= owd;
        oq <= om[ora];
    end
    reg  [H-1:0] mm [0:255];                // the matrix: half row h of row r at {r, h}
    reg  [35:0] gr [0:3*K-1];               // the generator's parity bits, 3 words a row
`ifdef SIM
    initial $readmemh("osd_gen.hex", gr);
`else
    initial $readmemh("../../rtl/osd_gen.hex", gr);
`endif
    // ── the distance tables: group j of a half row, its reliabilities and its 512 sums ──
    wire        in_h = in_addr >= 8'd87;                    // an input's half, and its place in it
    wire [6:0]  in_l = in_h ? in_addr - 8'd87 : in_addr[6:0];
    reg  [3:0]  rel_ra;                     // the fill's {h, k}
    wire [5:0]  rel_q [0:10];
    reg         t_we;
    reg  [8:0]  t_wa;
    wire [8:0]  t_wd [0:10];
    wire [8:0]  t_ra [0:10];
    wire [8:0]  t_q [0:10];
    reg  [8:0]  f_ra;                       // the fill's read: {h, mask without its top bit}
    reg  [8:0]  tm;                         // the fill's {h, mask}
    reg         zero;                       // writing the empty mask's 0
    function [7:0] topbit(input [7:0] m);
        integer b;
        begin topbit = 8'd0; for (b = 0; b < 8; b = b + 1) if (m[b]) topbit = 8'd1 << b; end
    endfunction
    function [2:0] topk(input [7:0] m);
        integer b;
        begin topk = 3'd0; for (b = 0; b < 8; b = b + 1) if (m[b]) topk = b; end
    endfunction
    reg         f_rd;                       // the fill reads (else the scoring)
    reg [8:0]   tqr [0:10];                 // the lookups, registered (108 MHz: block RAM out into adders)
    reg  [H-1:0] xs;                        // a candidate's half row, ^ hd (the scoring's)
    reg         xh;
    genvar gj;
    generate for (gj = 0; gj < 11; gj = gj + 1) begin : g_tab
        osd_tab #(.LAST(gj == 10)) u_tab (.clk(clk),
            .rel_we(in_we && !busy && !in_sel && in_l[6:3] == gj), .rel_a({in_h, in_l[2:0]}), .rel_d(in_data[5:0]),
            .rel_ra(rel_ra), .rel_q(rel_q[gj]),
            .t_we(t_we), .t_wa(t_wa), .t_wd(t_wd[gj]), .t_ra(t_ra[gj]), .t_q(t_q[gj]));
        if (gj == 10) begin : g_last          // 7 bits
            assign t_ra[gj] = f_rd ? f_ra : {xh, 1'b0, xs[86:80]};
        end else begin : g_full
            assign t_ra[gj] = f_rd ? f_ra : {xh, xs[8 * gj +: 8]};
        end
        reg [8:0] fw;
        always @(posedge clk) fw <= tqr[gj] + {3'd0, rel_q[gj]};
        assign t_wd[gj] = zero ? 9'd0 : fw;
    end endgenerate

    // the reads: an address set (ma, ga) comes back two clocks on (mq, gq), with its tag
    reg  [7:0]  ma;
    reg  [8:0]  ga;
    reg  [H-1:0] mq;
    reg  [35:0] gq;
    reg         mwe;
    reg  [7:0]  mwa;
    reg  [H-1:0] mwd;
    always @(posedge clk) begin
        mq <= mm[ma];
        gq <= gr[ga];
        if (mwe) mm[mwa] <= mwd;
    end
    // (i0 and ma are set together, a clock after the decision; the data is in mq the clock after
    // that, with i1)
    reg         i0, i1;                     // a read issued (ma set), back (in mq)
    reg  [7:0]  t0, t1;                     // its tag: {row, half}
    reg         isa0, isa1;                 // and whether it is row a (S_D2's pairs), from its issue
    always @(posedge clk) begin i1 <= i0; t1 <= t0; isa1 <= isa0; end
    wire        rv = i1;                    // mq (or gq) holds the read tagged t1
    wire [7:0]  t2 = t1;
    wire [6:0]  rr_row = t1[7:1];
    wire        rr_h = t1[0];

    // ── the state ──
    localparam [4:0] S_IDLE = 5'd0, S_SC = 5'd1, S_SH = 5'd2, S_SP = 5'd3, S_SO = 5'd4, S_GI = 5'd5, S_E0 = 5'd6,
                     S_EF = 5'd7, S_EP = 5'd8, S_ER = 5'd9, S_X0 = 5'd10, S_D1 = 5'd11, S_D2 = 5'd12, S_DW = 5'd13,
                     S_F0 = 5'd14, S_F1 = 5'd15, S_F2 = 5'd16, S_DONE = 5'd17, S_WD = 5'd18,
                     S_T0 = 5'd19, S_T1 = 5'd20, S_T2 = 5'd21, S_C2 = 5'd22, S_D0 = 5'd23, S_C3 = 5'd24, S_E1 = 5'd25, S_C4 = 5'd26;
    reg [4:0]  st, after;                   // after: where S_WD (the reads and writes out drained) goes
    reg [1:0]  dep;
    reg [6:0]  from, prs;
    reg        uref;
    reg [7:0]  i;                           // a bit (the sort, the reference's distance)
    reg [7:0]  run;
    reg        sv;                          // the sort: a bit's reliability read (rs), for bit si
    wire [5:0] rs = oq[5:0];
    reg [7:0]  si;
    reg [7:0]  u;                           // a half row to read: {row, half}
    reg [6:0]  nb, r, piv, a;               // the basis so far; a row (FIND); the pivot; the pair's first
    reg        single;                      // S_D2: the singles pass (a: 127)
    reg [7:0]  oi, c;                       // the order's place being tried, and its column
    reg        found;
    reg [H-1:0] p0, p1, q0, q1, h0, pend;   // the pivot row, row nb (the swap), a row's first half, a write
    reg         pc, qc, b0;                 // column c's bit: in the pivot row, in row nb, in a row's first half
    reg         er_v, er_nb, er_piv, er_bit;   // ER's second stage: a row in, which it is, its bit c
    reg [6:0]   er_row;
    reg [N-1:0] er_r;
    reg        pend_v;
    reg [6:0]  pend_r;
    reg [N-1:0] cw0, ca, bcw;
    wire [7:0]  bsel = oq;                  // S_X0: the row's basis column (read with its first half)
    reg         x0v, x0f, x0last;           // S_X0's second stage: a row, its decision, the last one
    reg [N-1:0] x0r;
    // S_F2, two stages a bit (108 MHz): its group of 16 differences (and its reliability's read), then
    // its difference (and the reliability); added the clock after
    reg         f2v1, f2v, f2d;
    reg  [15:0] f2g;
    reg  [3:0]  f2i;
    reg  [5:0]  f2r;
    wire [175:0] dv = {2'b00, bcw ^ hr};
    reg [35:0] g0, g1;
    reg [1:0]  gk;
    reg [6:0]  k;
    reg [8:0]  gi;
    reg [1:0]  btype;                       // the winner: 0 cw0, 1 cw0 + row ba, 2 cw0 + rows ba and bb
    reg [6:0]  ba, bb;
    reg [15:0] dref;

    reg         hc_r;                       // the column's half, and its bit in it (S_E1)
    reg  [6:0]  bc_r;
    wire        hc = hc_r;
    wire [6:0]  bc = bc_r;
    wire [N-1:0] mrow = {mq, h0};           // a row back: its second half in mq, its first in h0
    wire [175:0] bcw_pad = {2'b00, bcw};
    assign rd_data = bcw_pad[{rd_byte, 3'b000} +: 8];

    // ── the distances: a candidate's half rows in (cv, xs, xh: the table addresses), 11 lookups back
    // the next clock, their sum the clock after, the halves added ──
    reg         cv;
    reg [1:0]   ct;
    reg [6:0]   cta, ctb;
    reg         v4;                         // a candidate's distance (dtot), compared the next clock
    reg [1:0]   ct4;
    reg [6:0]   ta4, tb4;
    reg [13:0]  dtot;
    reg         v1, v1b, v1c, v2, v3;
    reg         h1, h1b, h1c, h2, h3;
    reg [1:0]   ct1, ct1b, ct1c, ct2, ct3;
    reg [6:0]   ta1, tb1, ta1b, tb1b, ta1c, tb1c, ta2, tb2, ta3, tb3;
    reg [10:0]  sa0, sa1, sb0, sb1;         // the lookups in threes first (0.29: timing, the chip fuller)
    reg [12:0]  pa, pb, ph0, p_r;           // the lookups' two partial sums; the first half's; a half's
    integer q;
    always @(posedge clk) begin
        v1 <= cv && !f_rd; h1 <= xh; ct1 <= ct; ta1 <= cta; tb1 <= ctb;
        for (q = 0; q < 11; q = q + 1) tqr[q] <= t_q[q];
        v1b <= v1; h1b <= h1; ct1b <= ct1; ta1b <= ta1; tb1b <= tb1;
        sa0 <= {2'd0, tqr[0]} + {2'd0, tqr[1]} + {2'd0, tqr[2]}; sa1 <= {2'd0, tqr[3]} + {2'd0, tqr[4]} + {2'd0, tqr[5]};
        sb0 <= {2'd0, tqr[6]} + {2'd0, tqr[7]} + {2'd0, tqr[8]}; sb1 <= {2'd0, tqr[9]} + {2'd0, tqr[10]};
        v1c <= v1b; h1c <= h1b; ct1c <= ct1b; ta1c <= ta1b; tb1c <= tb1b;
        pa <= {2'd0, sa0} + {2'd0, sa1};
        pb <= {2'd0, sb0} + {2'd0, sb1};
        v2 <= v1c; h2 <= h1c; ct2 <= ct1c; ta2 <= ta1c; tb2 <= tb1c;
        p_r <= pa + pb;
        v3 <= v2; h3 <= h2; ct3 <= ct2; ta3 <= ta2; tb3 <= tb2;
        if (v3 && !h3) ph0 <= p_r;
        v4 <= v3 && h3; ct4 <= ct3; ta4 <= ta3; tb4 <= tb3;
        dtot <= {1'b0, ph0} + {1'b0, p_r};
    end
    wire pipe_busy = cv || v1 || v1b || v1c || v2 || v3 || v4;

    // the block RAM's read address, by state
    always @(*) begin
        case (st)
            S_SH, S_SO: ora = {O_REL, i};
            S_F2:       ora = {O_RREF, i};
            S_X0:       ora = {O_BAS, 1'b0, rr_row};
            default:    ora = {O_ORD, oi};
        endcase
    end

    always @(posedge clk) begin
        i0 <= 1'b0; mwe <= 1'b0; cv <= 1'b0;
        t_we <= 1'b0; owe <= 1'b0;
        if (in_we && !busy) begin owe <= 1'b1; owa <= {in_sel ? O_RREF : O_REL, in_addr}; owd <= {2'd0, in_data[5:0]}; end
        // the distances' end: a candidate's second half: the nearest so far (strictly: the first of
        // equals stays, as the model)
        if (v4 && {2'd0, dtot} < best) begin best <= {2'd0, dtot}; btype <= ct4; ba <= ta4; bb <= tb4; end
        // a row's second half, written the clock after its first
        if (pend_v) begin mwe <= 1'b1; mwa <= {pend_r, 1'b1}; mwd <= pend; pend_v <= 1'b0; end
        if (rst) begin
            st <= S_IDLE; busy <= 1'b0; full <= 1'b0; pend_v <= 1'b0;
        end else case (st)
            S_IDLE: if (start) begin
                busy <= 1'b1; full <= 1'b0; dep <= depth; prs <= pairs; from <= 7'd91 - pairs; uref <= use_ref;
                i <= 8'd0; st <= S_SC;
            end
            // ── the order: counts, places from the most reliable down, then the bits into their places ──
            S_SC: begin cnt[i[5:0]] <= 8'd0; i <= i + 8'd1; if (i == 8'd63) begin i <= 8'd0; sv <= 1'b0; st <= S_SH; end end
            S_SH: begin                         // the reliability read a clock ahead (rs, the block RAM's word)
                if (sv) cnt[rs] <= cnt[rs] + 8'd1;   // missed 108 MHz
                sv <= i < N; si <= i;
                if (i < N) i <= i + 8'd1;
                else if (!sv) begin i <= 8'd63; run <= 8'd0; st <= S_SP; end
            end
            S_SP: begin
                cnt[i[5:0]] <= run; run <= run + cnt[i[5:0]];
                i <= i - 8'd1;
                if (i == 8'd0) begin i <= 8'd0; sv <= 1'b0; st <= S_SO; end
            end
            S_SO: begin
                if (sv) begin owe <= 1'b1; owa <= {O_ORD, cnt[rs]}; owd <= si; cnt[rs] <= cnt[rs] + 8'd1; end
                sv <= i < N; si <= i;
                if (i < N) i <= i + 8'd1;
                else if (!sv) begin f_rd <= 1'b1; tm <= 9'd0; st <= S_T0; end
            end
            // ── the tables: {h, mask} in order; mask = top bit k + the rest: the rest's sum (read, written
            // at least two masks before) + the reliability of bit k (0: the empty mask) ──
            S_T0: begin
                if (tm[7:0] == 8'd0) begin t_we <= 1'b1; t_wa <= tm; st <= S_T2; zero <= 1'b1; end
                else begin f_ra <= {tm[8], tm[7:0] & ~topbit(tm[7:0])}; rel_ra <= {tm[8], topk(tm[7:0])}; zero <= 1'b0; st <= S_T1; end
            end
            S_T1: st <= S_C2;                   // the rest's sum: in t_q the clock after next
            S_C2: st <= S_C4;                   // the lookups registered (tqr), their sums (fw), written: 108 MHz
            S_C4: st <= S_C3;
            S_C3: begin t_we <= 1'b1; t_wa <= tm; st <= S_T2; end
            S_T2: begin
                tm <= tm + 9'd1;
                if (tm == 9'd511) begin f_rd <= 1'b0; gi <= 9'd0; k <= 7'd0; gk <= 2'd0; st <= S_GI; end
                else st <= S_T0;
            end
            // ── the matrix from the generator: row k = the unit vector k and its parity bits ──
            S_GI: begin
                if (gi < 3 * K) begin i0 <= 1'b1; ga <= gi; gi <= gi + 9'd1; end
                if (rv) begin
                    if (gk == 2'd0) g0 <= gq;
                    else if (gk == 2'd1) g1 <= gq;
                    else begin
                        mwe <= 1'b1; mwa <= {k, 1'b0}; mwd <= (k < H) ? ({{(H-1){1'b0}}, 1'b1} << k) : {H{1'b0}};
                        pend_v <= 1'b1; pend_r <= k;
                        pend <= {gq[10:0], g1, g0, (k >= H) ? (4'd1 << (k - H)) : 4'd0};
                        k <= k + 7'd1;
                        if (k == K - 1) begin nb <= 7'd0; oi <= 8'd0; after <= S_E0; st <= S_WD; end
                    end
                    gk <= gk == 2'd2 ? 2'd0 : gk + 2'd1;
                end
            end
            // ── elimination: the next column, its pivot row (EF), the two rows (EP), swap and clear (ER) ──
            S_E0: begin
                if (nb == K) begin u <= 8'd0; cw0 <= {N{1'b0}}; x0v <= 1'b0; st <= S_X0; end
                else if (oi == N) begin busy <= 1'b0; st <= S_IDLE; end            // fewer than 91: no codeword
                else begin r <= nb; found <= 1'b0; st <= S_E1; end      // the order's place oi: in oq next
            end
            S_E1: begin c <= oq; hc_r <= oq >= 8'd87; bc_r <= oq >= 8'd87 ? oq - 8'd87 : oq[6:0]; st <= S_EF; end
            S_EF: begin                         // rows nb.. at the column's half: the first with its bit
                if (!found && r < K) begin i0 <= 1'b1; t0 <= {r, hc}; ma <= {r, hc}; r <= r + 7'd1; end
                if (rv && !found && mq[bc]) begin found <= 1'b1; piv <= rr_row; end
                if (!i0 && !i1 && (found || r == K)) begin
                    if (found) begin u <= 8'd0; st <= S_EP; end
                    else begin oi <= oi + 8'd1; st <= S_E0; end
                end
            end
            S_EP: begin                         // 4 half rows: the pivot row's, row nb's
                if (u < 8'd4) begin
                    i0 <= 1'b1; t0 <= u;
                    ma <= u[1] ? {nb, u[0]} : {piv, u[0]};
                    u <= u + 8'd1;
                end
                if (rv) case (t2[1:0])
                    2'd0: p0 <= mq;
                    2'd1: p1 <= mq;
                    2'd2: q0 <= mq;
                    default: begin
                        q1 <= mq; u <= 8'd0; er_v <= 1'b0; st <= S_ER;
                        pc <= hc ? p1[bc] : p0[bc];
                        qc <= hc ? mq[bc] : q0[bc];
                    end
                endcase
            end
            S_ER: begin                         // each row: the swap, then the pivot row added where the bit is
                if (u < 2 * K) begin i0 <= 1'b1; t0 <= u; ma <= u; u <= u + 8'd1; end
                if (rv && !rr_h) begin h0 <= mq; b0 <= mq[bc]; end
                er_v <= rv && rr_h;
                if (rv && rr_h) begin           // a row in: kept, with its bit c and which row it is
                    er_r <= mrow; er_row <= rr_row; er_nb <= rr_row == nb; er_piv <= rr_row == piv;
                    er_bit <= hc ? mq[bc] : b0;
                end
                if (er_v) begin : er_out        // the clock after: the swap, the pivot row added, written
                    reg [N-1:0] nr;
                    reg         cbit;
                    nr = er_nb ? {p1, p0} : er_piv ? {q1, q0} : er_r;
                    cbit = er_nb ? pc : er_piv ? qc : er_bit;
                    if (!er_nb && cbit) nr = nr ^ {p1, p0};
                    mwe <= 1'b1; mwa <= {er_row, 1'b0}; mwd <= nr[H-1:0];
                    pend_v <= 1'b1; pend_r <= er_row; pend <= nr[N-1:H];
                    if (er_row == K - 1) begin owe <= 1'b1; owa <= {O_BAS, 1'b0, nb}; owd <= c; nb <= nb + 7'd1; oi <= oi + 8'd1; after <= S_E0; st <= S_WD; end
                end
            end
            // ── cw0: the rows of the basis bits decided 1, added ──
            S_X0: begin                         // (a row's basis column read with its first half, its
                                                // decision with its second: 108 MHz)
                if (u < 2 * K) begin i0 <= 1'b1; t0 <= u; ma <= u; u <= u + 8'd1; end
                if (rv && !rr_h) h0 <= mq;
                x0v <= rv && rr_h;              // the row and its decision, added the clock after
                if (rv && rr_h) begin x0r <= mrow; x0f <= hd[bsel]; x0last <= rr_row == K - 1; end
                if (x0v) begin
                    if (x0f) cw0 <= cw0 ^ x0r;
                    if (x0last) begin best <= 16'hFFFF; st <= S_D1; end
                end
            end
            // ── the candidates: cw0; cw0 + a row (depth 1); cw0 + two of the last `pairs` rows (depth 2) ──
            S_D1: begin                         // cw0's first half, then (S_D0) its second
                cv <= 1'b1; xs <= cw0[H-1:0] ^ hd[H-1:0]; xh <= 1'b0; ct <= 2'd0; cta <= 7'd0; ctb <= 7'd0;
                st <= S_D0;
            end
            S_D0: begin
                cv <= 1'b1; xs <= cw0[N-1:H] ^ hd[N-1:H]; xh <= 1'b1;
                if (dep == 2'd0) st <= S_DW;
                else begin u <= 8'd0; a <= 7'd127; single <= 1'b1; st <= S_D2; end
            end
            S_D2: begin                         // a == 127 (single): the singles pass; else the pairs on row a
                if (u < 2 * K) begin i0 <= 1'b1; t0 <= u; isa0 <= u[7:1] == a; ma <= u; u <= u + 8'd1; end
                if (rv) begin : d2_half         // each half row as it comes: a candidate's half, or row a's
                    reg [H-1:0] cb, hb;
                    cb = rr_h ? cw0[N-1:H] : cw0[H-1:0];
                    hb = rr_h ? hd[N-1:H] : hd[H-1:0];
                    if (single) begin cv <= 1'b1; xs <= cb ^ mq ^ hb; xh <= rr_h; ct <= 2'd1; cta <= rr_row; ctb <= 7'd0; end
                    else if (isa1) begin if (rr_h) ca[N-1:H] <= cb ^ mq; else ca[H-1:0] <= cb ^ mq; end
                    else begin
                        cv <= 1'b1; xs <= (rr_h ? ca[N-1:H] : ca[H-1:0]) ^ mq ^ hb; xh <= rr_h;
                        ct <= 2'd2; cta <= a; ctb <= rr_row;
                    end
                end
                if (rv && rr_h) begin
                    if (rr_row == K - 1) begin          // a pass done: the next
                        if (dep == 2'd2 && prs > 7'd1 && (single || a + 7'd1 < K - 1)) begin
                            a <= single ? from : a + 7'd1; single <= 1'b0;
                            u <= {(a == 7'd127 ? from : a + 7'd1), 1'b0};
                        end else st <= S_DW;
                    end
                end
            end
            S_DW: if (!pipe_busy) st <= S_F0;
            // ── the winner again (its rows), then its distance from the reference ──
            S_F0: begin
                bcw <= cw0;
                if (btype == 2'd0) begin i <= 8'd0; dref <= 16'd0; f2v1 <= 1'b0; f2v <= 1'b0; st <= uref ? S_F2 : S_DONE; end
                else begin u <= 8'd0; st <= S_F1; end
            end
            S_F1: begin                         // rows ba and bb, both halves (bb only for a pair)
                if (u < 8'd4) begin i0 <= 1'b1; t0 <= u; ma <= {u[1] ? bb : ba, u[0]}; u <= u + 8'd1; end
                if (rv && !t2[0]) h0 <= mq;
                if (rv && t2[0] && (!t2[1] || btype == 2'd2)) bcw <= bcw ^ mrow;
                if (rv && t2[1:0] == 2'd3) begin i <= 8'd0; dref <= 16'd0; f2v1 <= 1'b0; f2v <= 1'b0; st <= uref ? S_F2 : S_DONE; end
            end
            S_F2: begin                         // a bit a clock: its difference and reliability, added the next
                if (f2v && f2d) dref <= dref + {10'd0, f2r};
                f2v1 <= i < N; f2g <= dv[{i[7:4], 4'd0} +: 16]; f2i <= i[3:0];
                f2v <= f2v1; f2d <= f2g[f2i]; f2r <= oq[5:0];
                if (i < N) i <= i + 8'd1;
                else if (!f2v1 && !f2v) st <= S_DONE;
            end
            S_DONE: begin
                if (uref) best <= dref;
                full <= 1'b1; busy <= 1'b0; st <= S_IDLE;
            end
            S_WD: if (!i0 && !i1 && !pend_v && !mwe) st <= after;
            default: st <= S_IDLE;
        endcase
    end
endmodule
`default_nettype wire
