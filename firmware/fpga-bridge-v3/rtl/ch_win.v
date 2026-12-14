// An FT8 channel's FFT window from the DDR3 (the ft8 design, 0.28): ft8_multi asks for 1024 instants
// of one channel and reads them from a 512-sample buffer (one block RAM, where the channels' rings
// took two each) while the rest arrive. A store client (ch_store, through ch_arb): 16 reads of 64
// beats, the channel's 36 bits of each beat into the buffer.
//
// Flow, across the two clocks: the loader counts the 64-sample chunks it has written (wcnt) and
// ft8_multi the chunks it has read (ccnt), each free-running mod 32 and crossed in Gray code; each
// side takes the other's count at a window's start as its base, so neither needs a reset in step.
// A chunk is read once written, and written once the chunk 8 before it (its place) has been read.
`timescale 1ns/1ps
`default_nettype none
module ch_win #(
    parameter integer RB = 18
) (
    // ft8_multi's side (the system clock)
    input  wire          clk,
    input  wire [8:0]    ra,
    output reg  [35:0]   rd,             // a clock after ra
    input  wire          w_tog,          // a toggle a window, w_start and w_ch steady until the next
    input  wire [RB-1:0] w_start,        // its first instant
    input  wire [1:0]    w_ch,
    input  wire [4:0]    ccnt_g,         // chunks read (Gray)
    output reg  [4:0]    wcnt_g,         // chunks written (Gray, the DDR3's clock)
    // the store's side (the DDR3 user clock)
    input  wire          dclk,
    input  wire          drst,
    output reg           c_rq,
    output wire [23:0]   c_beat,
    output wire [5:0]    c_len,
    input  wire          c_ack,
    input  wire          c_rv,
    input  wire [127:0]  c_rd
);
    reg [35:0] mem [0:511];
    reg        we;
    reg [8:0]  wa;
    reg [35:0] wd;
    always @(posedge dclk) if (we) mem[wa] <= wd;
    always @(posedge clk) rd <= mem[ra];

    function [4:0] gray2bin(input [4:0] g);
        gray2bin = {g[4], g[4] ^ g[3], g[4] ^ g[3] ^ g[2], g[4] ^ g[3] ^ g[2] ^ g[1], g[4] ^ g[3] ^ g[2] ^ g[1] ^ g[0]};
    endfunction

    reg [2:0]  t_s;
    reg [4:0]  c_s1, c_s2;
    always @(posedge dclk) begin t_s <= {t_s[1:0], w_tog}; c_s1 <= ccnt_g; c_s2 <= c_s1; end
    wire [4:0] ccnt = gray2bin(c_s2);

    reg          act;
    reg [RB-1:0] start;
    reg [1:0]    ch;
    reg [4:0]    i;                      // chunks asked for
    reg [9:0]    rb;                     // beats in
    reg [4:0]    cbase, wcnt;
    wire [4:0]   used = ccnt - cbase;    // chunks ft8_multi has read
    wire [4:0]   ahead = i - used;
    wire [RB-1:0] b0 = start + {i[3:0], 6'd0};
    assign c_beat = {{(24 - RB){1'b0}}, b0};
    assign c_len  = 6'd63;

    always @(posedge dclk) begin
        we <= 1'b0;
        if (drst) begin
            act <= 1'b0; c_rq <= 1'b0; wcnt <= 5'd0; wcnt_g <= 5'd0;
        end else begin
            if (t_s[2] ^ t_s[1]) begin
                act <= 1'b1; start <= w_start; ch <= w_ch; i <= 5'd0; rb <= 10'd0; cbase <= ccnt; c_rq <= 1'b0;
            end else begin
                if (c_rq) begin
                    if (c_ack) begin c_rq <= 1'b0; i <= i + 5'd1; end
                end else if (act && !i[4] && ahead < 5'd8) c_rq <= 1'b1;
                if (c_rv && act) begin
                    we <= 1'b1; wa <= rb[8:0];
                    wd <= ch == 2'd0 ? c_rd[35:0] : ch == 2'd1 ? c_rd[71:36] : c_rd[107:72];
                    rb <= rb + 10'd1;
                    if (rb == 10'd1023) act <= 1'b0;
                end
            end
            // a chunk counts once its last sample is in (the write and the count on the same edge)
            if (we && wa[5:0] == 6'd63) wcnt <= wcnt + 5'd1;
            wcnt_g <= wcnt ^ (wcnt >> 1);
        end
    end
endmodule
`default_nettype wire
