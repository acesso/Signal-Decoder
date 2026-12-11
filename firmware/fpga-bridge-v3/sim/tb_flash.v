// flash_spi against flash_model: the ID, a block erase, a page programmed
// from the buffer, read back into it, and the buffer's pointers.
`timescale 1ns/1ps
module tb_flash;
    reg clk = 0; always #4.63 clk = ~clk;      // 108 MHz
    reg rst = 1;
    reg erase = 0, prog = 0, read = 0, id_cmd = 0, rewind = 0, we = 0, next = 0;
    reg [23:0] addr = 0; reg [7:0] wd = 0;
    wire [7:0] rdata, sr; wire busy, err, done; wire [23:0] id;
    wire cs_n, sclk, mosi, miso;
    flash_spi #(.CLK_HZ(108_000_000)) dut (.clk(clk), .rst(rst), .erase(erase), .prog(prog), .read(read), .id_cmd(id_cmd),
        .rewind(rewind), .addr(addr), .we(we), .wd(wd), .next(next), .rdata(rdata), .busy(busy), .err(err), .done(done),
        .sr(sr), .id(id), .f_cs_n(cs_n), .f_clk(sclk), .f_mosi(mosi), .f_miso(miso));
    flash_model fm (.cs_n(cs_n), .sclk(sclk), .mosi(mosi), .miso(miso));

    integer errors = 0, i;
    // 0 erase, 1 prog, 2 read, 3 id, 4 rewind: one clock high
    task pulse(input integer which); begin
        @(posedge clk); #1;
        case (which) 0: erase = 1; 1: prog = 1; 2: read = 1; 3: id_cmd = 1; default: rewind = 1; endcase
        @(posedge clk); #1; erase = 0; prog = 0; read = 0; id_cmd = 0; rewind = 0;
    end endtask
    task wait_done; begin @(posedge clk); @(posedge clk); while (busy) @(posedge clk); end endtask
    task check(input ok, input [8*48-1:0] what); begin
        if (!ok) begin errors = errors + 1; $display("FAIL %0s", what); end else $display("ok   %0s", what);
    end endtask
    reg [7:0] got;
    initial begin
        repeat (5) @(posedge clk); rst = 0;
        pulse(3); wait_done;
        $display("   id %h", id); check(id == 24'h0B4016 && !err, "JEDEC ID 0B 40 16");
        // fill the buffer: byte k = k * 7 + 3
        pulse(4);
        for (i = 0; i < 256; i = i + 1) begin @(posedge clk); #1; we = 1; wd = i * 7 + 3; end
        @(posedge clk); #1; we = 0;
        addr = 24'h010100;
        pulse(0); wait_done;
        check(!err && done && fm.mem[17'h10100] == 8'hFF, "block erased");
        fm.mem[17'h10000] = 8'h00; fm.mem[17'h1FFFF] = 8'h00;   // will the erase reach the ends?
        pulse(0); wait_done;
        check(fm.mem[17'h10000] == 8'hFF && fm.mem[17'h1FFFF] == 8'hFF && fm.mem[17'h0FFFF] == 8'hFF, "the whole 64 KB block");
        pulse(1); wait_done;
        $display("   flash: %h %h %h %h ... %h", fm.mem[17'h10100], fm.mem[17'h10101], fm.mem[17'h10102], fm.mem[17'h10103], fm.mem[17'h101FF]);
        check(!err && fm.mem[17'h10100] == 8'd3 && fm.mem[17'h10101] == 8'd10 && fm.mem[17'h101FF] == 8'(255 * 7 + 3), "page programmed");
        // read it back into the buffer (cleared first by the S3 writing zeros)
        pulse(4);
        for (i = 0; i < 256; i = i + 1) begin @(posedge clk); #1; we = 1; wd = 0; end
        @(posedge clk); #1; we = 0;
        pulse(2); wait_done;
        pulse(4);
        repeat (4) @(posedge clk);
        begin : rb
            integer bad; bad = 0;
            for (i = 0; i < 256; i = i + 1) begin
                if (rdata !== 8'(i * 7 + 3)) begin bad = bad + 1; if (bad < 4) $display("   byte %0d = %h", i, rdata); end
                @(posedge clk); #1; next = 1; @(posedge clk); #1; next = 0; repeat (3) @(posedge clk);
            end
            check(bad == 0, "page read back through the buffer");
        end
        if (errors == 0) $display("PASS tb_flash"); else $display("FAILED tb_flash: %0d errors", errors);
        $finish;
    end
    initial begin #50_000_000; $display("FAILED tb_flash: timeout"); $finish; end
endmodule
