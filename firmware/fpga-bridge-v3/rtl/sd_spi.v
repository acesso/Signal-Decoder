// SPI-mode byte engine for the microSD card (mode 0, MSB first): one byte
// out on MOSI and one in from MISO per `go`. SCLK idles low; MOSI changes on
// the falling edge, the card samples on the rising edge and drives MISO
// after the falling edge, which is sampled just before the next rising edge.
//
// Half period: HP_SLOW system clocks while the card initializes (it wants
// 100–400 kHz), HP_FAST after. At 108 MHz, 135 → 400 kHz and 5 → 10.8 MHz.
// MISO is captured in one flop (SCLK is ours, so MISO is synchronous to the
// system clock): with HP_FAST = 5 it is sampled ~37 ns after the falling
// edge, past the card's 14 ns output delay plus the trace both ways.
`timescale 1ns/1ps
`default_nettype none
module sd_spi #(
    parameter integer HP_SLOW = 135,
    parameter integer HP_FAST = 5
) (
    input  wire       clk,
    input  wire       rst,
    input  wire       fast,
    input  wire       go,           // start a byte (ignored while busy)
    input  wire [7:0] tx,
    output reg  [7:0] rx,
    output reg        done,         // one clk pulse, rx valid
    output wire       busy,
    output reg        sclk,
    output reg        mosi,
    input  wire       miso
);
    reg        run;
    reg [7:0]  cnt;
    reg [2:0]  bitn;
    /* verilator lint_off UNUSEDSIGNAL */
    reg [7:0]  sh;                        // bit 7 is on MOSI already when it would shift out
    /* verilator lint_on UNUSEDSIGNAL */
    reg        miso_q;
    wire [7:0] hp = fast ? HP_FAST[7:0] : HP_SLOW[7:0];

    assign busy = run;

    always @(posedge clk) begin
        miso_q <= miso;
        done   <= 1'b0;
        if (rst) begin
            run <= 1'b0; sclk <= 1'b0; mosi <= 1'b1; cnt <= 8'd0; bitn <= 3'd0;
            sh <= 8'hFF; rx <= 8'hFF;
        end else if (!run) begin
            if (go) begin
                run  <= 1'b1;
                sh   <= tx;
                mosi <= tx[7];
                bitn <= 3'd0;
                cnt  <= 8'd0;
            end
        end else if (cnt == hp - 8'd1) begin
            cnt <= 8'd0;
            if (!sclk) begin
                sclk <= 1'b1;
                rx   <= {rx[6:0], miso_q};
            end else begin
                sclk <= 1'b0;
                if (bitn == 3'd7) begin
                    run  <= 1'b0;
                    done <= 1'b1;
                    mosi <= 1'b1;
                end else begin
                    bitn <= bitn + 3'd1;
                    sh   <= {sh[6:0], 1'b1};
                    mosi <= sh[6];
                end
            end
        end else begin
            cnt <= cnt + 8'd1;
        end
    end
endmodule
`default_nettype wire
