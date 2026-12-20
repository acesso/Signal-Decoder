// The Dock's six LEDs (LED0-LED5: C13, A13, N16, N14, L14, L16, in a row; active low) as a wave, its
// mode from the S3 (CONTROL bits 3:2, design 0.30; all six from 0.31):
//   0  off
//   1  transmitting: a bright wave rolling along the row, twice a second
//   2  the quick decode: a dot sweeping to and fro, five times a second
//   3  the deep pass with the FPGA's engines: the same dot, slow (0.8 a second)
// LED0/LED1 sit on the DONE/READY pins: they show the configuration until the design runs, then
// are user IO (use_done_as_gpio, use_ready_as_gpio in build/bridge_common.tcl).
// Brightness by PWM at clk / 256 (422 kHz at 108 MHz); SPEED scales the rates (the testbench).
// Three register stages (the phase byte, each LED's brightness, the PWM compare) keep it in 108 MHz.
`timescale 1ns/1ps
`default_nettype none
module led_wave #(parameter integer SPEED = 1, parameter integer N = 6) (
    input  wire       clk,          // 108 MHz
    input  wire [1:0] mode,
    output reg  [N-1:0] led_n
);
    // the phase: a turn is 2^32; inc = rate * 2^32 / 108 MHz
    wire [31:0] inc = mode == 2'd1 ? 32'd80  * SPEED :   // 2 Hz
                      mode == 2'd2 ? 32'd199 * SPEED :   // 5 Hz
                      mode == 2'd3 ? 32'd32  * SPEED :   // 0.8 Hz
                                     32'd0;
    reg [31:0] ph = 32'd0;
    reg [7:0]  pwm = 8'd0;
    always @(posedge clk) begin
        ph  <= mode == 2'd0 ? 32'd0 : ph + inc;
        pwm <= pwm + 8'd1;
    end

    // a triangle of the phase byte: 0..254..0
    function [7:0] tri8;
        input [7:0] x;
        tri8 = x[7] ? {~x[6:0], 1'b0} : {x[6:0], 1'b0};
    endfunction

    // the dot's place along the row (0..254, LED i's middle at i * SP) and LED i's distance from it
    reg [7:0] hi = 8'd0, pos = 8'd0;        // stage 1: the phase byte and the dot's place
    reg [1:0] mode_r = 2'd0;
    always @(posedge clk) begin hi <= ph[31:24]; pos <= tri8(ph[31:24]); mode_r <= mode; end
    localparam integer SPI = 254 / (N - 1), KI = 255 / SPI;   // 6 LEDs: 50 apart, brightness falling 5 a step
    localparam [7:0] SP = SPI[7:0], K = KI[7:0];
    function [7:0] dot;
        input [7:0] p;
        input [7:0] mid;
        reg   [7:0] d;
        begin
            d   = p > mid ? p - mid : mid - p;
            dot = d >= SP ? 8'd0 : 8'd255 - d * K;   // 255 at the middle, 0 a LED away
        end
    endfunction

    genvar g;
    generate
        for (g = 0; g < N; g = g + 1) begin : g_led
            localparam integer OFFI = g * 256 / N, MIDI = g * SPI;
            localparam [7:0] OFF = OFFI[7:0];        // the rolling wave: a turn spread over the row
            localparam [7:0] MID = MIDI[7:0];        // the dot's middle for this LED
            reg [7:0] b = 8'd0;                    // stage 2: the brightness
            always @(posedge clk) begin
                b <= mode_r == 2'd1 ? tri8(hi - OFF) : mode_r != 2'd0 ? dot(pos, MID) : 8'd0;
                led_n[g] <= !(b != 8'd0 && pwm < b);   // stage 3
            end
        end
    endgenerate
endmodule
`default_nettype wire
