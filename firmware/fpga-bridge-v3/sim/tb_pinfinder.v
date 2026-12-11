// Testbench for pinfinder_top: over one 32-slot cycle, header pin n of J14
// and J12 must give exactly n pulses (J14 long, J12 short); J14 pin 6
// (the WS2812 line) stays low.
`timescale 1ns/1ps
`default_nettype none
module tb_pinfinder;
    reg clk = 1'b0;
    always #18.5 clk = ~clk;                 // 27 MHz
    localparam integer SLOT = 40;            // short slots for simulation
    wire [7:0] j14, j12;
    wire led2_n, led3_n;
    pinfinder_top #(.SLOT(SLOT)) dut (.clk27(clk), .j14(j14), .j12(j12), .led2_n(led2_n), .led3_n(led3_n));

    integer i, pulses14 [0:7], pulses12 [0:7], hi14 [0:7], hi12 [0:7];
    reg [7:0] p14, p12;
    integer t, errors = 0;
    initial begin
        for (i = 0; i < 8; i = i + 1) begin pulses14[i] = 0; pulses12[i] = 0; hi14[i] = 0; hi12[i] = 0; end
        p14 = 0; p12 = 0;
        // one full cycle: 32 slots
        // exactly one cycle: sample the state of each of the 32 x SLOT clocks
        for (t = 0; t < 32 * SLOT; t = t + 1) begin
            #1;
            for (i = 0; i < 8; i = i + 1) begin
                if (j14[i] && !p14[i]) pulses14[i] = pulses14[i] + 1;
                if (j12[i] && !p12[i]) pulses12[i] = pulses12[i] + 1;
                if (j14[i]) hi14[i] = hi14[i] + 1;
                if (j12[i]) hi12[i] = hi12[i] + 1;
            end
            p14 = j14; p12 = j12;
            @(posedge clk);
        end
        for (i = 0; i < 8; i = i + 1) begin
            if (i == 1) begin
                if (pulses14[i] != 0) begin errors = errors + 1; $display("FAIL J14 pin 6 (WS2812) toggled"); end
            end else begin
                if (pulses14[i] != i + 5) begin errors = errors + 1; $display("FAIL J14 pin %0d: %0d pulses", i + 5, pulses14[i]); end
                if (hi14[i] != (i + 5) * SLOT) begin errors = errors + 1; $display("FAIL J14 pin %0d: long pulses %0d clocks", i + 5, hi14[i]); end
            end
            if (pulses12[i] != i + 5) begin errors = errors + 1; $display("FAIL J12 pin %0d: %0d pulses", i + 5, pulses12[i]); end
            if (hi12[i] != (i + 5) * (SLOT / 4)) begin errors = errors + 1; $display("FAIL J12 pin %0d: short pulses %0d clocks", i + 5, hi12[i]); end
        end
        if (errors == 0) $display("PASS tb_pinfinder"); else $display("FAILED tb_pinfinder: %0d errors", errors);
        $finish;
    end
endmodule
`default_nettype wire
