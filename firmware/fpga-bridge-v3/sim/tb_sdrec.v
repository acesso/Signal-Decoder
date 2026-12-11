// sd_rec against the card model: INIT, a 20-sector session with a long
// card stall in the middle (a small FIFO, so frames are dropped), then the
// sectors on the "card" checked frame by frame: every frame present once,
// in order, and the gap exactly where the frames went missing.
`timescale 1ns/1ps
module tb_sdrec;
    reg clk = 0;
    always #5 clk = ~clk;                 // 100 MHz
    reg rst = 1;

    localparam integer FRAME_CLKS = 1042; // ~96 kHz at 100 MHz
    localparam integer NSEC = 20;
    localparam integer BASE = 1000;

    reg        in_valid = 0;
    reg [23:0] gen = 24'd100;             // frame n: I = n, Q = n * 7 + 3
    integer    fc = 0;
    always @(posedge clk) begin
        in_valid <= 1'b0;
        fc <= fc + 1;
        if (fc == FRAME_CLKS - 1) begin fc <= 0; in_valid <= 1'b1; gen <= gen + 24'd1; end
    end
    wire [23:0] in_l = gen, in_r = gen * 24'd7 + 24'd3;

    reg cmd_init = 0, cmd_start = 0, cmd_stop = 0;
    wire [3:0] state; wire [7:0] err; wire sdhc;
    wire [31:0] sectors, dropped; wire [23:0] fifo_max;
    wire sd_clk, sd_cs_n, sd_mosi, sd_miso;

    sd_rec #(.FIFO_AW(8), .HP_SLOW(8), .HP_FAST(5), .ACMD41_TRIES(100), .BUSY_BYTES(100000)) dut (
        .clk(clk), .rst(rst), .in_valid(in_valid), .in_l(in_l), .in_r(in_r), .frame_rate(24'd96000),
        .cmd_init(cmd_init), .cmd_start(cmd_start), .cmd_stop(cmd_stop),
        .start_lba(BASE), .max_sectors(NSEC), .session(32'hABCD1234), .utc_us(64'h0123_4567_89AB_CDEF),
        .state(state), .err(err), .sdhc(sdhc), .sectors(sectors), .dropped(dropped), .fifo_max(fifo_max),
        .sd_clk(sd_clk), .sd_cs_n(sd_cs_n), .sd_mosi(sd_mosi), .sd_miso(sd_miso)
    );
    sd_card_model #(.ACMD41_BUSY(3), .DISK_BASE(BASE), .DISK_BLOCKS(64)) card (
        .sclk(sd_clk), .cs_n(sd_cs_n), .mosi(sd_mosi), .miso(sd_miso)
    );

    integer errors = 0;
    task check(input cond, input [8*64-1:0] what);
        if (!cond) begin errors = errors + 1; $display("FAIL: %0s", what); end
    endtask
    function [31:0] le32(input integer at);
        le32 = {card.disk[at + 3], card.disk[at + 2], card.disk[at + 1], card.disk[at]};
    endfunction
    function [23:0] le24(input integer at);
        le24 = {card.disk[at + 2], card.disk[at + 1], card.disk[at]};
    endfunction

    integer b, k, first, nfr, expect_first, gaps, i0, at;
    initial begin
        card.busy_bytes[6] = 4000;        // data sector 6: ~300 frames of stall against a 256-frame FIFO
        repeat (20) @(posedge clk);
        rst = 0;
        repeat (20) @(posedge clk);
        @(posedge clk) cmd_init = 1; @(posedge clk) cmd_init = 0;
        wait (state == 4'd2 || state == 4'd15);
        check(state == 4'd2, "card ready after INIT");
        check(sdhc, "SDHC seen in the OCR");
        $display("init done at %0t ns, err %0d", $time, err);

        @(posedge clk) cmd_start = 1; @(posedge clk) cmd_start = 0;
        wait (state == 4'd3);
        wait (state == 4'd2 || state == 4'd15);
        check(state == 4'd2, "ready again after the session");
        check(err == 8'd0, "no error");
        check(sectors == NSEC, "NSEC data sectors");
        check(card.stops == 1, "one stop token");
        $display("session: %0d sectors, %0d dropped, FIFO high-water %0d, %0d blocks on the card",
                 sectors, dropped, fifo_max, card.blocks_written);
        check(dropped > 0, "the stall dropped frames");

        // the session header
        check(card.disk[0] == "I" && card.disk[1] == "Q" && card.disk[2] == "S" && card.disk[3] == "S", "IQSS");
        check(le32(4) == 32'hABCD1234, "session id");
        check(le32(8) == 32'h89AB_CDEF && le32(12) == 32'h0123_4567, "utc_us");
        check(le32(16) == 32'd96000, "fs");
        check(card.disk[20] == 8'd82 && card.disk[21] == 8'd3 && card.disk[22] == 8'd2 && card.disk[23] == 8'd1, "format bytes");
        check(le32(24) == BASE, "start lba");

        // the data
        expect_first = 0; gaps = 0; i0 = -1;
        for (b = 1; b <= NSEC; b = b + 1) begin
            at = b * 512;
            check(card.disk[at] == "I" && card.disk[at + 1] == "Q" && card.disk[at + 2] == "R" && card.disk[at + 3] == "S", "IQRS");
            check(le32(at + 4) == 32'hABCD1234, "sector session id");
            first = le32(at + 8);
            nfr = card.disk[at + 508] | (card.disk[at + 509] << 8);
            if (i0 < 0) i0 = le24(at + 16);
            if (first != expect_first) begin
                gaps = gaps + (first - expect_first);
                $display("sector %0d: gap of %0d frames before it", b, first - expect_first);
            end
            check(nfr >= 1 && nfr <= 82, "frame count");
            for (k = 0; k < 82; k = k + 1) begin
                if (k < nfr) begin
                    if (le24(at + 16 + 6 * k) != ((i0 + first + k) & 24'hFFFFFF) ||
                        le24(at + 19 + 6 * k) != (((i0 + first + k) * 7 + 3) & 24'hFFFFFF)) begin
                        errors = errors + 1;
                        if (errors < 10) $display("FAIL: sector %0d frame %0d: %h %h, want index %0d", b, k,
                                                  le24(at + 16 + 6 * k), le24(at + 19 + 6 * k), first + k);
                    end
                end else check(le24(at + 16 + 6 * k) == 0 && le24(at + 19 + 6 * k) == 0, "zeros after a cut");
            end
            if (nfr != 82) $display("sector %0d: %0d frames (a gap follows)", b, nfr);
            expect_first = first + nfr;
        end
        check(gaps == dropped, "the gaps add up to the dropped count");

        if (errors == 0) $display("PASS tb_sdrec");
        else $display("FAILED tb_sdrec: %0d errors", errors);
        $finish;
    end

    initial begin #300_000_000; $display("FAILED tb_sdrec: timeout, state %0d err %0d", state, err); $finish; end
endmodule
