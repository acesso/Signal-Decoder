// The ft8 design's channel store (0.28): the FT8 channels' samples in the DDR3, and the DDR3 port
// for the engines that read a window back (ft8_demod). Light where iq_ring is heavy: no stream
// buffers for the S3, one sample write a 2.5 ms.
//
// A beat is one sample instant of every channel: {20'd0, ch2, ch1, ch0}, each {I, Q} 18 bits (the
// channels' FIR outputs, 3.2 kHz). Instant n (the system clock's count of them, in_inst) is at beat
// n mod 2^RB (2^18: 81.9 s), so a window is found from its first instant's number alone. Beats are
// written 8 at a time (an aligned group of 8 instants, one command) when the group's last arrives.
// The ring's first 64 beats are written again just past its end (beats 2^RB ..): a read of up to 64
// that starts near the end runs on into them, so no read has to be split.
//
// The client: one request at a time (c_rq held until c_ack): a read of c_len + 1 beats (up to 64)
// from beat c_beat, its beats on c_rv in order. A read goes to the controller as commands of 2^k beats
// inside a page of 128 (0.29, on the chip: a command's beats stay in its page, the column wrapping;
// a command of any other length stops its reads for good; one the clock after another is lost), e.g.
// 32 beats from a page's beat 100 as 16, 8, 4 and the next page's 4; or a write of 8, their data pulled from c_wd (c_pull
// takes the beat in front and moves the client on; the first at c_ack). The samples go first.
//
// Runs in the DDR3 controller's user clock. The samples come from the system clock with a toggle
// handshake (the data held steady until the next: ~31,000 clocks apart).
`timescale 1ns/1ps
`default_nettype none
module ch_store #(
    parameter integer RB = 18                   // log2 of the ring's beats
) (
    input  wire         clk,            // the DDR3 user clock
    input  wire         rst,
    input  wire         calib,
    // a sample instant from the system clock: a toggle each, the data steady until the next
    input  wire         in_tog,
    input  wire [107:0] in_data,        // {ch2, ch1, ch0}
    input  wire [RB-1:0] in_inst,       // its number, mod 2^RB
    // the client (same clock)
    input  wire         c_rq,
    input  wire         c_wr,
    input  wire [23:0]  c_beat,
    input  wire [5:0]   c_len,
    output wire         c_ack,
    output wire         c_pull,
    input  wire [127:0] c_wd,
    output wire         c_rv,
    output wire [127:0] c_rd,
    // the controller's user side
    input  wire         cmd_ready,
    output reg  [2:0]   cmd,
    output wire         cmd_en,
    output wire [27:0]  addr,
    input  wire         wr_data_rdy,
    output wire [127:0] wr_data,
    output wire         wr_data_en,
    output wire         wr_data_end,
    input  wire [127:0] rd_data,
    input  wire         rd_data_valid,
    output reg  [5:0]   burst_number,
    // state, for the system clock (published with pub_tog; steady between toggles)
    output reg          pub_tog,
    output reg  [31:0]  head,           // groups of 8 instants written
    output reg  [15:0]  lost,           // instants dropped (a group still waiting)
    output wire [63:0]  dbg             // (debugging) state; read beats asked for and in
);
    localparam [2:0] CMD_WR = 3'd0, CMD_RD = 3'd1;
    reg [15:0] d_asked, d_got;

    reg [2:0] in_s;
    always @(posedge clk) in_s <= {in_s[1:0], in_tog};
    wire in_new = in_s[2] ^ in_s[1];

    reg         full;
    reg [RB-4:0] wgrp;                  // the group to write
    reg         mir;                    // its copy past the ring's end is next

    localparam [2:0] A_IDLE = 3'd0, A_WDATA = 3'd1, A_WCMD = 3'd2, A_RCMD = 3'd3, A_CDATA = 3'd4, A_CCMD = 3'd5,
                     A_RNEXT = 3'd6;  // a read's next command (also the clock between two)
    reg [2:0]  ast;
    reg [2:0]  k;
    reg [23:0] cbeat;
    reg [23:0] rb;                      // a read's next beat
    reg [6:0]  rleft;                   // and its beats still to ask for (0 .. 64)
    wire [7:0] rpage = 8'd128 - {1'b0, rb[6:0]};                       // beats to the page's end
    wire [7:0] rlim = {1'b0, rleft} < rpage ? {1'b0, rleft} : rpage;   // the next command's most
    reg  [6:0] rn;                                                      // ... to 2^k
    always @(*) casez (rlim[6:0])
        7'b1??????: rn = 7'd64; 7'b01?????: rn = 7'd32; 7'b001????: rn = 7'd16; 7'b0001???: rn = 7'd8;
        7'b00001??: rn = 7'd4;  7'b000001?: rn = 7'd2;  default: rn = 7'd1;
    endcase
    // the group filling: 8 beats in distributed RAM (one read port), by the instant's low bits
    reg [107:0] wbuf [0:7] /* synthesis syn_ramstyle = "distributed_ram" */;
    wire [2:0]  wra = ast == A_IDLE ? 3'd0 : k + 3'd1;
    wire [107:0] wbq = wbuf[wra];
    function [27:0] map(input [23:0] b);   // beat -> word address -> {bank, row, column}, as iq_ring's
        reg [26:0] a;
        begin a = {b, 3'b000}; map = {1'b0, a[12:10], a[26:13], a[9:0]}; end
    endfunction
    assign addr = map(cbeat);
    reg [107:0] wd_q;                   // the beat on offer, loaded ahead (timing); the top 20 bits are 0
    assign wr_data     = {20'd0, wd_q};
    assign wr_data_en  = (ast == A_WDATA || ast == A_CDATA) && wr_data_rdy;
    assign wr_data_end = wr_data_en;
    assign cmd_en      = (ast == A_WCMD || ast == A_RCMD || ast == A_CCMD) && cmd_ready;
    wire   take = ast == A_IDLE && !full && c_rq;
    assign c_ack  = take;
    assign c_pull = (take && c_wr) || (ast == A_CDATA && wr_data_en && k != 3'd7);
    assign c_rv   = rd_data_valid;
    assign c_rd   = rd_data;
    assign dbg = {ast, rleft, full, cmd_ready, wr_data_rdy, c_rq, c_wr, 1'b0, d_asked, d_got, 16'd0};

    reg calib_r;
    always @(posedge clk) begin
        calib_r <= calib;
        if (in_new && calib_r && !full) wbuf[in_inst[2:0]] <= in_data;
        if (rst) begin d_asked <= 16'd0; d_got <= 16'd0; end
        else begin
            if (cmd_en && cmd == CMD_RD) d_asked <= d_asked + {10'd0, burst_number} + 16'd1;
            if (rd_data_valid) d_got <= d_got + 16'd1;
        end
        if (rst) begin
            full <= 1'b0; wgrp <= {(RB - 3){1'b0}}; mir <= 1'b0; ast <= A_IDLE; k <= 3'd0;
            cmd <= CMD_WR; cbeat <= 24'd0; burst_number <= 6'd7;
            pub_tog <= 1'b0; head <= 32'd0; lost <= 16'd0;
        end else begin
            if (in_new && calib_r) begin
                if (full) lost <= lost + 16'd1;
                else if (in_inst[2:0] == 3'd7) begin full <= 1'b1; wgrp <= in_inst[RB-1:3]; end
            end
            case (ast)
                A_IDLE: if (full) begin
                    ast <= A_WDATA; k <= 3'd0; cbeat <= {{(23 - RB){1'b0}}, mir, wgrp, 3'b000};
                    cmd <= CMD_WR; burst_number <= 6'd7; wd_q <= wbq;
                end else if (c_rq) begin
                    cbeat <= c_beat; burst_number <= c_len; k <= 3'd0;
                    if (c_wr) begin ast <= A_CDATA; cmd <= CMD_WR; wd_q <= c_wd[107:0]; end
                    else begin ast <= A_RNEXT; cmd <= CMD_RD; rb <= c_beat; rleft <= {1'b0, c_len} + 7'd1; end
                end
                A_WDATA: if (wr_data_en) begin
                    if (k == 3'd7) ast <= A_WCMD;
                    k <= k + 3'd1;
                    wd_q <= wbq;
                end
                A_WCMD: if (cmd_en) begin
                    ast <= A_IDLE;
                    if (!mir && wgrp[RB-4:3] == {(RB - 6){1'b0}}) mir <= 1'b1;   // groups 0 .. 7: again past the end
                    else begin
                        mir <= 1'b0;
                        full <= 1'b0;
                        head <= head + 32'd1;
                        pub_tog <= ~pub_tog;
                    end
                end
                A_CDATA: if (wr_data_en) begin
                    if (k == 3'd7) ast <= A_CCMD;
                    k <= k + 3'd1;
                    wd_q <= c_wd[107:0];
                end
                A_RNEXT: begin
                    ast <= A_RCMD;
                    cbeat <= rb; burst_number <= rn[5:0] - 6'd1;
                    rb <= rb + {17'd0, rn}; rleft <= rleft - rn;
                end
                A_RCMD: if (cmd_en) ast <= rleft != 7'd0 ? A_RNEXT : A_IDLE;
                A_CCMD: if (cmd_en) ast <= A_IDLE;
                default: ast <= A_IDLE;
            endcase
        end
    end
endmodule
`default_nettype wire
