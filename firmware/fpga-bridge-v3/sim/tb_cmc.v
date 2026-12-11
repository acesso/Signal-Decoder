// mon_cmc on its own: per frame, bin k then its mirror 4096 - k, as mon_fft feeds it.
//   A  a line made after the mixer: X(-k) = w conj X(k) (w at 57 deg, Q at 0.55 of I), random phase each
//      frame, plus a little independent noise: after the pair has learnt, both bins near the noise.
//   B  a station on one side: X(k) strong, X(-k) noise only: X(k)'s level kept (within 1.5 dB).
//   C  bin 0: passes straight (the level as mon_fft computes it).
`timescale 1ns/1ps
`default_nettype none
module tb_cmc;
    reg clk = 0; always #5 clk = ~clk;
    reg rst = 1;
    reg start = 0;
    reg [11:0] k;
    reg signed [17:0] pr, pi, mr, mi;
    reg [4:0] bexp = 5'd3;
    wire done;
    wire [7:0] level;
    mon_cmc dut (.clk(clk), .rst(rst), .start(start), .k(k), .xpr(pr), .xpi(pi), .xmr(mr), .xmi(mi),
                 .bexp(bexp), .done(done), .level(level));

    // mon_fft's own level of a bin
    function [7:0] ref_level(input signed [17:0] r, input signed [17:0] i, input [4:0] be);
        reg [16:0] a, b, mx, mn; reg [18:0] m; integer p, j; reg [18:0] t; reg [8:0] l;
        begin
            a = r[17] ? -r : r; b = i[17] ? -i : i;
            mx = (a > b) ? a : b; mn = (a > b) ? b : a;
            m = mx + (mn >> 2) + (mn >> 3);
            p = 0; for (j = 0; j < 19; j = j + 1) if (m[j]) p = j;
            t = m << (18 - p);
            l = ((m == 0) ? 9'd0 : {p[4:0], t[17:14]}) + {be, 4'd0};
            ref_level = l[8:1];
        end
    endfunction

    real two_pi = 6.283185307;
    integer seed = 7;
    function real urand(input integer dummy);
        urand = ($random(seed) & 32'h7fffffff) / 2147483648.0;
    endfunction
    function real nrand(input integer dummy);       // ~N(0,1): sum of 12 uniforms
        integer j; real s;
        begin s = 0; for (j = 0; j < 12; j = j + 1) s = s + urand(0); nrand = s - 6.0; end
    endfunction

    task run_bin(input [11:0] kk, input real xr, input real xi, input real yr, input real yi, output [7:0] lv);
        begin
            @(posedge clk); k <= kk; pr <= $rtoi(xr); pi <= $rtoi(xi); mr <= $rtoi(yr); mi <= $rtoi(yi); start <= 1;
            @(posedge clk); start <= 0;
            @(negedge clk); while (!done) @(negedge clk);
            lv = level;
        end
    endtask

    integer f, errs, cyc0, cyc1;
    real ph, a, wr, wi, h, n1r, n1i, n2r, n2i, xr, xi, yr, yi;
    reg [7:0] l1, l2, r1, r2;
    real sum_in, sum_out, sum_m_out, sum_b_in, sum_b_out;
    integer nsum;
    initial begin
        errs = 0;
        repeat (4) @(posedge clk); rst = 0;
        // A: the line, bin 300 and 3796
        h = 0.55; wr = $cos(2.0 * $atan(h)); wi = $sin(2.0 * $atan(h));   // w = (1 + j h)/(1 - j h)
        sum_in = 0; sum_out = 0; sum_m_out = 0; nsum = 0;
        for (f = 0; f < 400; f = f + 1) begin
            ph = two_pi * urand(0); a = 20000.0;
            xr = a * $cos(ph); xi = a * $sin(ph);
            // X(-k) = w conj X(k)
            yr = wr * xr + wi * xi; yi = wi * xr - wr * xi;
            n1r = 60.0 * nrand(0); n1i = 60.0 * nrand(0); n2r = 60.0 * nrand(0); n2i = 60.0 * nrand(0);
            cyc0 = $time;
            run_bin(12'd300, xr + n1r, xi + n1i, yr + n2r, yi + n2i, l1);
            cyc1 = $time;
            run_bin(12'd3796, yr + n2r, yi + n2i, xr + n1r, xi + n1i, l2);
            if (f >= 300) begin
                r1 = ref_level($rtoi(xr + n1r), $rtoi(xi + n1i), bexp);
                sum_in = sum_in + r1; sum_out = sum_out + l1; sum_m_out = sum_m_out + l2; nsum = nsum + 1;
            end
        end
        r2 = ref_level(18'sd85, 18'sd0, bexp);          // the noise's own level (|n| ~ 60 sqrt 2)
        $display("A line: raw %0.1f, out +k %0.1f, -k %0.1f (0.75 dB units); the noise alone %0d; %0d clocks a bin",
                 sum_in / nsum, sum_out / nsum, sum_m_out / nsum, r2, (cyc1 - cyc0) / 10);
        if (sum_out / nsum > r2 + 8 || sum_m_out / nsum > r2 + 8) begin errs = errs + 1; $display("FAIL: the line not cancelled"); end
        // B: a station at bin 500, noise at 3596
        sum_b_in = 0; sum_b_out = 0; nsum = 0;
        for (f = 0; f < 400; f = f + 1) begin
            ph = two_pi * urand(0); a = 20000.0 * (0.5 + urand(0));
            xr = a * $cos(ph); xi = a * $sin(ph);
            n1r = 60.0 * nrand(0); n1i = 60.0 * nrand(0); n2r = 60.0 * nrand(0); n2i = 60.0 * nrand(0);
            run_bin(12'd500, xr + n1r, xi + n1i, n2r, n2i, l1);
            run_bin(12'd3596, n2r, n2i, xr + n1r, xi + n1i, l2);
            if (f >= 300) begin
                r1 = ref_level($rtoi(xr + n1r), $rtoi(xi + n1i), bexp);
                sum_b_in = sum_b_in + r1; sum_b_out = sum_b_out + l1; nsum = nsum + 1;
            end
        end
        $display("B station: raw %0.1f, out %0.1f (0.75 dB units)", sum_b_in / nsum, sum_b_out / nsum);
        if (sum_b_out / nsum < sum_b_in / nsum - 2.0) begin errs = errs + 1; $display("FAIL: the station lost more than 1.5 dB"); end
        // C: bin 0 straight
        for (f = 0; f < 20; f = f + 1) begin
            xr = 30000.0 * (urand(0) - 0.5); xi = 30000.0 * (urand(0) - 0.5);
            run_bin(12'd0, xr, xi, xr, -xi, l1);
            r1 = ref_level($rtoi(xr), $rtoi(xi), bexp);
            if (l1 !== r1) begin errs = errs + 1; $display("FAIL: bin 0 level %0d, want %0d", l1, r1); end
        end
        if (errs == 0) $display("PASS tb_cmc"); else $display("FAIL tb_cmc: %0d", errs);
        $finish;
    end
endmodule
`default_nettype wire
