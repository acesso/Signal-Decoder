// ch_fifo: samples in, bytes out in order (I then Q, 24-bit LE), the level,
// overflow counted in lost.
`timescale 1ns/1ps
module tb_chfifo;
    reg clk = 0, rst = 1, en = 1, flush = 0, iv = 0, pn = 0;
    reg [35:0] d;
    wire [7:0] pd, lost;
    wire [3:0] level;
    ch_fifo #(.AW(3)) dut (.clk(clk), .rst(rst), .enable(en), .flush(flush), .in_valid(iv), .in_data(d),
                           .port_next(pn), .port_data(pd), .level(level), .lost(lost));
    always #5 clk = ~clk;
    integer k, b, errs = 0;
    reg [47:0] got;
    function [35:0] smp(input integer n);
        reg [17:0] a, c;
        begin a = -n * 1000 - 7; c = n * 3 + 1; smp = {a, c}; end
    endfunction
    task put(input integer n); begin d <= smp(n); iv <= 1; @(posedge clk); iv <= 0; @(posedge clk); end endtask
    task readbyte(output [7:0] v); begin
        // as spi_regs: the byte is taken 5 clocks after the previous pnext
        v = pd; pn <= 1; @(posedge clk); pn <= 0; repeat (5) @(posedge clk);
    end endtask
    reg [7:0] v;
    reg [35:0] e;
    initial begin
        repeat (3) @(posedge clk); rst <= 0; @(posedge clk);
        for (k = 0; k < 10; k = k + 1) put(k);      // 8 fit, 2 lost
        repeat (3) @(posedge clk);
        if (level != 8 || lost != 2) begin $display("level %0d lost %0d", level, lost); errs = errs + 1; end
        for (k = 0; k < 8; k = k + 1) begin
            for (b = 0; b < 6; b = b + 1) begin readbyte(v); got[8*b +: 8] = v; end
            e = smp(k);
            if (got[23:0] != {{6{e[35]}}, e[35:18]} || got[47:24] != {{6{e[17]}}, e[17:0]}) begin
                $display("sample %0d: got %h", k, got); errs = errs + 1;
            end
        end
        if (level != 0) begin $display("level after %0d", level); errs = errs + 1; end
        put(20); repeat (3) @(posedge clk);
        for (b = 0; b < 6; b = b + 1) begin readbyte(v); got[8*b +: 8] = v; end
        e = smp(20);
        if (got[23:0] != {{6{e[35]}}, e[35:18]}) begin $display("after refill: %h", got); errs = errs + 1; end
        if (errs == 0) $display("PASS tb_chfifo"); else $display("FAIL tb_chfifo (%0d)", errs);
        $finish;
    end
endmodule
