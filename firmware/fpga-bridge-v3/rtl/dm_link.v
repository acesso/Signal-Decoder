// The demodulator's link (the ft8 design, 0.29): ft8_demod in the DDR3's user clock, run from the
// S3's registers (spi_regs, in the system clock), and a reader that streams beats of the DDR3 to the
// S3 a byte at a time: the DFTs ft8_demod wrote, or the channels' samples. The two share ch_store's
// client port b through a second ch_arb (its a the reader, its b the demodulator).
//
// The demodulator's parameters come straight from spi_regs: the S3 leaves them alone from go until
// busy falls, and reads the results (steady in the DDR3's clock domain) only then. busy covers the
// clocks go takes to cross.
//
// The reader keeps two beats ahead of the S3 in the system clock (cur, the beat being sent, and nxt),
// each fetched by a toggle handshake (one beat a request). At 10 MHz a 6-byte beat lasts ~5 us and a
// fetch ~1 us; rd_under records a byte that went before its beat came (the S3 then reads it again).
`timescale 1ns/1ps
`default_nettype none
module dm_link (
    input  wire         clk,
    input  wire         rst,
    // the demodulator's run (system clock)
    input  wire         go,                     // one clock
    input  wire [31:0]  step,
    input  wire [31:0]  ph0,
    input  wire [12:0]  ys,
    input  wire [17:0]  win,
    input  wire [1:0]   ch,
    input  wire         obuf,
    output wire         busy,
    output wire [51:0]  best,
    output wire [51:0]  tot,
    output wire [4:0]   bi,
    output wire [3:0]   bd,
    // the reader (system clock)
    input  wire         rd_start,               // one clock: from beat rd_beat on, rd_w bytes of each
    input  wire [23:0]  rd_beat,
    input  wire [4:0]   rd_w,                   // 1 .. 16: the beat's low bytes, the top one first
    input  wire         rd_next,                // one clock: the byte at rd_byte has gone
    output wire [7:0]   rd_byte,
    output reg          rd_under,               // since rd_start
    output wire         rd_ready,               // the beat being sent is in
    // the DDR3's user clock and ch_store's client port (through the first ch_arb's b)
    input  wire         dclk,
    input  wire         drst,
    output wire         c_rq,
    output wire         c_wr,
    output wire [23:0]  c_beat,
    output wire [5:0]   c_len,
    input  wire         c_ack,
    input  wire         c_pull,
    output wire [127:0] c_wd,
    input  wire         c_rv,
    input  wire [127:0] c_rd,
    output wire [15:0]  arb_dbg                 // (debugging) the inner ch_arb's
);
    // ── the demodulator ──
    reg        go_tog, gp;
    reg  [2:0] go_s;
    reg  [1:0] busy_s;
    wire       dm_busy;
    always @(posedge dclk) go_s <= {go_s[1:0], go_tog};
    always @(posedge clk) begin
        busy_s <= {busy_s[0], dm_busy};
        if (rst) begin go_tog <= 1'b0; gp <= 1'b0; end
        else if (go) begin go_tog <= ~go_tog; gp <= 1'b1; end
        else if (busy_s[1]) gp <= 1'b0;
    end
    assign busy = gp | busy_s[1];

    wire         m_rq, m_wr, m_ack, m_pull, m_rv;
    wire [23:0]  m_beat;
    wire [5:0]   m_len;
    ft8_demod u_dm (
        .clk(dclk), .rst(drst), .go(go_s[2] != go_s[1] && !dm_busy), .ch(ch), .win(win), .step(step), .ph0(ph0),
        .ys(ys), .obuf(obuf), .busy(dm_busy), .best(best), .tot(tot), .bi(bi), .bd(bd),
        .rq(m_rq), .rq_wr(m_wr), .rq_beat(m_beat), .rq_len(m_len), .rq_ack(m_ack), .wd_pull(m_pull), .wd(c_wd),
        .rd_v(m_rv), .rd_d(c_rd)
    );

    // ── the reader, system clock side ──
    reg  [127:0] cur, nxt;
    reg          cur_v, nxt_v, pend, drop, act;
    reg  [23:0]  fb;                            // the next beat to fetch
    reg  [3:0]   bix;                           // the byte of cur being sent
    reg  [3:0]   wl;                            // the bytes a beat, less one
    reg  [3:0]   sel;                           // cur's byte being sent: wl - bix (timing)
    reg  [7:0]   rd_byte_q;
    reg          rq_tog;
    reg  [23:0]  rq_b;
    reg  [127:0] dat;                           // the fetched beat (the DDR3 side's, steady after its toggle)
    reg          ack_tog;
    reg  [2:0]   ack_s;
    reg          ack_q;
    reg          nx;                            // rd_next, registered (timing: it enables cur's 128 bits)
    always @(posedge clk) begin ack_s <= {ack_s[1:0], ack_tog}; nx <= rd_next; end
    wire got = ack_s[2] != ack_q && !nx && !rd_start;
    wire adv = nx && bix == wl;                 // cur sent through
    always @(posedge clk) rd_byte_q <= cur[{sel, 3'b000} +: 8];
    assign rd_byte = rd_byte_q;
    assign rd_ready = cur_v;
    always @(posedge clk) begin
        if (rst) begin
            cur_v <= 1'b0; nxt_v <= 1'b0; pend <= 1'b0; drop <= 1'b0; act <= 1'b0; rd_under <= 1'b0;
            bix <= 4'd0; wl <= 4'd15; sel <= 4'd15; rq_tog <= 1'b0; ack_q <= 1'b0; fb <= 24'd0; rq_b <= 24'd0;
        end else if (rd_start) begin
            cur_v <= 1'b0; nxt_v <= 1'b0; drop <= pend; act <= 1'b1; rd_under <= 1'b0;
            fb <= rd_beat; bix <= 4'd0; wl <= rd_w[3:0] - 4'd1; sel <= rd_w[3:0] - 4'd1;
        end else begin
            if (nx) begin
                if (!cur_v) rd_under <= 1'b1;
                if (adv) begin bix <= 4'd0; sel <= wl; cur <= nxt; cur_v <= nxt_v; nxt_v <= 1'b0; end
                else begin bix <= bix + 4'd1; sel <= sel - 4'd1; end
            end
            if (got) begin
                ack_q <= ack_s[2]; pend <= 1'b0;
                if (drop) drop <= 1'b0;
                else begin
                    fb <= fb + 24'd1;
                    if (!cur_v) begin cur <= dat; cur_v <= 1'b1; end
                    else begin nxt <= dat; nxt_v <= 1'b1; end
                end
            end else if (act && !pend && !(cur_v && nxt_v)) begin
                rq_tog <= ~rq_tog; rq_b <= fb; pend <= 1'b1;
            end
        end
    end

    // ── the reader, DDR3 side: one beat a request ──
    reg  [2:0]  rq_s;
    reg         r_rq;
    reg  [23:0] r_beat;
    wire        r_ack, r_rv;
    always @(posedge dclk) rq_s <= {rq_s[1:0], rq_tog};
    always @(posedge dclk) begin
        if (drst) begin r_rq <= 1'b0; ack_tog <= 1'b0; end
        else begin
            if (rq_s[2] != rq_s[1]) begin r_rq <= 1'b1; r_beat <= rq_b; end
            else if (r_ack) r_rq <= 1'b0;
            if (r_rv) begin dat <= c_rd; ack_tog <= ~ack_tog; end
        end
    end

    ch_arb u_arb (
        .clk(dclk), .rst(drst),
        .a_rq(r_rq), .a_beat(r_beat), .a_len(6'd0), .a_ack(r_ack), .a_rv(r_rv),
        .b_rq(m_rq), .b_wr(m_wr), .b_beat(m_beat), .b_len(m_len), .b_ack(m_ack), .b_pull(m_pull), .b_rv(m_rv),
        .c_rq(c_rq), .c_wr(c_wr), .c_beat(c_beat), .c_len(c_len), .c_ack(c_ack), .c_pull(c_pull), .c_rv(c_rv),
        .dbg(arb_dbg)
    );
endmodule
`default_nettype wire
