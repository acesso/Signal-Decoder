// osd_eng against the model (esp32-cat-bridge/main/ft8_deep.c, osd_decode_q): each line of osd_vec.txt
// (model/build/ft8_wfdec --iq --bpq 6 --bpq-scale 3 --osdq 6 --osdq-scale 3 --osdq-dump, on recorded
// windows) is one call: depth, pairs, a reference or not; the 174 bytes ({hard, reliability}) and
// the reference's; then the model's result: a full basis, the distance, the winner's 22 bytes.
`timescale 1ns/1ps
`default_nettype none
module tb_osd;
    reg clk = 1'b0, rst = 1'b1;
    always #4.63 clk = ~clk;
    reg        in_we = 1'b0, in_sel = 1'b0, start = 1'b0, use_ref = 1'b0;
    reg [7:0]  in_addr = 8'd0, in_data = 8'd0;
    reg [1:0]  depth = 2'd2;
    reg [6:0]  pairs = 7'd40;
    reg [4:0]  rd_byte = 5'd0;
    wire       busy, full;
    wire [15:0] best;
    wire [7:0] rd_data;
    osd_eng dut (.clk(clk), .rst(rst), .in_we(in_we), .in_sel(in_sel), .in_addr(in_addr), .in_data(in_data),
        .start(start), .depth(depth), .pairs(pairs), .use_ref(use_ref), .busy(busy), .full(full), .best(best),
        .rd_byte(rd_byte), .rd_data(rd_data));

    integer f, r, i, dp, pr, hr, want_full, want_best, calls = 0, bad = 0, maxc = 0;
    integer x;
    reg [7:0] v [0:173];
    reg [7:0] rv [0:173];
    reg [7:0] want_b [0:21];
    reg       diff;
    real      cycles = 0, t0, dc;
    initial begin
        f = $fopen("osd_vec.txt", "r");
        if (f == 0) begin $display("FAIL tb_osd: no osd_vec.txt"); $finish; end
        repeat (4) @(posedge clk);
        rst <= 1'b0;
        while (!$feof(f)) begin
            r = $fscanf(f, "%d %d %d", dp, pr, hr);
            if (r != 3) begin r = $fgetc(f); end
            else begin
                for (i = 0; i < 174; i = i + 1) begin r = $fscanf(f, "%h", x); v[i] = x; end
                if (hr) for (i = 0; i < 174; i = i + 1) begin r = $fscanf(f, "%h", x); rv[i] = x; end
                r = $fscanf(f, "%d %d", want_full, want_best);
                for (i = 0; i < 22; i = i + 1) begin r = $fscanf(f, "%h", x); want_b[i] = x; end
                for (i = 0; i < 174; i = i + 1) begin @(posedge clk); in_we <= 1'b1; in_sel <= 1'b0; in_addr <= i; in_data <= v[i]; end
                if (hr) for (i = 0; i < 174; i = i + 1) begin @(posedge clk); in_we <= 1'b1; in_sel <= 1'b1; in_addr <= i; in_data <= rv[i]; end
                @(posedge clk); in_we <= 1'b0; depth <= dp; pairs <= pr; use_ref <= hr; start <= 1'b1;
                @(posedge clk); start <= 1'b0;
                t0 = $realtime;
                @(posedge clk);
                while (busy) @(posedge clk);
                dc = ($realtime - t0) / 9.26;
                cycles = cycles + dc;
                if (dc > maxc) maxc = dc;
                diff = full != want_full;
                if (want_full) begin
                    if (best != want_best) diff = 1'b1;
                    for (i = 0; i < 22; i = i + 1) begin rd_byte <= i; #1; if (rd_data !== want_b[i]) diff = 1'b1; end
                end
                if (diff) begin
                    bad = bad + 1;
                    if (bad <= 5) $display("call %0d: engine full %0d best %0d, model full %0d best %0d", calls, full, best, want_full, want_best);
                end
                calls = calls + 1;
            end
        end
        $display("%0d calls, %0d differ; %0.0f clocks a call (at most %0d)", calls, bad, cycles / calls, maxc);
        if (calls > 0 && bad == 0) $display("PASS tb_osd"); else $display("FAIL tb_osd");
        $finish;
    end
endmodule
`default_nettype wire
