// ch_store's client port shared by two (the ft8 design, 0.28): a, ch_win (reads only), and b, ft8_demod
// (reads and writes). The port is one client's at a time; when the other asks, the owner's next
// request waits, the owner's reads in flight come in (their beats are the owner's: no tags), and the
// port changes hands for at least one request. Writes are b's alone, so the store's pulls are b's.
`timescale 1ns/1ps
`default_nettype none
module ch_arb (
    input  wire         clk,
    input  wire         rst,
    input  wire         a_rq,
    input  wire [23:0]  a_beat,
    input  wire [5:0]   a_len,
    output wire         a_ack,
    output wire         a_rv,
    input  wire         b_rq,
    input  wire         b_wr,
    input  wire [23:0]  b_beat,
    input  wire [5:0]   b_len,
    output wire         b_ack,
    output wire         b_pull,
    output wire         b_rv,
    // to the store
    output wire         c_rq,
    output wire         c_wr,
    output wire [23:0]  c_beat,
    output wire [5:0]   c_len,
    input  wire         c_ack,
    input  wire         c_pull,
    input  wire         c_rv,
    output wire [15:0]  dbg                  // (debugging) {own, fresh, a_rq, b_rq, out}
);
    reg        own;                      // 0: a, 1: b
    reg        fresh;                    // just handed over: the new owner's first request goes
    reg [11:0] out;                      // read beats asked for and not yet in
    assign dbg = {own, fresh, a_rq, b_rq, out};
    wire cur = own ? b_rq : a_rq;
    wire oth = own ? a_rq : b_rq;
    assign c_rq   = cur && (!oth || fresh);
    assign c_wr   = own && b_wr;
    assign c_beat = own ? b_beat : a_beat;
    assign c_len  = own ? b_len : a_len;
    assign a_ack  = c_ack && !own;
    assign b_ack  = c_ack && own;
    assign b_pull = c_pull;
    assign a_rv   = c_rv && !own;
    assign b_rv   = c_rv && own;
    always @(posedge clk) begin
        if (rst) begin
            own <= 1'b0; fresh <= 1'b0; out <= 12'd0;
        end else begin
            out <= out + ((c_ack && !c_wr) ? {6'd0, c_len} + 12'd1 : 12'd0) - {11'd0, c_rv};
            if (c_ack) fresh <= 1'b0;
            else if (oth && !c_rq && out == 12'd0 && !c_rv) begin own <= ~own; fresh <= 1'b1; end
        end
    end
endmodule
`default_nettype wire
