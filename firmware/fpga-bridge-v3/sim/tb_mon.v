// mon_fft against a stand-in ring: frames of a complex tone at bin +300
// (300 x 23.4375 Hz) of amplitude 2^22 (a 24-bit sample), plus a weaker
// tone at bin -1000 (1/16 of it, -24 dB). The spectrum's peak must be at
// address 2048 + 300, the second at 2048 - 1000, about 24 dB (32 units of
// 0.75 dB) lower, and the floor far below.
`timescale 1ns/1ps
module tb_mon;
    reg clk = 0; always #5 clk = ~clk;
    reg rst = 1;
    wire m_tog, o_we, frame_tog; wire [21:0] m_beat; wire [11:0] o_addr; wire [7:0] o_level; wire [15:0] frames;
    reg m_valid = 0, m_done = 0; reg [127:0] m_data = 0;
    reg [31:0] head = 32'd8192; integer hc = 0;
    always @(posedge clk) begin hc = hc + 1; if (hc == 64) begin hc = 0; head <= head + 32'd1; end end   // a frame every 64 clocks
    // as iq_ring before its fix: f0 set at the first frame, head still 0 until the first write; the
    // monitor must not take head - f0 (negative) as a full ring
    integer cyc = 0;
    always @(posedge clk) cyc = cyc + 1;
    wire [31:0] head_in = (cyc < 20000) ? 32'd0 : head + 32'd190;
    mon_fft #(.RING_BEATS(2_880_000)) dut (.clk(clk), .rst(rst), .enable(1'b1), .cmc_en(1'b0), .running(1'b1), .head(head_in), .f0(32'd190),
        .m_tog(m_tog), .m_beat(m_beat), .m_valid(m_valid), .m_data(m_data), .m_done(m_done),
        .o_we(o_we), .o_addr(o_addr), .o_level(o_level), .frame_tog(frame_tog), .frames(frames));
    // frame n of the ring: {Q << 8, I << 8}
    function [63:0] frame(input integer n);
        real ph1, ph2, i, q;
        reg signed [31:0] ii, qq;
        begin
            ph1 = 2.0 * 3.14159265358979 * 300.0 * n / 4096.0;
            ph2 = -2.0 * 3.14159265358979 * 1000.0 * n / 4096.0;
            i = 4194304.0 * $cos(ph1) + 262144.0 * $cos(ph2);
            q = 4194304.0 * $sin(ph1) + 262144.0 * $sin(ph2);
            ii = $rtoi(i); qq = $rtoi(q);
            frame = {qq << 8, ii << 8};
        end
    endfunction
    reg last_tog = 0; integer b, f;
    always @(posedge clk) begin
        m_done <= 0;
        if (!rst && m_tog !== last_tog) begin                 // (before the reset m_tog is undefined: no request)
            last_tog = m_tog;
            // the 16 frames from beat m_beat (frame = 2 x beat), after a few clocks
            repeat (6) @(posedge clk);
            for (b = 0; b < 8; b = b + 1) begin
                f = 2 * (m_beat + b);
                m_valid <= 1; m_data <= {frame(f + 1), frame(f)};
                @(posedge clk);
            end
            m_valid <= 0; m_done <= 1;
        end
    end
    // the display's rows from the spectrum
    reg [31:0] nco = 32'd300 << 20; reg [2:0] zoom = 3'd4;
    wire row_ready; wire [15:0] floor_est; wire [7:0] rows, row_idx; reg [7:0] row_addr = 0;
    reg p_we = 0, p_next = 0; reg [11:0] p_val = 12'd2340; wire [11:0] p_ptr; wire [7:0] p_byte;
    mon_view mv (.clk(clk), .rst(rst), .wclk(clk), .s_we(o_we), .s_addr(o_addr), .s_level(o_level), .frame_tog(frame_tog),
        .nco_inc(nco), .zoom(zoom), .avg_log(3'd0), .manual_floor(1'b0), .floor_l(16'd0), .gain_q4(8'd32),
        .row_ready(row_ready), .floor_est(floor_est), .rows(rows), .row_addr(row_addr), .row_idx(row_idx),
        .ptr_we(p_we), .ptr_val(p_val), .ptr_next(p_next), .ptr(p_ptr), .port_byte(p_byte));
    // the S3's port (0.14): the pointer stepped every 37 clocks, rows being made or not; the byte must be
    // the RAM's at that address 4 clocks later (5: when the SPI side takes it), unless the spectrum was
    // rewritten meanwhile
    integer pchecks = 0, perr = 0, pc; reg [11:0] pa; reg pw_seen;
    initial begin
        @(negedge rst); repeat (10) @(posedge clk);
        @(negedge clk) p_we = 1; @(negedge clk) p_we = 0;
        forever begin
            pa = p_ptr; pw_seen = 0;
            for (pc = 0; pc < 5; pc = pc + 1) begin @(posedge clk); if (o_we) pw_seen = 1; end
            if (!pw_seen) begin
                pchecks = pchecks + 1;
                if (p_byte !== mv.spec[pa]) begin
                    perr = perr + 1;
                    if (perr < 5) $display("port: at %0d got %0d, the RAM has %0d", pa, p_byte, mv.spec[pa]);
                end
            end
            repeat (32) @(posedge clk);
            @(negedge clk) p_next = 1; @(negedge clk) p_next = 0;
        end
    end
    reg [7:0] row [0:255];
    integer rk, rpk, rpv;
    task grab_row; begin
        @(posedge row_ready); @(posedge clk);
        for (rk = 0; rk < 256; rk = rk + 1) begin row_addr = rk; @(posedge clk); @(posedge clk); #1 row[rk] = row_idx; end
        rpv = 0; rpk = 0;
        for (rk = 0; rk < 256; rk = rk + 1) if (row[rk] > rpv) begin rpv = row[rk]; rpk = rk; end
        // the middle of the peak's plateau (a strong tone saturates over its main lobe)
        begin : mid integer e; e = rpk; while (e < 255 && row[e + 1] == rpv) e = e + 1; rpk = (rpk + e) / 2; end
    end endtask
    reg [7:0] spec [0:4095];
    integer n = 0;
    always @(posedge clk) if (o_we) begin spec[o_addr] = o_level; n = n + 1; end
    integer k, pk1, pk2, v1, v2, floor_sum, floor_n, errors = 0;
    initial begin
        repeat (5) @(posedge clk); rst = 0;
        @(frames);
        v1 = 0; pk1 = 0;
        for (k = 0; k < 4096; k = k + 1) if (spec[k] > v1) begin v1 = spec[k]; pk1 = k; end
        v2 = 0; pk2 = 0;
        for (k = 0; k < 4096; k = k + 1) if ((k < pk1 - 3 || k > pk1 + 3) && spec[k] > v2) begin v2 = spec[k]; pk2 = k; end
        floor_sum = 0; floor_n = 0;
        for (k = 0; k < 4096; k = k + 1) if ((k < pk1 - 8 || k > pk1 + 8) && (k < pk2 - 8 || k > pk2 + 8)) begin floor_sum = floor_sum + spec[k]; floor_n = floor_n + 1; end
        $display("bins out %0d; peak %0d at %0d (want %0d), second %0d at %0d (want %0d), floor mean %0d", n, v1, pk1, 2048 + 300, v2, pk2, 2048 - 1000, floor_sum / floor_n);
        if (n != 4096) begin errors = errors + 1; $display("FAIL: %0d bins out", n); end
        if (pk1 != 2048 + 300) begin errors = errors + 1; $display("FAIL: the tone's bin"); end
        if (pk2 != 2048 - 1000) begin errors = errors + 1; $display("FAIL: the second tone's bin"); end
        if (v1 - v2 < 28 || v1 - v2 > 36) begin errors = errors + 1; $display("FAIL: 24 dB apart: %0d units", v1 - v2); end
        if (v1 - floor_sum / floor_n < 60) begin errors = errors + 1; $display("FAIL: the floor is not far below"); end
        // the display: 6 kHz across centred on the tone: it at pixel 128
        grab_row; grab_row;
        $display("row at zoom 4: peak %0d at pixel %0d (want 128), pixel 20 %0d, floor_est %0d", rpv, rpk, row[20], floor_est);
        if (rpk != 128 || rpv < 200 || row[20] > 60) begin errors = errors + 1; $display("FAIL: the zoomed row"); end
        // the whole span: 16 bins a pixel: the tones at pixels 128 + 300/16 = 146 and 128 - 1000/16 = 65
        zoom = 3'd0; nco = 32'd0;
        grab_row; grab_row;
        // the strongest plateau near pixel 146 (the -24 dB tone may saturate too)
        if (row[146] == rpv) begin : p146 integer a, e; a = 146; e = 146;
            while (a > 0 && row[a - 1] == rpv) a = a - 1; while (e < 255 && row[e + 1] == rpv) e = e + 1; rpk = (a + e) / 2; end
        $display("row at zoom 0: peak %0d at pixel %0d (want 146), pixel 65 %0d, pixel 200 %0d", rpv, rpk, row[65], row[200]);
        if (rpk != 146 || row[65] < row[200] + 40) begin errors = errors + 1; $display("FAIL: the full-span row"); end
        $display("port: %0d reads checked, %0d wrong", pchecks, perr);
        if (perr != 0 || pchecks < 1000) begin errors = errors + 1; $display("FAIL: the spectrum port"); end
        if (errors == 0) $display("PASS tb_mon"); else $display("FAILED tb_mon: %0d errors", errors);
        $finish;
    end
    initial begin #200_000_000; $display("FAILED tb_mon: timeout (frames %0d, bins %0d)", frames, n); $finish; end
endmodule
