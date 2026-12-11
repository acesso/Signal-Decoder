// System clock: 108 MHz from the core board's 27 MHz oscillator (H11).
// rPLL: 27 MHz x (FBDIV_SEL+1 = 4) / (IDIV_SEL+1 = 1) = 108 MHz; VCO =
// 108 MHz x ODIV_SEL (8) = 864 MHz.
// In simulation (`SIM`), the testbench drives the system clock directly.
`timescale 1ns/1ps
`default_nettype none
module pll108 (
    input  wire clkin,
    output wire clkout,
    output wire lock
);
`ifdef SIM
    assign clkout = clkin;
    assign lock = 1'b1;
`else
    rPLL #(
        .FCLKIN("27"),
        .DEVICE("GW2A-18C"),
        .IDIV_SEL(0),
        .FBDIV_SEL(3),
        .ODIV_SEL(8),
        .DYN_IDIV_SEL("false"), .DYN_FBDIV_SEL("false"), .DYN_ODIV_SEL("false"),
        .CLKFB_SEL("internal"),
        .CLKOUT_BYPASS("false"), .CLKOUTP_BYPASS("false"), .CLKOUTD_BYPASS("false"),
        .DYN_SDIV_SEL(2), .CLKOUTD_SRC("CLKOUT"), .CLKOUTD3_SRC("CLKOUT")
    ) u_pll (
        .CLKIN(clkin), .CLKFB(1'b0), .RESET(1'b0), .RESET_P(1'b0),
        .FBDSEL(6'd0), .IDSEL(6'd0), .ODSEL(6'd0),
        .PSDA(4'd0), .DUTYDA(4'd0), .FDLY(4'd0),
        .CLKOUT(clkout), .LOCK(lock),
        .CLKOUTP(), .CLKOUTD(), .CLKOUTD3()
    );
`endif
endmodule
`default_nettype wire
