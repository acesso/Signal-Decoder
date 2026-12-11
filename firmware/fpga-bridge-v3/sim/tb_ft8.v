// ft8_chan with a fast sample clock (a frame every 40 clocks): a complex
// tone at audio 1000 Hz (the NCO puts audio 1600 Hz at 0) must peak at row
// byte 2 + (1000 / 3.125 - 64) = 258, the header must count hops.
`timescale 1ns/1ps
module tb_ft8;
    reg clk = 0;
    always #5 clk = ~clk;
    reg rst = 1;
    localparam real FS = 96000.0;
    localparam real NCO_HZ = 6600.0;
    localparam real TONE = 5000.0 + 1000.0;     // dial offset + audio
    real ph = 0.0;
    reg in_valid = 0;
    reg [23:0] in_i = 0, in_q = 0;
    integer fc = 0;
    reg [31:0] lfsr = 32'h1;
    always @(posedge clk) begin
        in_valid <= 1'b0;
        fc <= fc + 1;
        if (fc == 39) begin
            fc <= 0;
            lfsr <= {lfsr[30:0], lfsr[31] ^ lfsr[21] ^ lfsr[1] ^ lfsr[0]};
            in_i <= $rtoi(200000.0 * $cos(ph)) + $signed({{12{lfsr[11]}}, lfsr[11:0]}) * 4;
            in_q <= $rtoi(200000.0 * $sin(ph)) + $signed({{12{lfsr[23]}}, lfsr[23:12]}) * 4;
            ph = ph + 2.0 * 3.14159265358979 * TONE / FS;
            if (ph > 6.28318530717959) ph = ph - 6.28318530717959;
            in_valid <= 1'b1;
        end
    end
    reg align = 0, pop = 0, rewind = 0, pnext = 0;
    wire [7:0] pdata, lost, epoch, rows; wire [2:0] avail;
    ft8_chan dut (.clk(clk), .rst(rst), .in_valid(in_valid), .in_i(in_i), .in_q(in_q), .enable(1'b1),
        .nco_inc($rtoi(NCO_HZ / FS * 4294967296.0)), .ofs(8'd120), .align(align), .pop(pop), .rewind(rewind),
        .port_next(pnext), .port_data(pdata), .avail(avail), .lost(lost), .epoch(epoch), .rows_made(rows));
    integer errors = 0, k, pk, pkv, r;
    always @(dut.rows_made) $display("%0t rows_made %0d avail %0d lost %0d st %0d hop %0d fai %0d ring %h", $time, dut.rows_made, dut.avail, dut.lost, dut.st, dut.hop, dut.fai_s, dut.rwd);
    reg [7:0] row [0:901];
    initial begin
        repeat (10) @(posedge clk); rst = 0;
        @(posedge clk) align <= 1; @(posedge clk) align <= 0;
        for (r = 0; r < 7; r = r + 1) begin
            wait (avail != 0 && avail !== 3'bx);
            @(posedge clk);
            $display("obuf slot %0d: %0d %0d %0d %0d, wslot %0d", dut.rslot, dut.obuf[{dut.rslot, 10'd0}], dut.obuf[{dut.rslot, 10'd1}], dut.obuf[{dut.rslot, 10'd2}], dut.obuf[{dut.rslot, 10'd258}], dut.wslot);
            for (k = 0; k < 902; k = k + 1) begin
                repeat (3) @(posedge clk);
                row[k] = pdata;
                @(posedge clk) pnext <= 1; @(posedge clk) pnext <= 0;
            end
            @(posedge clk) pop <= 1; @(posedge clk) pop <= 0;
            repeat (4) @(posedge clk);
            pk = 0; pkv = 0;
            for (k = 2; k < 902; k = k + 1) if (row[k] >= pkv && row[k] !== 8'bx) begin pkv = row[k]; pk = k; end
            $display("row epoch %0d hop %0d: peak %0d at byte %0d; bytes 100 %0d, 600 %0d, 800 %0d; lost %0d",
                     row[0], row[1], pkv, pk, row[100], row[600], row[800], lost);
            if (r >= 5) begin
                if (pk < 257 || pk > 259) begin errors = errors + 1; $display("FAIL: peak not at 258"); end
                if (pkv < row[600] + 60) begin errors = errors + 1; $display("FAIL: peak only %0d over the floor", pkv - row[600]); end
                if (row[1] != r + 0) begin errors = errors + 1; $display("FAIL: hop %0d, want %0d", row[1], r); end
            end
        end
        if (errors == 0) $display("PASS tb_ft8"); else $display("FAILED tb_ft8: %0d errors", errors);
        $finish;
    end
    initial begin #400_000_000; $display("FAILED tb_ft8: timeout, avail %0d rows %0d lost %0d", avail, rows, lost); $finish; end
endmodule
