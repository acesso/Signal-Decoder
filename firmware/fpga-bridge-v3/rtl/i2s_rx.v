// I2S receiver for the WM8782 (I2S master, 24-bit, BCLK = 64 fs).
//
// The three lines are sampled with the fast system clock (about 17 system
// clocks per bit clock at 96 kHz and 108 MHz), so no clock-capable pin is
// needed. A frame is left (LRCK low) then right (LRCK high); the MSB comes
// one bit clock after each LRCK edge (I2S), on rising BCLK edges.
`timescale 1ns/1ps
`default_nettype none
module i2s_rx #(
    parameter BITS = 24
) (
    input  wire            clk,
    input  wire            rst,
    input  wire            bclk_s,      // synchronized inputs (see sync3)
    input  wire            lrck_s,
    input  wire            data_s,
    output reg  [BITS-1:0] left,
    output reg  [BITS-1:0] right,
    output reg             valid,       // one clk pulse when a left/right pair is complete
    output wire            bclk_rise,
    output wire            lrck_edge
);
    reg bclk_q, lrck_bit;
    reg [5:0] bitn;                     // bits since the last LRCK edge
    reg [BITS-1:0] shift;
    reg [BITS-1:0] left_hold;

    assign bclk_rise = bclk_s & ~bclk_q;
    assign lrck_edge = bclk_rise & (lrck_s != lrck_bit);

    always @(posedge clk) begin
        bclk_q <= bclk_s;
        valid  <= 1'b0;
        if (rst) begin
            bclk_q <= 1'b0; lrck_bit <= 1'b0;
            bitn <= 6'd0; shift <= {BITS{1'b0}};
            left <= {BITS{1'b0}}; right <= {BITS{1'b0}}; left_hold <= {BITS{1'b0}};
        end else if (bclk_rise) begin
            lrck_bit <= lrck_s;
            if (lrck_s != lrck_bit) begin
                // New word starts next bit (I2S one-bit delay). Store the word
                // just finished: LRCK went high = the left word ended.
                if (lrck_s) left_hold <= shift;
                else begin
                    left  <= left_hold;
                    right <= shift;
                    valid <= 1'b1;
                end
                bitn <= 6'd0;
            end else begin
                if (bitn < BITS) shift <= {shift[BITS-2:0], data_s};
                if (bitn != 6'd63) bitn <= bitn + 6'd1;
            end
        end
    end
endmodule
`default_nettype wire
