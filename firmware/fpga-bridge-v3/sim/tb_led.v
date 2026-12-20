// led_wave: off lights nothing; each wave lights every LED of the row at some time, the decode dot
// one LED at a time at its middle, and the rates are in the order slow < transmit < fast.
`timescale 1ns / 1ps
`default_nettype none
module tb_led;
    reg clk = 0;
    always #4.63 clk = ~clk;   // 108 MHz
    reg  [1:0] mode = 2'd0;
    wire [5:0] led_n;
    led_wave #(.SPEED(1000)) dut (.clk(clk), .mode(mode), .led_n(led_n));

    integer fails = 0, n, i;
    integer on [0:5];
    integer passes;            // how often LED 0 turns on (PWM aside: counted per 256-clock frame)
    reg     lit0, was0;
    task run(input [1:0] m, input integer clocks);
        integer k, f;
        begin
            mode = m;
            for (i = 0; i < 6; i = i + 1) on[i] = 0;
            passes = 0; was0 = 0;
            for (k = 0; k < clocks / 256; k = k + 1) begin
                lit0 = 0;
                for (f = 0; f < 256; f = f + 1) begin
                    @(posedge clk);
                    for (i = 0; i < 6; i = i + 1) if (!led_n[i]) on[i] = on[i] + 1;
                    if (!led_n[0]) lit0 = 1;
                end
                if (lit0 && !was0) passes = passes + 1;
                was0 = lit0;
            end
        end
    endtask

    integer p1, p2, p3;
    initial begin
        run(2'd0, 256 * 100);
        for (i = 0; i < 6; i = i + 1) if (on[i] != 0) begin fails = fails + 1; $display("FAIL off: LED %0d lit %0d", i, on[i]); end
        run(2'd1, 256 * 400); p1 = passes;
        for (i = 0; i < 6; i = i + 1) if (on[i] == 0) begin fails = fails + 1; $display("FAIL tx: LED %0d never lit", i); end
        $display("tx:   lit %0d %0d %0d %0d %0d %0d, LED 0 passes %0d", on[0], on[1], on[2], on[3], on[4], on[5], p1);
        run(2'd2, 256 * 400); p2 = passes;
        for (i = 0; i < 6; i = i + 1) if (on[i] == 0) begin fails = fails + 1; $display("FAIL fast: LED %0d never lit", i); end
        $display("fast: lit %0d %0d %0d %0d %0d %0d, LED 0 passes %0d", on[0], on[1], on[2], on[3], on[4], on[5], p2);
        run(2'd3, 256 * 400); p3 = passes;
        for (i = 0; i < 6; i = i + 1) if (on[i] == 0) begin fails = fails + 1; $display("FAIL slow: LED %0d never lit", i); end
        $display("slow: lit %0d %0d %0d %0d %0d %0d, LED 0 passes %0d", on[0], on[1], on[2], on[3], on[4], on[5], p3);
        if (!(p3 < p1 && p1 < p2)) begin fails = fails + 1; $display("FAIL rates: slow %0d tx %0d fast %0d", p3, p1, p2); end
        run(2'd0, 256);                        // the pipeline drains (three stages)
        run(2'd0, 256 * 10);
        for (i = 0; i < 6; i = i + 1) if (on[i] != 0) begin fails = fails + 1; $display("FAIL off again: LED %0d", i); end
        if (fails == 0) $display("PASS tb_led"); else $display("FAIL tb_led (%0d)", fails);
        $finish;
    end
endmodule
`default_nettype wire
