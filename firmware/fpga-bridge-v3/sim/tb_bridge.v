// Testbench for bridge_top: a WM8782 model drives J14, the S3 side decodes
// what the FPGA passes on, and an S3 SPI master reads and writes the
// registers. Run: make sim (iverilog, -DSIM: the PLL is bypassed).
`timescale 1ns/1ps
`default_nettype none
module tb_bridge;
    // 108 MHz system clock (driven on clk27 in SIM)
    reg clk = 1'b0;
    always #4.6296 clk = ~clk;

    // ---- WM8782 model: I2S master, 96 kHz, BCLK = 64 fs, 24-bit ----
    localparam real BCLK_HALF = 81.380;   // ns (6.144 MHz)
    reg bclk = 1'b0, lrck = 1'b0, data = 1'b0;
    reg [5:0] bc = 6'd63;                 // bit count within the frame
    reg [23:0] l_word, r_word;
    integer frame_no = 0;
    integer lj;
    reg [23:0] sent_l, sent_r;            // the last complete pair sent
    integer sent_pairs = 0;
    function [23:0] lval; input integer n; lval = 24'h123456 + n * 24'h010101; endfunction
    function [23:0] rval; input integer n; rval = 24'hABCDEF ^ (n * 24'h000777); endfunction
    initial begin
        l_word = lval(0); r_word = rval(0);
        forever begin
            #BCLK_HALF bclk = 1'b1;
            #BCLK_HALF bclk = 1'b0;
            // falling edge: next bit
            bc = bc + 6'd1;
            if (bc == 6'd0) begin
                // a new frame starts: the previous pair is complete
                if (frame_no > 0) begin sent_l = l_word; sent_r = r_word; sent_pairs = sent_pairs + 1; end
                frame_no = frame_no + 1;
                l_word = lval(frame_no); r_word = rval(frame_no);
            end
            lrck = (bc >= 6'd32);
            // I2S: word bit j (MSB first) on slot bit j + 1
            if (bc[4:0] >= 5'd1 && bc[4:0] <= 5'd24)
                data = (bc < 6'd32) ? l_word[24 - bc[4:0]] : r_word[24 - bc[4:0]];
            else
                data = 1'b0;
        end
    end

    // ---- DUT ----
    wire s3_bclk, s3_lrck, s3_data, ws2812, miso, led0_n, led1_n, led2_n, led3_n, led4_n, led5_n;
    reg sclk = 1'b0, mosi = 1'b0, cs_n = 1'b1;
    reg [3:0] key_n = 4'hF;
    wire f_cs_n, f_clk, f_mosi, f_miso;
    bridge_top #(.CLK_HZ(108_000), .STATION_LCD(1), .LDPC(1), .OSD(1)) dut (      // a 1 ms "second" for frame_rate; the display in
        .clk27(clk), .wm_bclk(bclk), .wm_lrck(lrck), .wm_data(data),
        .s3_bclk(s3_bclk), .s3_lrck(s3_lrck), .s3_data(s3_data), .ws2812(ws2812),
        .spi_sclk(sclk), .spi_mosi(mosi), .spi_cs_n(cs_n), .spi_miso(miso),
        .led0_n(led0_n), .led1_n(led1_n), .led2_n(led2_n), .led3_n(led3_n), .led4_n(led4_n), .led5_n(led5_n), .key_n(key_n),
        .flash_cs_n(f_cs_n), .flash_clk(f_clk), .flash_mosi(f_mosi), .flash_miso(f_miso)
    );
    flash_model u_fm (.cs_n(f_cs_n), .sclk(f_clk), .mosi(f_mosi), .miso(f_miso));

    // ---- the S3 side: decode the passed-through I2S like the S3 would ----
    // Each completed pair must be one the model sent, in order, with no gaps.
    reg [5:0] rbit = 6'd0; reg rl = 1'b0; reg [23:0] rsh = 0, got_l = 0, got_r = 0;
    integer got_pairs = 0, pass_errors = 0, first_idx = -1, idx = 0;
    always @(posedge s3_bclk) begin
        if (s3_lrck != rl) begin
            if (s3_lrck) got_l = rsh;
            else begin
                got_r = rsh;
                got_pairs = got_pairs + 1;
                if (got_pairs == 2) begin
                    // find which frame this is, then expect every next one in turn
                    first_idx = -1;
                    for (idx = 1; idx < 400 && first_idx < 0; idx = idx + 1)
                        if (lval(idx) === got_l && rval(idx) === got_r) first_idx = idx - 1;
                    if (first_idx < 0) begin pass_errors = pass_errors + 1; $display("PASS-THROUGH: pair %h/%h never sent", got_l, got_r); end
                end else if (got_pairs > 2 && first_idx >= 0) begin
                    if (got_l !== lval(first_idx + got_pairs - 1) || got_r !== rval(first_idx + got_pairs - 1)) begin
                        pass_errors = pass_errors + 1;
                        if (pass_errors < 5) $display("PASS-THROUGH MISMATCH pair %0d: got %h/%h want %h/%h", got_pairs, got_l, got_r,
                                                      lval(first_idx + got_pairs - 1), rval(first_idx + got_pairs - 1));
                    end
                end
            end
            rbit = 6'd0;
        end else begin
            if (rbit < 24) rsh = {rsh[22:0], s3_data};
            rbit = rbit + 6'd1;
        end
        rl = s3_lrck;
    end

    // ---- S3 SPI master: mode 0, 10 MHz ----
    localparam real SCLK_HALF = 50.0;
    task xfer(input [7:0] tx, output [7:0] rx);
        integer i;
        begin
            for (i = 7; i >= 0; i = i - 1) begin
                mosi = tx[i];
                #SCLK_HALF sclk = 1'b1; rx[i] = miso;
                #SCLK_HALF sclk = 1'b0;
            end
        end
    endtask
    task rd(input [7:0] a, input integer n, output [63:0] v);
        reg [7:0] b; integer k;
        begin
            v = 0;
            cs_n = 1'b0; #200;
            xfer(a & 8'h7F, b);
            for (k = 0; k < n; k = k + 1) begin xfer(8'h00, b); v = {v[55:0], b}; end
            #100 cs_n = 1'b1; #300;
        end
    endtask
    task wr(input [7:0] a, input [7:0] d);
        reg [7:0] b;
        begin
            cs_n = 1'b0; #200;
            xfer(a | 8'h80, b); xfer(d, b);
            #100 cs_n = 1'b1; #300;
        end
    endtask

    task wr4(input [7:0] a, input [31:0] d);   // four data bytes in one transaction
        reg [7:0] b;
        begin
            cs_n = 1'b0; #200;
            xfer(a | 8'h80, b); xfer(d[31:24], b); xfer(d[23:16], b); xfer(d[15:8], b); xfer(d[7:0], b);
            #100 cs_n = 1'b1; #300;
        end
    endtask

    integer errors = 0;
    task check(input [8*64-1:0] what, input [63:0] got, input [63:0] want);
        if (got !== want) begin errors = errors + 1; $display("FAIL %0s: got %h want %h", what, got, want); end
        else $display("ok   %0s = %h", what, got);
    endtask

    reg [63:0] v;
    reg [23:0] snap_l, snap_r; integer snap_pairs;
    initial begin
        $dumpfile("tb_bridge.vcd"); $dumpvars(0, tb_bridge);
        #2_500_000;   // 2.5 ms: about 240 frames, two "seconds"
        rd(8'h00, 4, v);  check("ID and version", v[31:0], 32'h4233_001F);
        wr(8'h20, 8'h5A);
        rd(8'h20, 1, v);  check("scratch write/read", v[7:0], 8'h5A);
        rd(8'h08, 1, v);  check("status (bclk, frames, lock)", v[7:0], 8'h0B);
        rd(8'h09, 3, v);
        if (v[23:0] < 95 || v[23:0] > 97) begin errors = errors + 1; $display("FAIL frame rate %0d (want 96 per 1 ms)", v[23:0]); end
        else $display("ok   frame rate = %0d per sim second (1 ms)", v[23:0]);
        // the last sample pair, read as a whole (snapshot at CS fall)
        snap_l = sent_l; snap_r = sent_r; snap_pairs = sent_pairs;
        rd(8'h0C, 6, v);
        if (v[47:24] !== lval(snap_pairs) && v[47:24] !== lval(snap_pairs - 1)) begin errors = errors + 1; $display("FAIL last left %h (sent %h)", v[47:24], snap_l); end
        else $display("ok   last left/right = %h / %h", v[47:24], v[23:0]);
        if (v[23:0] !== rval(snap_pairs) && v[23:0] !== rval(snap_pairs - 1)) begin errors = errors + 1; $display("FAIL last right %h", v[23:0]); end
        rd(8'h04, 4, v);
        if (v[31:0] < 200) begin errors = errors + 1; $display("FAIL frames %0d", v[31:0]); end
        else $display("ok   frames = %0d", v[31:0]);
        check("pass-through pairs decoded by the S3 side > 200", got_pairs > 200, 1);
        check("pass-through mismatches", pass_errors, 0);
        rd(8'h21, 1, v);  check("control resets to 0", v[7:0], 8'h00);
        wr(8'h21, 8'hA5);
        rd(8'h21, 1, v);  check("control write/read", v[7:0], 8'hA5);
        check("WS2812 line held low", ws2812, 0);
        rd(8'h4F, 1, v);  check("CAPS: monitor, slots, FT8, display, ring, LDPC, OSD, canceller (the bench's)", v[7:0], 8'hFF);
        // the LDPC engine through the TRK window: 174 zero LLRs (no ones: not a message, one iteration)
        wr(8'h1F, 8'h80);
        for (lj = 0; lj < 174; lj = lj + 1) wr(8'h27, 8'h00);
        rd(8'h1F, 1, v);  check("LDPC: TRK_ADDR 0x80 kept", v[7:0], 8'h80);
        wr(8'h1F, 8'h81); wr(8'h27, 8'h59);              // 25 iterations, early stop
        repeat (2000) @(posedge clk);
        rd(8'h27, 1, v);  check("LDPC: done, no codeword, 1 iteration", v[7:0], 8'h01);
        // a candidate that decodes (recorded, ldpc_vec.txt's first): its decisions as the model's
        wr(8'h1F, 8'h80);
        wr(8'h27, 8'h01); wr(8'h27, 8'hff); wr(8'h27, 8'hfc); wr(8'h27, 8'hf8); wr(8'h27, 8'hfa); wr(8'h27, 8'h02); wr(8'h27, 8'hfb); wr(8'h27, 8'h05); wr(8'h27, 8'h05); wr(8'h27, 8'hfa); wr(8'h27, 8'hf9); wr(8'h27, 8'hfa); wr(8'h27, 8'hf8); wr(8'h27, 8'hf4); wr(8'h27, 8'hf9); wr(8'h27, 8'hfc); wr(8'h27, 8'h04); wr(8'h27, 8'h04); wr(8'h27, 8'h04); wr(8'h27, 8'hfc); wr(8'h27, 8'h09); wr(8'h27, 8'he8); wr(8'h27, 8'h18); wr(8'h27, 8'h1b); wr(8'h27, 8'h09); wr(8'h27, 8'hf7); wr(8'h27, 8'h09); wr(8'h27, 8'h0d); wr(8'h27, 8'hf2);
        wr(8'h27, 8'hf3); wr(8'h27, 8'hfb); wr(8'h27, 8'hf9); wr(8'h27, 8'hf6); wr(8'h27, 8'h0d); wr(8'h27, 8'hf3); wr(8'h27, 8'hf9); wr(8'h27, 8'h03); wr(8'h27, 8'h03); wr(8'h27, 8'h03); wr(8'h27, 8'hf4); wr(8'h27, 8'hf1); wr(8'h27, 8'h0c); wr(8'h27, 8'h18); wr(8'h27, 8'he8); wr(8'h27, 8'h18); wr(8'h27, 8'h1b); wr(8'h27, 8'he6); wr(8'h27, 8'h1c); wr(8'h27, 8'h11); wr(8'h27, 8'hef); wr(8'h27, 8'hef); wr(8'h27, 8'hea); wr(8'h27, 8'h17); wr(8'h27, 8'he9); wr(8'h27, 8'h1a); wr(8'h27, 8'he5); wr(8'h27, 8'he8); wr(8'h27, 8'hfb);
        wr(8'h27, 8'hf9); wr(8'h27, 8'hfd); wr(8'h27, 8'h0d); wr(8'h27, 8'hf6); wr(8'h27, 8'hf3); wr(8'h27, 8'hff); wr(8'h27, 8'h00); wr(8'h27, 8'h00); wr(8'h27, 8'hfb); wr(8'h27, 8'hfc); wr(8'h27, 8'h01); wr(8'h27, 8'hfd); wr(8'h27, 8'hfd); wr(8'h27, 8'h03); wr(8'h27, 8'h04); wr(8'h27, 8'h02); wr(8'h27, 8'h00); wr(8'h27, 8'hf1); wr(8'h27, 8'h11); wr(8'h27, 8'h0d); wr(8'h27, 8'he2); wr(8'h27, 8'h1f); wr(8'h27, 8'he5); wr(8'h27, 8'he7); wr(8'h27, 8'he6); wr(8'h27, 8'h1b); wr(8'h27, 8'h1f); wr(8'h27, 8'he3); wr(8'h27, 8'he3);
        wr(8'h27, 8'hf8); wr(8'h27, 8'hf9); wr(8'h27, 8'hf9); wr(8'h27, 8'h02); wr(8'h27, 8'h02); wr(8'h27, 8'hfe); wr(8'h27, 8'h01); wr(8'h27, 8'hff); wr(8'h27, 8'hff); wr(8'h27, 8'h0e); wr(8'h27, 8'h0f); wr(8'h27, 8'h10); wr(8'h27, 8'heb); wr(8'h27, 8'he7); wr(8'h27, 8'heb); wr(8'h27, 8'hfa); wr(8'h27, 8'h06); wr(8'h27, 8'hfa); wr(8'h27, 8'hfd); wr(8'h27, 8'hfc); wr(8'h27, 8'h04); wr(8'h27, 8'hfa); wr(8'h27, 8'hfa); wr(8'h27, 8'h0a); wr(8'h27, 8'hfd); wr(8'h27, 8'hfd); wr(8'h27, 8'hfd); wr(8'h27, 8'hfc); wr(8'h27, 8'hfd);
        wr(8'h27, 8'h04); wr(8'h27, 8'hfc); wr(8'h27, 8'hfc); wr(8'h27, 8'hfa); wr(8'h27, 8'hf8); wr(8'h27, 8'hf6); wr(8'h27, 8'h08); wr(8'h27, 8'hf3); wr(8'h27, 8'h0c); wr(8'h27, 8'hf4); wr(8'h27, 8'h01); wr(8'h27, 8'hff); wr(8'h27, 8'h01); wr(8'h27, 8'h17); wr(8'h27, 8'hec); wr(8'h27, 8'hea); wr(8'h27, 8'hf8); wr(8'h27, 8'h06); wr(8'h27, 8'h08); wr(8'h27, 8'h0d); wr(8'h27, 8'hf3); wr(8'h27, 8'h0d); wr(8'h27, 8'h11); wr(8'h27, 8'h11); wr(8'h27, 8'hef); wr(8'h27, 8'hfd); wr(8'h27, 8'h02); wr(8'h27, 8'h05); wr(8'h27, 8'h01);
        wr(8'h27, 8'h01); wr(8'h27, 8'h01); wr(8'h27, 8'h10); wr(8'h27, 8'h0b); wr(8'h27, 8'h0f); wr(8'h27, 8'hf3); wr(8'h27, 8'hf2); wr(8'h27, 8'h0d); wr(8'h27, 8'h1b); wr(8'h27, 8'h0e); wr(8'h27, 8'h17); wr(8'h27, 8'hee); wr(8'h27, 8'hea); wr(8'h27, 8'hef); wr(8'h27, 8'h09); wr(8'h27, 8'h16); wr(8'h27, 8'hed); wr(8'h27, 8'h0e); wr(8'h27, 8'h0d); wr(8'h27, 8'hef); wr(8'h27, 8'he3); wr(8'h27, 8'he6); wr(8'h27, 8'h1b); wr(8'h27, 8'hea); wr(8'h27, 8'h16); wr(8'h27, 8'h16); wr(8'h27, 8'hf7); wr(8'h27, 8'h11); wr(8'h27, 8'h10);
        wr(8'h1F, 8'h81); wr(8'h27, 8'h59);
        repeat (90000) @(posedge clk);
        rd(8'h27, 1, v);  check("LDPC: a recorded candidate decodes", v[7:0], 8'h43);
        wr(8'h1F, 8'h82);
        rd(8'h27, 4, v);  check("LDPC: its first decisions", v[31:0], 32'h8101d50d);
        // the OSD engine through the window: a recorded call (osd_vec.txt's first)
        wr(8'h1F, 8'h84);
        wr(8'h27, 8'h71); wr(8'h27, 8'h29); wr(8'h27, 8'h32); wr(8'h27, 8'h7f); wr(8'h27, 8'h6f); wr(8'h27, 8'h35); wr(8'h27, 8'h18); wr(8'h27, 8'h20); wr(8'h27, 8'h5d); wr(8'h27, 8'h22); wr(8'h27, 8'h23); wr(8'h27, 8'h24); wr(8'h27, 8'h1d); wr(8'h27, 8'h19); wr(8'h27, 8'h1d); wr(8'h27, 8'h7a); wr(8'h27, 8'h7f); wr(8'h27, 8'h35); wr(8'h27, 8'h65); wr(8'h27, 8'h5c); wr(8'h27, 8'h27); wr(8'h27, 8'h28); wr(8'h27, 8'h37); wr(8'h27, 8'h2f); wr(8'h27, 8'h6b); wr(8'h27, 8'h3b); wr(8'h27, 8'h6e); wr(8'h27, 8'h2a); wr(8'h27, 8'h32);
        wr(8'h27, 8'h72); wr(8'h27, 8'h2f); wr(8'h27, 8'h25); wr(8'h27, 8'h68); wr(8'h27, 8'h45); wr(8'h27, 8'h01); wr(8'h27, 8'h44); wr(8'h27, 8'h5d); wr(8'h27, 8'h14); wr(8'h27, 8'h17); wr(8'h27, 8'h25); wr(8'h27, 8'h18); wr(8'h27, 8'h22); wr(8'h27, 8'h63); wr(8'h27, 8'h59); wr(8'h27, 8'h5a); wr(8'h27, 8'h06); wr(8'h27, 8'h46); wr(8'h27, 8'h41); wr(8'h27, 8'h42); wr(8'h27, 8'h03); wr(8'h27, 8'h00); wr(8'h27, 8'h5d); wr(8'h27, 8'h58); wr(8'h27, 8'h1d); wr(8'h27, 8'h1d); wr(8'h27, 8'h62); wr(8'h27, 8'h17); wr(8'h27, 8'h43);
        wr(8'h27, 8'h45); wr(8'h27, 8'h03); wr(8'h27, 8'h46); wr(8'h27, 8'h03); wr(8'h27, 8'h4d); wr(8'h27, 8'h47); wr(8'h27, 8'h4a); wr(8'h27, 8'h10); wr(8'h27, 8'h0c); wr(8'h27, 8'h57); wr(8'h27, 8'h54); wr(8'h27, 8'h05); wr(8'h27, 8'h46); wr(8'h27, 8'h02); wr(8'h27, 8'h15); wr(8'h27, 8'h06); wr(8'h27, 8'h0c); wr(8'h27, 8'h1f); wr(8'h27, 8'h69); wr(8'h27, 8'h1e); wr(8'h27, 8'h19); wr(8'h27, 8'h52); wr(8'h27, 8'h0a); wr(8'h27, 8'h01); wr(8'h27, 8'h08); wr(8'h27, 8'h4f); wr(8'h27, 8'h03); wr(8'h27, 8'h53); wr(8'h27, 8'h06);
        wr(8'h27, 8'h14); wr(8'h27, 8'h16); wr(8'h27, 8'h18); wr(8'h27, 8'h48); wr(8'h27, 8'h42); wr(8'h27, 8'h11); wr(8'h27, 8'h07); wr(8'h27, 8'h04); wr(8'h27, 8'h45); wr(8'h27, 8'h4f); wr(8'h27, 8'h4c); wr(8'h27, 8'h41); wr(8'h27, 8'h56); wr(8'h27, 8'h43); wr(8'h27, 8'h06); wr(8'h27, 8'h47); wr(8'h27, 8'h05); wr(8'h27, 8'h45); wr(8'h27, 8'h0f); wr(8'h27, 8'h46); wr(8'h27, 8'h08); wr(8'h27, 8'h4d); wr(8'h27, 8'h43); wr(8'h27, 8'h01); wr(8'h27, 8'h57); wr(8'h27, 8'h17); wr(8'h27, 8'h16); wr(8'h27, 8'h00); wr(8'h27, 8'h4c);
        wr(8'h27, 8'h02); wr(8'h27, 8'h4a); wr(8'h27, 8'h4c); wr(8'h27, 8'h70); wr(8'h27, 8'h4a); wr(8'h27, 8'h00); wr(8'h27, 8'h45); wr(8'h27, 8'h07); wr(8'h27, 8'h48); wr(8'h27, 8'h42); wr(8'h27, 8'h08); wr(8'h27, 8'h11); wr(8'h27, 8'h16); wr(8'h27, 8'h59); wr(8'h27, 8'h75); wr(8'h27, 8'h5b); wr(8'h27, 8'h7f); wr(8'h27, 8'h3f); wr(8'h27, 8'h3f); wr(8'h27, 8'h5b); wr(8'h27, 8'h16); wr(8'h27, 8'h24); wr(8'h27, 8'h23); wr(8'h27, 8'h22); wr(8'h27, 8'h63); wr(8'h27, 8'h5a); wr(8'h27, 8'h4d); wr(8'h27, 8'h58); wr(8'h27, 8'h73);
        wr(8'h27, 8'h01); wr(8'h27, 8'h6a); wr(8'h27, 8'h7f); wr(8'h27, 8'h3f); wr(8'h27, 8'h3f); wr(8'h27, 8'h58); wr(8'h27, 8'h6c); wr(8'h27, 8'h17); wr(8'h27, 8'h4d); wr(8'h27, 8'h19); wr(8'h27, 8'h1e); wr(8'h27, 8'h56); wr(8'h27, 8'h17); wr(8'h27, 8'h0d); wr(8'h27, 8'h4a); wr(8'h27, 8'h08); wr(8'h27, 8'h08); wr(8'h27, 8'h7f); wr(8'h27, 8'h3f); wr(8'h27, 8'h7f); wr(8'h27, 8'h6b); wr(8'h27, 8'h24); wr(8'h27, 8'h2c); wr(8'h27, 8'h23); wr(8'h27, 8'h0f); wr(8'h27, 8'h1e); wr(8'h27, 8'h50); wr(8'h27, 8'h59); wr(8'h27, 8'h49);
        wr(8'h1F, 8'h85);
        wr(8'h27, 8'h55); wr(8'h27, 8'h14); wr(8'h27, 8'h19); wr(8'h27, 8'h5b); wr(8'h27, 8'h58); wr(8'h27, 8'h1c); wr(8'h27, 8'h0c); wr(8'h27, 8'h10); wr(8'h27, 8'h4c); wr(8'h27, 8'h10); wr(8'h27, 8'h12); wr(8'h27, 8'h11); wr(8'h27, 8'h0e); wr(8'h27, 8'h0b); wr(8'h27, 8'h0e); wr(8'h27, 8'h5e); wr(8'h27, 8'h63); wr(8'h27, 8'h1d); wr(8'h27, 8'h52); wr(8'h27, 8'h4e); wr(8'h27, 8'h0e); wr(8'h27, 8'h16); wr(8'h27, 8'h18); wr(8'h27, 8'h16); wr(8'h27, 8'h56); wr(8'h27, 8'h1a); wr(8'h27, 8'h56); wr(8'h27, 8'h16); wr(8'h27, 8'h16);
        wr(8'h27, 8'h59); wr(8'h27, 8'h14); wr(8'h27, 8'h14); wr(8'h27, 8'h54); wr(8'h27, 8'h42); wr(8'h27, 8'h02); wr(8'h27, 8'h02); wr(8'h27, 8'h4d); wr(8'h27, 8'h09); wr(8'h27, 8'h0d); wr(8'h27, 8'h11); wr(8'h27, 8'h09); wr(8'h27, 8'h11); wr(8'h27, 8'h4c); wr(8'h27, 8'h4c); wr(8'h27, 8'h4c); wr(8'h27, 8'h40); wr(8'h27, 8'h00); wr(8'h27, 8'h00); wr(8'h27, 8'h02); wr(8'h27, 8'h02); wr(8'h27, 8'h01); wr(8'h27, 8'h4a); wr(8'h27, 8'h4d); wr(8'h27, 8'h0a); wr(8'h27, 8'h0f); wr(8'h27, 8'h50); wr(8'h27, 8'h0a); wr(8'h27, 8'h42);
        wr(8'h27, 8'h42); wr(8'h27, 8'h02); wr(8'h27, 8'h43); wr(8'h27, 8'h43); wr(8'h27, 8'h43); wr(8'h27, 8'h45); wr(8'h27, 8'h45); wr(8'h27, 8'h05); wr(8'h27, 8'h06); wr(8'h27, 8'h49); wr(8'h27, 8'h46); wr(8'h27, 8'h03); wr(8'h27, 8'h43); wr(8'h27, 8'h03); wr(8'h27, 8'h05); wr(8'h27, 8'h05); wr(8'h27, 8'h05); wr(8'h27, 8'h0e); wr(8'h27, 8'h4e); wr(8'h27, 8'h0f); wr(8'h27, 8'h07); wr(8'h27, 8'h47); wr(8'h27, 8'h07); wr(8'h27, 8'h02); wr(8'h27, 8'h02); wr(8'h27, 8'h47); wr(8'h27, 8'h42); wr(8'h27, 8'h45); wr(8'h27, 8'h02);
        wr(8'h27, 8'h0b); wr(8'h27, 8'h0a); wr(8'h27, 8'h0b); wr(8'h27, 8'h44); wr(8'h27, 8'h42); wr(8'h27, 8'h09); wr(8'h27, 8'h04); wr(8'h27, 8'h40); wr(8'h27, 8'h42); wr(8'h27, 8'h47); wr(8'h27, 8'h42); wr(8'h27, 8'h42); wr(8'h27, 8'h47); wr(8'h27, 8'h41); wr(8'h27, 8'h41); wr(8'h27, 8'h42); wr(8'h27, 8'h03); wr(8'h27, 8'h43); wr(8'h27, 8'h03); wr(8'h27, 8'h43); wr(8'h27, 8'h03); wr(8'h27, 8'h46); wr(8'h27, 8'h40); wr(8'h27, 8'h00); wr(8'h27, 8'h4c); wr(8'h27, 8'h0c); wr(8'h27, 8'h0c); wr(8'h27, 8'h41); wr(8'h27, 8'h44);
        wr(8'h27, 8'h41); wr(8'h27, 8'h45); wr(8'h27, 8'h45); wr(8'h27, 8'h51); wr(8'h27, 8'h47); wr(8'h27, 8'h42); wr(8'h27, 8'h42); wr(8'h27, 8'h03); wr(8'h27, 8'h43); wr(8'h27, 8'h43); wr(8'h27, 8'h03); wr(8'h27, 8'h03); wr(8'h27, 8'h05); wr(8'h27, 8'h4d); wr(8'h27, 8'h57); wr(8'h27, 8'h4d); wr(8'h27, 8'h6a); wr(8'h27, 8'h23); wr(8'h27, 8'h26); wr(8'h27, 8'h4c); wr(8'h27, 8'h0b); wr(8'h27, 8'h11); wr(8'h27, 8'h12); wr(8'h27, 8'h0f); wr(8'h27, 8'h4f); wr(8'h27, 8'h4e); wr(8'h27, 8'h48); wr(8'h27, 8'h4d); wr(8'h27, 8'h56);
        wr(8'h27, 8'h43); wr(8'h27, 8'h53); wr(8'h27, 8'h5d); wr(8'h27, 8'h20); wr(8'h27, 8'h1e); wr(8'h27, 8'h4b); wr(8'h27, 8'h53); wr(8'h27, 8'h0b); wr(8'h27, 8'h48); wr(8'h27, 8'h08); wr(8'h27, 8'h10); wr(8'h27, 8'h4b); wr(8'h27, 8'h0d); wr(8'h27, 8'h06); wr(8'h27, 8'h44); wr(8'h27, 8'h04); wr(8'h27, 8'h04); wr(8'h27, 8'h63); wr(8'h27, 8'h1e); wr(8'h27, 8'h64); wr(8'h27, 8'h56); wr(8'h27, 8'h13); wr(8'h27, 8'h16); wr(8'h27, 8'h0c); wr(8'h27, 8'h06); wr(8'h27, 8'h0c); wr(8'h27, 8'h47); wr(8'h27, 8'h48); wr(8'h27, 8'h47);
        wr(8'h1F, 8'h86); wr(8'h27, 8'd40); wr(8'h27, 8'h06);
        repeat (40000) @(posedge clk);
        rd(8'h27, 1, v);  check("OSD: done, a full basis", v[7:0], 8'h40);
        wr(8'h1F, 8'h87);
        rd(8'h27, 4, v);  check("OSD: the distance, the winner's first bytes", v[31:0], 32'h006a1981);
        rd(8'h5E, 1, v);  check("KIND: band", v[7:0], 8'h01);
        // the display's text port: two cells from TXT_PTR in one transaction, the pointer moved on
        wr(8'h3E, 8'h01); wr(8'h3F, 8'h23);
        wr4(8'h60, 32'hAABB_CCDD);
        rd(8'h3E, 2, v);  check("text pointer after two cells", v[15:0], 16'h0125);
        check("text cell 0x123", dut.g_lcd.u_lcd.tmem[11'h123], 16'hAABB);
        check("text cell 0x124", dut.g_lcd.u_lcd.tmem[11'h124], 16'hCCDD);
        // a row's own colours: row 5's (code 14, code 15) at 0xA0A, 0xA0B
        wr(8'h3E, 8'h0A); wr(8'h3F, 8'h0A);
        wr4(8'h60, 32'hF800_07E0);
        check("row 5's colours", {dut.g_lcd.u_lcd.rcol_a[5], dut.g_lcd.u_lcd.rcol_b[5]}, 32'hF800_07E0);
        // a user glyph: TXT_PTR 0x800 and up is the glyph RAM, not the text plane
        wr(8'h3E, 8'h08); wr(8'h3F, 8'h04);
        wr4(8'h60, 32'h1234_5678);
        rd(8'h3E, 2, v);  check("text pointer in the glyphs", v[15:0], 16'h0806);
        check("glyph 129 word 0", dut.g_lcd.u_lcd.gmem[9'h004], 16'h1234);
        check("glyph 129 word 1", dut.g_lcd.u_lcd.gmem[9'h005], 16'h5678);
        check("text cell 0x004 untouched", dut.g_lcd.u_lcd.tmem[11'h004] === 16'h1234 ? 1 : 0, 0);
        wr(8'h4D, 8'h03); wr(8'h4E, 8'h4C);
        rd(8'h4D, 2, v);  check("layout: 3 rows on top, 12 below, text only", v[15:0], 16'h034C);
        wr(8'h4E, 8'h80);
        rd(8'h4E, 1, v);  check("layout: landscape", v[7:0], 8'h80);
        wr(8'h4E, 8'h00);
        // the configuration flash: the ID, FL_DATA through the page buffer, a page programmed
        wr(8'h22, 8'h08);
        v = 1; while (v[0]) rd(8'h12, 1, v);
        rd(8'h14, 3, v);  check("flash JEDEC ID", v[23:0], 24'h0B4016);
        wr(8'h22, 8'h10);                               // rewind
        wr4(8'h23, 32'hDEAD_BEEF);
        wr(8'h22, 8'h10);
        // a multi-byte port read in one transaction at this bench's 10 MHz (0.17: the port moves at
        // bit 4 of each byte, its next byte ready at the byte's end)
        rd(8'h23, 2, v);  check("FL_DATA: two bytes in one read", v[15:0], 16'hDEAD);
        rd(8'h23, 2, v);  check("FL_DATA: and the next two", v[15:0], 16'hBEEF);
        // the tracking slots' window (0.18): slot 2's NCO in one write (TRK_DATA steps on, stays put),
        // read back in one read, then its CTRL
        wr(8'h1F, 8'h21);                               // slot 2, byte 1
        wr4(8'h27, 32'h1234_5678);
        wr(8'h1F, 8'h21);
        rd(8'h27, 4, v);  check("TRK: slot 2's NCO", v[31:0], 32'h1234_5678);
        wr(8'h1F, 8'h20); wr(8'h27, 8'h1D);             // on, / 32, 36 dB (0.19: gain in bits 4:3)
        wr(8'h1F, 8'h20);
        rd(8'h27, 1, v);  check("TRK: slot 2's CTRL", v[7:0], 8'h1D);
        rd(8'h1F, 1, v);  check("TRK_ADDR stepped by the read", v[7:0], 8'h21);
        wr(8'h1F, 8'h20); wr(8'h27, 8'h00);             // off again
        wr(8'h24, 8'h00); wr(8'h25, 8'h01); wr(8'h26, 8'h00);
        rd(8'h24, 3, v);  check("FL_ADDR", v[23:0], 24'h000100);
        wr(8'h22, 8'h02);                               // program the page
        v = 1; while (v[0]) rd(8'h12, 1, v);
        check("flash: programmed, no error", v[2:0], 3'b100);
        check("flash: the page's first bytes", {u_fm.mem[17'h100], u_fm.mem[17'h101], u_fm.mem[17'h102], u_fm.mem[17'h103]}, 32'hDEAD_BEEF);
        // the I/Q ring (against ddr_if's stand-in): running, 16 frames read back in order, at full scale
        v = 0; while (!v[3]) rd(8'h29, 1, v);
        rd(8'h30, 8, v);
        while (v[63:32] - v[31:0] < 32'd40) rd(8'h30, 8, v);   // head - f0: a few writes in
        check("ring: calibrated, PLL locked, running", v[63:32] - v[31:0] >= 40, 1);
        wr(8'h2B, 8'd0); wr(8'h2C, 8'd0); wr(8'h2D, 8'd0); wr(8'h28, 8'h01);   // read beat 0
        v = 2; while (v[1]) rd(8'h29, 1, v);
        rd(8'h2A, 1, v);  check("ring: one read done", v[7:0], 8'd1);
        begin : ringrd
            reg [7:0] rb [0:127]; reg [63:0] b; integer n, m, j0, bad; reg [31:0] wi, wq;
            for (n = 0; n < 128; n = n + 1) begin rd(8'h1B, 1, b); rb[n] = b[7:0]; end
            // frame 0 is the first after reset, caught part-way into its left word: from frame 1
            wi = {rb[11], rb[10], rb[9], rb[8]};
            j0 = -1;
            for (m = 1; m < 2000 && j0 < 0; m = m + 1) if ({lval(m), 8'd0} === wi) j0 = m - 1;
            bad = (j0 < 0);
            for (n = 1; n < 16 && j0 >= 0; n = n + 1) begin
                wi = {rb[n*8+3], rb[n*8+2], rb[n*8+1], rb[n*8]};
                wq = {rb[n*8+7], rb[n*8+6], rb[n*8+5], rb[n*8+4]};
                if (wi !== {lval(j0 + n), 8'd0} || wq !== {rval(j0 + n), 8'd0}) bad = bad + 1;
            end
            check("ring: frames 1-15 read back in order, I and Q << 8", bad, 0);
        end
        // the Dock's keys: S2 held, then released: one press counted
        rd(8'h3C, 2, v);  check("keys: none held, no presses", v[15:0], 16'h0000);
        key_n = 4'b1101; #300_000;
        rd(8'h3C, 1, v);  check("keys: S2 held", v[7:0], 8'h02);
        key_n = 4'b1111; #300_000;
        rd(8'h3C, 2, v);  check("keys: released, S2 pressed once", v[15:0], 16'h0004);
        if (errors == 0) $display("PASS tb_bridge"); else $display("FAILED tb_bridge: %0d errors", errors);
        $finish;
    end
endmodule
`default_nettype wire
