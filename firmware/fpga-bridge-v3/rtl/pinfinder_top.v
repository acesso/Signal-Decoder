// Pin finder: confirms the Dock's header pin numbers before any cable is made.
//
// Every signal pin of J14 (PMOD0) and J12 (PMOD1) blinks its own header pin
// number: pin n gives n pulses, then a pause; the pattern repeats every
// 6.4 s. J14 pins give long pulses (200 ms), J12 pins short ones (50 ms).
// Probe a pin with an LED and a 1 kOhm resistor to GND (or a meter).
// J14 pin 6 (T9, the Dock's WS2812 data) is left low. LED2 (N16) ticks the
// 200 ms slots; LED3 (N14) is on while the design runs.
`timescale 1ns/1ps
`default_nettype none
module pinfinder_top #(
    parameter integer SLOT = 5_400_000          // 200 ms at 27 MHz
) (
    input  wire       clk27,
    output wire [7:0] j14,      // header pins 5..12; bit 1 is pin 6 (T9, the WS2812): held low
    output wire [7:0] j12,      // header pins 5..12
    output wire       led2_n,
    output wire       led3_n
);
    localparam integer LAST_I = SLOT - 1, QUARTER_I = SLOT / 4, EIGHTH_I = SLOT / 8;
    localparam [22:0] LAST = LAST_I[22:0], QUARTER = QUARTER_I[22:0], EIGHTH = EIGHTH_I[22:0];
    reg [22:0] tick = 23'd0;
    reg [4:0]  slot = 5'd0;       // 32 slots of 200 ms
    always @(posedge clk27) begin
        if (tick == LAST) begin tick <= 23'd0; slot <= slot + 5'd1; end
        else tick <= tick + 23'd1;
    end
    wire quarter = (tick < QUARTER);

    // pulse k (k = 0..n-1) is lit in slot 2k
    function lit;
        input [4:0] s;
        input [3:0] n;
        begin
            lit = ~s[0] && (s[4:1] < n);
        end
    endfunction

    genvar i;
    generate
        for (i = 0; i < 8; i = i + 1) begin : g
            // bit i is header pin i + 5
            assign j12[i] = lit(slot, i + 5) & quarter;
            if (i == 1) begin : skip
                assign j14[i] = 1'b0;
            end else begin : drive
                assign j14[i] = lit(slot, i + 5);
            end
        end
    endgenerate

    assign led2_n = ~(tick < EIGHTH);
    assign led3_n = 1'b0;
endmodule
`default_nettype wire
