// wf_core and tft_view (waterfall only: no text rows) together: a complex
// tone 10 bins above the NCO frequency (plus a little noise) must make the
// row's peak at pixel 130 with no image at pixel 110; the panel model decodes
// the SPI bytes and checks the init, each row's line address, its 240 pixels
// against the colour map, and the scroll start that follows (the new line
// becomes the top).
`timescale 1ns/1ps
module tb_wf;
    reg clk = 0;
    always #5 clk = ~clk;
    reg rst = 1;

    // ── the I/Q: one frame every 64 clocks ──
    localparam real CENTER = 290806613.0 / 4294967296.0;   // nco_inc / 2^32, in fs units
    localparam real TONE = CENTER + 10.0 / 1024.0;         // zoom 2: a bin is fs / 1024
    real ph = 0.0;
    reg in_valid = 0;
    reg [23:0] in_i = 0, in_q = 0;
    integer fc = 0;
    reg [31:0] lfsr = 32'h1;
    always @(posedge clk) begin
        in_valid <= 1'b0;
        fc <= fc + 1;
        if (fc == 63) begin
            fc <= 0;
            lfsr <= {lfsr[30:0], lfsr[31] ^ lfsr[21] ^ lfsr[1] ^ lfsr[0]};
            in_i <= $rtoi(1048576.0 * $cos(ph)) + $signed({{19{lfsr[4]}}, lfsr[4:0]});
            in_q <= $rtoi(1048576.0 * $sin(ph)) + $signed({{19{lfsr[9]}}, lfsr[9:5]});
            ph = ph + 2.0 * 3.14159265358979 * TONE;
            if (ph > 6.28318530717959) ph = ph - 6.28318530717959;
            in_valid <= 1'b1;
        end
    end

    wire row_ready; wire [15:0] floor_est; wire [7:0] rows, row_addr, row_idx;
    wf_core wf (
        .clk(clk), .rst(rst), .in_valid(in_valid), .in_i(in_i), .in_q(in_q),
        .nco_inc(32'd290806613), .zoom(3'd2), .avg_log(3'd0), .manual_floor(1'b0), .floor_l(16'd0),
        .gain_q4(8'd32), .row_ready(row_ready), .floor_est(floor_est), .rows(rows),
        .row_addr(row_addr), .row_idx(row_idx)
    );
    wire sclk, mosi, dc, cs_n, rst_n, bl; wire [7:0] line;
    tft_view #(.CLK_HZ(1_000_000), .HP(1)) lcd (
        .clk(clk), .rst(rst), .enable(1'b1), .flip(1'b0), .slow(3'd0), .wf_off(1'b0), .reinit(1'b0),
        .top_rows(6'd0), .bot_rows(6'd0),
        .row_ready(row_ready), .row_addr(row_addr), .row_idx(row_idx),
        .twe(1'b0), .twa(12'd0), .twd(16'd0), .land(1'b0),
        .lcd_sclk(sclk), .lcd_mosi(mosi), .lcd_dc(dc), .lcd_cs_n(cs_n), .lcd_rst_n(rst_n), .lcd_bl(bl), .lines(line)
    );

    // the colour map, read out of its ROM once
    reg [15:0] pal [0:255];
    reg [7:0] pa = 0; wire [15:0] pq; integer pi;
    wf_pal_rom u_pal (.clk(clk), .a(pa), .q(pq));
    initial for (pi = 0; pi < 256; pi = pi + 1) begin
        pa = pi; @(posedge clk); @(posedge clk); #1 pal[pi] = pq;
    end

    integer errors = 0;
    task check(input cond, input [8*64-1:0] what);
        if (!cond) begin errors = errors + 1; $display("FAIL: %0s", what); end
    endtask

    // ── the row the core made: peak and image ──
    integer k, pk, pkv, pv, made = 0;
    always @(posedge clk) if (row_ready) begin
        #1;
        pk = 0; pkv = -1;
        for (k = 0; k < 256; k = k + 1) begin pv = wf.rowbuf[k]; if (pv > pkv) begin pkv = pv; pk = k; end end
        made = made + 1;
        $display("row %0d: peak %0d at bin %0d, bin 118 %0d, bin 30 %0d, floor %0d",
                 made, pkv, pk, wf.rowbuf[118], wf.rowbuf[30], floor_est);
        if (made >= 2) begin
            check(pk == 138, "the tone at bin 138");
            check(pkv >= 200, "the tone bright");
            check(wf.rowbuf[118] < 60, "no image at bin 118");
            check(wf.rowbuf[30] < 80, "noise dark");
        end
    end

    // ── the panel ──
    reg [7:0] sh; integer nb = 0;
    reg [7:0] cmd = 0; integer np = 0;
    reg [7:0] prm [0:7];
    integer pix_bytes = 0, fills = 0, drawn = 0, ras_line = -1;
    reg [15:0] pw;
    reg madctl_seen = 0, vscrdef_ok = 0;
    always @(posedge sclk) if (!cs_n) begin
        sh = {sh[6:0], mosi};
        nb = nb + 1;
        if (nb == 8) begin
            nb = 0;
            if (!dc) begin
                // the previous command's parameters are complete
                if (cmd == 8'h2C && pix_bytes == 153600) fills = fills + 1;
                if (cmd == 8'h2C && pix_bytes == 480) drawn = drawn + 1;
                cmd = sh; np = 0; pix_bytes = 0;
            end else if (cmd == 8'h2C) begin
                if (pix_bytes[0] == 0) pw[15:8] = sh;
                else begin
                    pw[7:0] = sh;
                    if (ras_line >= 0 && pix_bytes < 480 && pw !== pal[wf.rowbuf[pix_bytes / 2 + 8]]) begin
                        errors = errors + 1;
                        if (errors < 8) $display("FAIL: pixel %0d = %h, want %h", pix_bytes / 2, pw, pal[wf.rowbuf[pix_bytes / 2 + 8]]);
                    end
                end
                pix_bytes = pix_bytes + 1;
            end else begin
                if (np < 8) prm[np] = sh;
                np = np + 1;
                if (cmd == 8'h36 && np == 1) begin madctl_seen = 1; check(sh == 8'h00, "MADCTL 0"); end
                if (cmd == 8'h33 && np == 6) vscrdef_ok = (prm[0] == 0 && prm[1] == 0 && prm[2] == 1 && prm[3] == 8'h40 && prm[4] == 0 && prm[5] == 0);
                if (cmd == 8'h2B && np == 4) ras_line = ({prm[0], prm[1]} == {prm[2], prm[3]}) ? {prm[0], prm[1]} : -1;
                if (cmd == 8'h37 && np == 2 && ras_line >= 0)
                    check({prm[0], prm[1]} == ras_line, "scroll start at the new line");
            end
        end
    end
    always @(posedge cs_n) nb = 0;

    initial begin
        repeat (10) @(posedge clk);
        rst = 0;
        wait (drawn == 3);
        #1000;
        check(madctl_seen, "MADCTL sent");
        check(vscrdef_ok, "scroll area 0/320/0");
        check(fills == 1, "one full-screen clear");
        check(bl == 1'b1, "backlight on");
        check(made >= 3, "rows made");
        $display("%0d rows made, %0d drawn, %0d lines counted", made, drawn, line);
        if (errors == 0) $display("PASS tb_wf"); else $display("FAILED tb_wf: %0d errors", errors);
        $finish;
    end
    initial begin #200_000_000; $display("FAILED tb_wf: timeout (drawn %0d, made %0d)", drawn, made); $finish; end
endmodule
