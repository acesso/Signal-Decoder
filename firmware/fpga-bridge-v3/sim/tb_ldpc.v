// ldpc_bp against the model (esp32-cat-bridge/main/ft8_deep.c, bp_fixed): each line of ldpc_vec.txt
// (model/build/ft8_wfdec --iq --bpq 6 --bpq-scale 3 --bpq-dump, on recorded windows) is one call:
// max_iter early, the 174 LLRs, then the model's result: ok, iterations, the 22 bytes of hard
// decisions. The engine must give the same, bit for bit.
`timescale 1ns/1ps
`default_nettype none
module tb_ldpc;
    reg clk = 1'b0, rst = 1'b1;
    always #4.63 clk = ~clk;                   // 108 MHz
    reg        llr_we = 1'b0, start = 1'b0, early = 1'b0;
    reg [7:0]  llr_addr = 8'd0;
    reg [5:0]  llr_data = 6'd0, max_iter = 6'd25;
    reg [4:0]  rd_byte = 5'd0;
    wire       busy, ok;
    wire [5:0] iters;
    wire [7:0] rd_data;
    ldpc_bp dut (.clk(clk), .rst(rst), .llr_we(llr_we), .llr_addr(llr_addr), .llr_data(llr_data),
        .start(start), .max_iter(max_iter), .early(early), .busy(busy), .ok(ok), .iters(iters),
        .rd_byte(rd_byte), .rd_data(rd_data));

    integer f, r, i, mi, ea, want_ok, want_it, calls = 0, bad = 0, oks = 0;
    integer x;
    reg [7:0] llr [0:173];
    reg [7:0] want_b [0:21];
    reg       diff;
    real      cycles = 0, t0;
    initial begin
        f = $fopen("ldpc_vec.txt", "r");
        if (f == 0) begin $display("FAIL tb_ldpc: no ldpc_vec.txt"); $finish; end
        repeat (4) @(posedge clk);
        rst <= 1'b0;
        while (!$feof(f)) begin
            r = $fscanf(f, "%h %d", mi, ea);
            if (r != 2) begin r = $fgetc(f); end
            else begin
                for (i = 0; i < 174; i = i + 1) begin r = $fscanf(f, "%h", x); llr[i] = x; end
                r = $fscanf(f, "%d %h", want_ok, want_it);
                for (i = 0; i < 22; i = i + 1) begin r = $fscanf(f, "%h", x); want_b[i] = x; end
                for (i = 0; i < 174; i = i + 1) begin
                    @(posedge clk); llr_we <= 1'b1; llr_addr <= i; llr_data <= llr[i][5:0];
                end
                @(posedge clk); llr_we <= 1'b0; max_iter <= mi; early <= ea; start <= 1'b1;
                @(posedge clk); start <= 1'b0;
                t0 = $realtime;
                @(posedge clk);
                while (busy) @(posedge clk);
                cycles = cycles + ($realtime - t0) / 9.26;
                diff = (ok != want_ok) || (iters != want_it);
                for (i = 0; i < 22; i = i + 1) begin
                    rd_byte <= i; #1;
                    if (rd_data !== want_b[i]) diff = 1'b1;
                end
                if (diff) begin
                    bad = bad + 1;
                    if (bad <= 5) $display("call %0d: engine ok %0d iters %0d, model ok %0d iters %0d", calls, ok, iters, want_ok, want_it);
                end
                oks = oks + want_ok;
                calls = calls + 1;
            end
        end
        $display("%0d calls (%0d decode), %0d differ; %0.0f clocks a call", calls, oks, bad, cycles / calls);
        if (calls > 0 && bad == 0) $display("PASS tb_ldpc"); else $display("FAIL tb_ldpc");
        $finish;
    end
endmodule
`default_nettype wire
