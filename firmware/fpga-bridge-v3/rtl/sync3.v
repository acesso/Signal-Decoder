// Three-flop synchronizer for an asynchronous input (I2S, SPI lines).
`timescale 1ns/1ps
`default_nettype none
module sync3 #(
    parameter W = 1,
    parameter INIT = 1'b0
) (
    input  wire         clk,
    input  wire [W-1:0] d,
    output wire [W-1:0] q
);
    reg [W-1:0] s0 = {W{INIT}}, s1 = {W{INIT}}, s2 = {W{INIT}};
    always @(posedge clk) begin
        s0 <= d;
        s1 <= s0;
        s2 <= s1;
    end
    assign q = s2;
endmodule
`default_nettype wire
