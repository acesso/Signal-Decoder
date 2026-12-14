// A run's sum of products in one DSP (Gowin's MULTADDALU18X18, mode 1: ACC/0 + a0 b0 +/- a1 b1), put
// down by hand: inferred from the same Verilog, with the products a clock of their own and the sum
// fed back, the ft8 design's DSPs came out 0 or the last product alone on the chip (0.29), right in
// the simulations. The products are registered inside, then the sum: s two clocks after its inputs,
// fresh (the products alone) when first is set with them. Inputs of 0 hold the sum.
`timescale 1ns/1ps
`default_nettype none
module dm_macc #(
    parameter SUB = 0                           // a0 b0 - a1 b1
) (
    input  wire               clk,
    input  wire signed [17:0] a0, b0, a1, b1,
    input  wire               first,
    output wire signed [53:0] s
);
    reg first_q = 1'b0;
    always @(posedge clk) first_q <= first;
    /* verilator lint_off PINCONNECTEMPTY */
    MULTADDALU18X18 #(
        .A0REG(1'b0), .A1REG(1'b0), .B0REG(1'b0), .B1REG(1'b0), .CREG(1'b0),
        .PIPE0_REG(1'b1), .PIPE1_REG(1'b1), .OUT_REG(1'b1),
        .ASIGN0_REG(1'b0), .ASIGN1_REG(1'b0), .BSIGN0_REG(1'b0), .BSIGN1_REG(1'b0),
        .ACCLOAD_REG0(1'b0), .ACCLOAD_REG1(1'b0), .SOA_REG(1'b0),
        .B_ADD_SUB(SUB[0]), .C_ADD_SUB(1'b0), .MULTADDALU18X18_MODE(1), .MULT_RESET_MODE("SYNC")
    ) u (
        .DOUT(s), .CASO(), .SOA(), .SOB(),
        .A0(a0), .B0(b0), .A1(a1), .B1(b1), .C(54'd0), .SIA(18'd0), .SIB(18'd0), .CASI(55'd0),
        .ACCLOAD(!first_q), .ASEL(2'b00), .BSEL(2'b00), .ASIGN(2'b11), .BSIGN(2'b11),
        .CLK(clk), .CE(1'b1), .RESET(1'b0)
    );
    /* verilator lint_on PINCONNECTEMPTY */
endmodule
`default_nettype wire
