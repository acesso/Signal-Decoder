// LDPC (174,91) belief propagation for FT8/FT4/JS8 (the ft8 design, MODE-DESIGNS.md): the S3's deep
// decoder sends a candidate's 174 LLRs, the engine says whether they decode and to what. Bit for bit
// the model in esp32-cat-bridge/main/ft8_deep.c (bp_fixed, 6-bit LLRs at 3 steps a unit), which
// decodes as many messages as the S3's own floats on recorded windows:
//
//   each iteration: the bits (V): tot = llr + the bit's 3 check messages, the hard decision tot > 0;
//   then the checks (C), edge by edge from the table: the bit's message to the check v = tot - its
//   last message from it (saturated to +-31), S = the check's sum of phi(|v|); out to each edge
//   phi^-1(S - phi(|v|)) with the sign of the others' (as ft8_lib's -2 atanh(prod tanh(-v / 2))); and
//   the check's parity of the hard decisions. A codeword (no check odd) stops it; so do the
//   iterations' end and WSJT-X's early stop (with early: the odd checks not fewer for 5 iterations,
//   after 10, more than 15 left).
//
// An edge in 4 clocks, out in 1: about 2,800 clocks an iteration, 0.65 ms for 25 at 108 MHz. The
// bits' memories in one block RAM, a word a bit ({tot, llr, its 3 check messages}: one read a clock,
// each write the word read before with its part changed), the edge table in another
// (ldpc_edges.hex), phi in logic (ldpc_tabs.v: ldpc_phi, ldpc_inv; tools/gen_ldpc_rom.ts makes both).
`timescale 1ns/1ps
`default_nettype none
module ldpc_bp (
    input  wire        clk,
    input  wire        rst,
    input  wire        llr_we,             // an LLR at llr_addr (0..173), 6-bit two's complement
    input  wire [7:0]  llr_addr,
    input  wire [5:0]  llr_data,
    input  wire        start,              // a pulse: decode the LLRs held
    input  wire [5:0]  max_iter,           // 1..63
    input  wire        early,
    output reg         busy,
    output reg         ok,                 // the last decode found a codeword
    output reg  [5:0]  iters,              // its iterations (bit passes) run
    input  wire [4:0]  rd_byte,            // the hard decisions, 8 a byte, bit 0 first (22 bytes)
    output wire [7:0]  rd_data
);

    reg [10:0] erom [0:521];               // {last of its check, slot, bit}
`ifdef SIM
    initial $readmemh("ldpc_edges.hex", erom);
`else
    initial $readmemh("../../rtl/ldpc_edges.hex", erom);
`endif
    reg  [9:0]  ea;
    reg  [10:0] eq;
    always @(posedge clk) eq <= erom[ea];

    // a bit's word: {tot 8, llr 6, the messages from its checks 2, 1, 0: 6 each}
    reg  [31:0] bm [0:255];
    reg  [7:0]  bra;                        // the read address: what ra will be (the word in bq with ra)
    reg  [31:0] bq;
    reg         bwe;                        // the write: on the edge the LUT RAMs' writes were
    reg  [7:0]  bwa;
    reg  [31:0] bwd;
    always @(posedge clk) begin
        if (bwe) bm[bwa] <= bwd;
        bq <= bm[bra];
    end
    reg  [175:0] plain;
    assign rd_data = plain[{rd_byte, 3'b000} +: 8];

    localparam [3:0] S_IDLE = 4'd0, S_V = 4'd1, S_VD = 4'd2, S_VCHK = 4'd3, S_CW = 4'd4, S_CA = 4'd5, S_CB = 4'd6,
                     S_CC = 4'd7, S_CD = 4'd8, S_O = 4'd9, S_END = 4'd10, S_PRE = 4'd11;
    reg [3:0]  st;
    reg [5:0]  iter, maxi;
    reg        ear, first;                  // first: iteration 0, every message still 0
    reg [7:0]  n;
    reg [7:0]  ones;
    reg [6:0]  errors, last;
    reg [5:0]  flat;                        // (as the model's: past 7 before iteration 10)
    reg [5:0]  flat_n;
    reg        stop_e;
    reg [9:0]  j;                           // the next edge
    reg [2:0]  k, e;                        // edges of this check taken; the one going out
    reg [1:0]  dr;
    reg [10:0] S;
    reg        neg, par;
    reg signed [5:0] v_r;
    reg [7:0]  vn;
    reg [1:0]  vs;
    reg        vlast;
    reg [7:0]  ph [0:6];
    reg        sg [0:6];
    reg [7:0]  en [0:6];
    reg [1:0]  es [0:6];
    reg [31:0] ew [0:7] /* synthesis syn_ramstyle = "distributed_ram" */;   // the edges' words, for their writes
    reg [31:0] cw;                          // S_CB's word, kept for S_CD

    // The memory's one read address: the bit in the V pass, the edge's bit in the C pass; ra the
    // address whose word is in bq (bra the next ra, the block RAM's address)
    reg  [7:0]  ra;
    wire [5:0]  m0 = bq[5:0], m1 = bq[11:6], m2 = bq[17:12];
    wire [5:0]  l_a = bq[23:18];
    wire [7:0]  t_a = bq[31:24];
    wire [7:0]  cn = eq[7:0];
    wire [1:0]  cs = eq[9:8];
    always @(*) begin
        bra = ra;
        if (st == S_V) bra = n;
        else if (st == S_CA) bra = cn;
    end

    // V, a pipeline: the address (S_V), the words, the total and the hard decision
    reg         v1, v2, v3;
    reg  [7:0]  n1, n2;
    reg signed [7:0] s2;
    reg  [5:0]  m0r, m1r, m2r, lr;
    reg  [23:0] w2;                         // the word's other parts, for its write
    wire signed [7:0] tot_n = $signed({{2{lr[5]}}, lr}) + (first ? 8'sd0 : $signed({{2{m0r[5]}}, m0r}) +
                              $signed({{2{m1r[5]}}, m1r}) + $signed({{2{m2r[5]}}, m2r}));
    // C, an edge in: S_CA the word, S_CB the bit's total and message, S_CC the message to the check
    reg  [7:0]  tq;
    reg  [5:0]  mq;
    wire signed [8:0] v_full = $signed({tq[7], tq}) - (first ? 9'sd0 : $signed({{3{mq[5]}}, mq}));
    wire signed [5:0] v_sat = v_full > 9'sd31 ? 6'sd31 : v_full < -9'sd31 ? -6'sd31 : v_full[5:0];
    wire [4:0]  v_mag = v_r[5] ? -v_r : v_r;
    wire [7:0]  v_phi;
    ldpc_phi u_phi (.m(v_mag), .p(v_phi));
    // C, the edges out (S_O): the phi-domain value (A), then phi back, the sign, the write (B)
    wire [10:0] d = S - {3'd0, ph[e]};
    reg         oa;
    reg  [7:0]  u_r, on_n;
    reg  [1:0]  on_s;
    reg         on_neg;
    wire [4:0]  o_mag;
    ldpc_inv u_inv (.u(u_r), .m(o_mag));
    wire [5:0]  o_val = on_neg ? -{1'b0, o_mag} : {1'b0, o_mag};
    reg  [31:0] on_w;
    // the writes: an edge out (stage B: its word with its message), a total (V), an LLR (idle: the
    // rest of its word is written before it is read)
    always @(*) begin
        bwe = 1'b0; bwa = on_n; bwd = {on_w[31:6], o_val};
        if (oa) begin
            bwe = 1'b1;
            if (on_s == 2'd1) bwd = {on_w[31:12], o_val, on_w[5:0]};
            else if (on_s == 2'd2) bwd = {on_w[31:18], o_val, on_w[11:0]};
        end else if (v3) begin
            bwe = 1'b1; bwa = n2; bwd = {s2, w2};
        end else if (llr_we && !busy) begin
            bwe = 1'b1; bwa = llr_addr; bwd = {8'd0, llr_data, 18'd0};
        end
    end
    wire [6:0]  errors_n = errors + {6'd0, par};

    always @(posedge clk) begin
        // the V pipeline's stages (its writes only while valid)
        v1 <= st == S_V;                        // ra holds a bit's address
        m0r <= m0; m1r <= m1; m2r <= m2; lr <= l_a; n1 <= ra;   // its words, with it
        v2 <= v1; s2 <= tot_n; n2 <= n1;        // the total registered, then written (108 MHz)
        w2 <= {lr, m2r, m1r, m0r};
        v3 <= v2;
        if (v3) begin
            plain[n2] <= s2 > 8'sd0;
            ones <= ones + {7'd0, s2 > 8'sd0};
        end
        if (rst) begin
            st <= S_IDLE; busy <= 1'b0; ok <= 1'b0; iters <= 6'd0; oa <= 1'b0;
        end else case (st)
            S_IDLE: if (start) begin
                busy <= 1'b1; ok <= 1'b0; maxi <= max_iter; ear <= early;
                iter <= 6'd0; first <= 1'b1; last <= 7'd127; flat <= 6'd0; plain <= 176'd0;
                n <= 8'd0; ones <= 8'd0; st <= S_V;
            end
            S_V: begin                          // bit n's address; its total two clocks on
                ra <= n;
                n <= n + 8'd1;
                if (n == 8'd173) begin dr <= 2'd0; st <= S_VD; end
            end
            S_VD: begin                         // the last bits through the pipeline
                dr <= dr + 2'd1;
                if (dr == 2'd3) st <= S_VCHK;
            end
            S_VCHK: begin
                if (ones == 8'd0) begin busy <= 1'b0; iters <= iter + 6'd1; st <= S_IDLE; end   // all zeros: not a message
                else begin j <= 10'd0; ea <= 10'd0; errors <= 7'd0; k <= 3'd0; S <= 11'd0; neg <= 1'b0; par <= 1'b0; st <= S_CW; end
            end
            S_CW: st <= S_CA;                   // the table's word for edge j: two clocks
            S_CA: begin                         // eq: edge j
                ra <= cn; vn <= cn; vs <= cs; vlast <= eq[10];
                ea <= j + 10'd1;                // the next edge's word, in eq by the next S_CA
                st <= S_CB;
            end
            S_CB: begin
                cw <= bq;
                tq <= t_a;
                mq <= vs == 2'd0 ? m0 : vs == 2'd1 ? m1 : m2;
                st <= S_CC;
            end
            S_CC: begin v_r <= v_sat; st <= S_CD; end
            S_CD: begin
                ph[k] <= v_phi; sg[k] <= v_r[5]; en[k] <= vn; es[k] <= vs; ew[k] <= cw;
                S <= S + {3'd0, v_phi};
                neg <= neg ^ v_r[5];
                par <= par ^ plain[vn];
                j <= j + 10'd1;
                k <= k + 3'd1;
                if (vlast) begin e <= 3'd0; st <= S_O; end
                else st <= S_CA;
            end
            S_O: begin                          // edge e's stage A; stage B (above) writes e - 1
                oa <= e < k;
                if (e < k) begin
                    u_r <= d > 11'd255 ? 8'd255 : d[7:0];
                    on_n <= en[e]; on_s <= es[e]; on_w <= ew[e];
                    on_neg <= ((k[0] ^ 1'b1) ^ neg ^ sg[e]) ^ 1'b1;   // k: the degree; (k - 1) & 1 = !k[0]
                end
                e <= e + 3'd1;
                if (e == k) begin               // the last edge written this clock
                    errors <= errors_n;
                    k <= 3'd0; S <= 11'd0; neg <= 1'b0; par <= 1'b0;
                    st <= (j == 10'd522) ? S_PRE : S_CA;
                end
            end
            S_PRE: begin                        // the early stop's terms a clock ahead (108 MHz)
                flat_n <= errors < last ? 6'd0 : flat + 6'd1;
                stop_e <= ear && iter != 6'd0 && iter >= 6'd10 && errors > 7'd15;
                st <= S_END;
            end
            S_END: begin                        // errors: the odd checks of this iteration's decisions
                first <= 1'b0;
                if (errors == 7'd0) begin ok <= 1'b1; busy <= 1'b0; iters <= iter + 6'd1; st <= S_IDLE; end
                else if (stop_e && flat_n >= 6'd5) begin
                    busy <= 1'b0; iters <= iter + 6'd1; st <= S_IDLE;
                end else if (iter + 6'd1 == maxi) begin
                    busy <= 1'b0; iters <= maxi; st <= S_IDLE;
                end else begin
                    if (ear && iter != 6'd0) flat <= flat_n;
                    last <= errors;
                    iter <= iter + 6'd1;
                    n <= 8'd0; ones <= 8'd0; st <= S_V;
                end
            end
            default: st <= S_IDLE;
        endcase
    end
endmodule
`default_nettype wire
