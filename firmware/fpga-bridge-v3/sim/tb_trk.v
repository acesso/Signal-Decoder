// trk_chan: a complex tone at +1500 Hz (96 kHz frames) through three slots; their samples to
// out/tb_trk.txt (slot, I, Q) for sim/tb_trk_check.py
`timescale 1ns/1ps
`default_nettype none
module tb_trk;
    reg clk = 1'b0, rst = 1'b1, in_valid = 1'b0;
    always #4.63 clk = ~clk;                     // 108 MHz
    reg  [23:0] in_i, in_q;
    wire tog;
    wire [127:0] data;
    wire [21:0] addr;
    reg ack = 1'b0;
    wire [127:0] head;
    // slot 0: +1000 Hz, / 8; slot 1: +1500 Hz, / 8; slot 2: -19500 Hz, / 32, 36 dB (the tone on a CIC
    // null: what is left is the rounding's DC); slot 3: -1000 Hz, / 32
    function [31:0] inc(input real hz); inc = $rtoi((hz < 0 ? hz + 96000.0 : hz) / 96000.0 * 4294967296.0); endfunction
    trk_chan dut (.clk(clk), .rst(rst), .in_valid(in_valid), .in_i(in_i), .in_q(in_q),
        .en(4'b1111), .dec({2'd2, 2'd2, 2'd0, 2'd0}), .gain({2'd0, 2'd3, 2'd0, 2'd0}),
        .nco({inc(-1000.0), inc(-19500.0), inc(1500.0), inc(1000.0)}),
        .beat_tog(tog), .beat_data(data), .beat_addr(addr), .beat_ack(ack), .head(head));
    integer f, n, s, j, beats = 0;
    real ph;
    initial begin
        f = $fopen("tb_trk.txt", "w");
        #100 rst = 1'b0;
        ph = 0;
        for (n = 0; n < 96000 / 4; n = n + 1) begin      // 0.25 s
            in_i = $rtoi(0.5 * 8388607.0 * $cos(ph));
            in_q = $rtoi(0.5 * 8388607.0 * $sin(ph));
            ph = ph + 2.0 * 3.14159265358979 * 1500.0 / 96000.0;
            @(posedge clk) in_valid <= 1'b1;
            @(posedge clk) in_valid <= 1'b0;
            repeat (198) @(posedge clk);                  // 200 clocks a frame (the board: 1125); four slots take ~140
        end
        $display("heads %0d %0d %0d %0d, %0d beats", head[31:0], head[63:32], head[95:64], head[127:96], beats);
        $fclose(f);
        $display("PASS tb_trk (samples written; check with sim/tb_trk_check.py)");
        $finish;
    end
    // the DDR3's side: each beat taken, its slot from its address, acknowledged 40 clocks later (the
    // slots then wait for each other's beats)
    initial forever begin
        @(posedge clk);
        if (tog != ack) begin
            s = (addr - 22'h2C0000) >> 16;
            for (j = 0; j < 4; j = j + 1) $fwrite(f, "%0d %0d %0d\n", s, $signed(data[32*j +: 16]), $signed(data[32*j + 16 +: 16]));
            beats = beats + 1;
            repeat (40) @(posedge clk);
            ack <= tog;
        end
    end
endmodule
`default_nettype wire
