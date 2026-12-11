// The FT8 channel's samples (ft8_chan's FIR output, 3.2 kHz complex, 18 bits
// each part) queued for the S3: a reference stream of exactly what the
// spectrogram sees, and the samples for decoders that want them.
//
// The S3 reads them through the SPI read port (PORT_SEL 2): 6 bytes a
// sample, I then Q, each a 24-bit little-endian signed value. `level` is the
// number of samples waiting; a sample with no room is dropped and counted in
// `lost` (wraps).
`timescale 1ns/1ps
`default_nettype none
module ch_fifo #(
    parameter integer AW = 11              // 2048 samples: 640 ms
) (
    input  wire        clk,
    input  wire        rst,
    input  wire        enable,
    input  wire        flush,              // one clock: empty it
    input  wire        in_valid,
    input  wire [35:0] in_data,            // {I, Q}, 18 bits each
    input  wire        port_next,          // one clock: the current byte was read
    output reg  [7:0]  port_data,
    output reg  [AW:0] level,
    output reg  [7:0]  lost
);
    reg [35:0] mem [0:(1<<AW)-1];
    reg [AW-1:0] wp, rp;
    reg [35:0] head;
    reg [2:0]  bi;                         // the byte of the head sample
    wire do_write = in_valid && enable && level != (1 << AW);
    wire do_pop = port_next && bi == 3'd5 && level != 0;
    always @(posedge clk) begin
        if (do_write) mem[wp] <= in_data;
        head <= mem[rp];
    end
    wire [23:0] hi = {{6{head[35]}}, head[35:18]};
    wire [23:0] hq = {{6{head[17]}}, head[17:0]};
    always @(posedge clk) begin
        case (bi)
            3'd0: port_data <= hi[7:0];
            3'd1: port_data <= hi[15:8];
            3'd2: port_data <= hi[23:16];
            3'd3: port_data <= hq[7:0];
            3'd4: port_data <= hq[15:8];
            default: port_data <= hq[23:16];
        endcase
        if (rst || flush) begin
            wp <= 0; rp <= 0; level <= 0; bi <= 3'd0;
            if (rst) lost <= 8'd0;
        end else begin
            if (in_valid && enable && level == (1 << AW)) lost <= lost + 8'd1;
            if (do_write) wp <= wp + 1'b1;
            if (port_next) bi <= (bi == 3'd5) ? 3'd0 : bi + 3'd1;
            if (do_pop) rp <= rp + 1'b1;
            level <= level + (do_write ? 1'b1 : 1'b0) - (do_pop ? 1'b1 : 1'b0);
        end
    end
endmodule
`default_nettype wire
