// The DDR3 controller's user side for the benches, in beats (128 bits at a word address of 8): a read
// latency of LAT clocks, beats returned in order with gaps, a command port that is sometimes not
// ready (and holds fewer than QMAX beats of reads queued, as the controller's), and write data
// sometimes not taken. The address map is ch_store's / iq_ring's ({bank, row, column} of the word).
// mem starts at zero.
`timescale 1ns/1ps
module ddr_beats #(
    parameter integer AW = 19,                 // log2 of the beats modelled
    parameter integer LAT = 20,
    parameter integer QMAX = 96
) (
    input  wire         clk,
    input  wire [2:0]   cmd,
    input  wire         cmd_en,
    input  wire [27:0]  addr,
    input  wire [127:0] wr_data,
    input  wire         wr_data_en,
    input  wire [5:0]   burst_number,
    output reg          cmd_ready = 1'b1,
    output reg          wr_data_rdy = 1'b1,
    output reg  [127:0] rd_data,
    output reg          rd_data_valid = 1'b0
);
    reg  [127:0] mem [0:(1 << AW) - 1];
    reg  [127:0] wq [0:63];
    integer      wq_n = 0;
    reg  [23:0]  rq_b [0:4095];
    integer      rq_t [0:4095];
    integer      rq_w = 0, rq_r = 0, now = 0, i;
    wire [26:0]  word = {addr[23:10], addr[26:24], addr[9:0]};
    wire [23:0]  beat = word[26:3];
    initial for (i = 0; i < (1 << AW); i = i + 1) mem[i] = 128'd0;
    always @(posedge clk) begin
        now <= now + 1;
        cmd_ready <= ($random & 7) != 0 && rq_w - rq_r < QMAX;
        wr_data_rdy <= ($random & 7) != 0;
        if (wr_data_en) begin wq[wq_n] = wr_data; wq_n = wq_n + 1; end
        if (cmd_en && cmd == 3'd0) begin
            if (wq_n != burst_number + 1) begin $display("FAIL: a write of %0d beats with %0d data", burst_number + 1, wq_n); $finish; end
            for (i = 0; i <= burst_number; i = i + 1) mem[beat + i] = wq[i];
            wq_n = 0;
        end
        if (cmd_en && cmd == 3'd1) begin
            for (i = 0; i <= burst_number; i = i + 1) begin
                rq_b[(rq_w + i) % 4096] = beat + i; rq_t[(rq_w + i) % 4096] = now + LAT + i;
            end
            rq_w = rq_w + burst_number + 1;
        end
        rd_data_valid <= 1'b0;
        if (rq_r != rq_w && rq_t[rq_r % 4096] <= now && ($random & 15) != 0) begin
            rd_data_valid <= 1'b1; rd_data <= mem[rq_b[rq_r % 4096]]; rq_r = rq_r + 1;
        end
    end
endmodule
