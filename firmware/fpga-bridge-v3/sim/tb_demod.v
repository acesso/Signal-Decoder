// ft8_demod through ch_store against the model's integers (ft8_deep.c, ft8d_ds_mode 3): the
// vectors from `model/build/ft8_wfdec --iq --ds 3 --dm-dump file N window.wf` (the window's samples,
// then each first-pass candidate's parameters, its y, its sync and its 632 DFTs; sim/dm_vec.txt keeps
// 6 of a 40 m window's: two starting before the window, the fine step at 0 and at 10, the start at
// the search's end). The DDR3 is a model of beats with a read latency and a command port that is
// sometimes not ready; samples keep arriving into a part of the ring the window does not use, so the
// store's own writes come between. The window wraps the ring's end (the store's copy past it).
`timescale 1ns/1ps
`default_nettype none
module tb_demod;
    GSR GSR(.GSRI(1'b1));                   // (the global reset Gowin's DSP model looks up)
    localparam integer RB = 18;
    localparam [RB-1:0] WIN = 18'd250000;      // the window's sample 0 (it wraps the ring)
    localparam [1:0] CH = 2'd1;
    reg clk = 0, rst = 1;
    always #5 clk = ~clk;

    // ── the DDR3: beats ──
    reg  [127:0] mem [0:(1 << 19) - 1];
    wire [2:0]   cmd;
    wire         cmd_en;
    wire [27:0]  addr;
    wire [127:0] wr_data;
    wire         wr_data_en, wr_data_end;
    wire [5:0]   burst_number;
    reg          cmd_ready = 1, wr_data_rdy = 1;
    reg  [127:0] rd_data;
    reg          rd_data_valid = 0;
    reg  [127:0] wq [0:63];
    integer      wq_n = 0;
    reg  [23:0]  rq_b [0:4095];
    integer      rq_t [0:4095];
    integer      rq_w = 0, rq_r = 0, now = 0, i, rd_busy = 0;
    reg          cmd_en_q = 0;
    wire [26:0]  word = {addr[23:10], addr[26:24], addr[9:0]};
    wire [23:0]  beat = word[26:3];
    // a command's beats stay in their page (the column wraps; 0.29 on the chip): beat i of one from b
    function [23:0] pg(input [23:0] b, input integer i); pg = {b[23:7], b[6:0] + i[6:0]}; endfunction
    always @(posedge clk) begin
        now <= now + 1;
        cmd_ready <= ($random & 7) != 0 && rq_w - rq_r < 96;   // a few commands queued, as the controller's
        wr_data_rdy <= ($random & 7) != 0;
        if (wr_data_en) begin wq[wq_n] = wr_data; wq_n = wq_n + 1; end
        // the controller drops a command the clock after another (0.29 on the chip: a split read hung)
        if (cmd_en && cmd_en_q) begin $display("FAIL: commands on consecutive clocks"); $finish; end
        cmd_en_q <= cmd_en;
        // a command of 2^k beats inside a page, else its reads stop for good (0.29 on the chip)
        if (cmd_en && ((burst_number + 1) & burst_number) != 0) begin $display("FAIL: a command of %0d beats", burst_number + 1); $finish; end
        if (cmd_en && beat[6:0] + burst_number > 127) begin $display("FAIL: a command across a page"); $finish; end
        if (cmd_en && cmd == 3'd0) begin
            if (wq_n != burst_number + 1) begin $display("FAIL: a write of %0d beats with %0d data", burst_number + 1, wq_n); $finish; end
            for (i = 0; i <= burst_number; i = i + 1) mem[pg(beat, i)] = wq[i];
            wq_n = 0;
        end
        if (cmd_en && cmd == 3'd1)
            for (i = 0; i <= burst_number; i = i + 1) begin
                rq_b[(rq_w + i) % 4096] = pg(beat, i); rq_t[(rq_w + i) % 4096] = now + 20 + i;
            end
        if (cmd_en && cmd == 3'd1) rq_w = rq_w + burst_number + 1;
        rd_data_valid <= 1'b0;
        if (rq_r != rq_w && rq_t[rq_r % 4096] <= now && ($random & 15) != 0) begin
            rd_data_valid <= 1'b1; rd_data <= mem[rq_b[rq_r % 4096]]; rq_r = rq_r + 1;
        end
    end

    // ── the samples that keep arriving (beats 100000 ..: away from the window) ──
    reg         in_tog = 0;
    reg  [RB-1:0] in_inst = 18'd100000;
    always @(posedge clk) if (!rst && (now % 3001) == 0) begin in_tog <= ~in_tog; in_inst <= in_inst + 1; end

    // ── the store and the demodulator ──
    wire        c_rq, c_wr, c_ack, c_pull, c_rv;
    wire [23:0] c_beat;
    wire [5:0]  c_len;
    wire [127:0] c_wd, c_rd;
    wire        pub_tog;
    wire [31:0] head;
    wire [15:0] lost;
    ch_store #(.RB(RB)) u_store (
        .clk(clk), .rst(rst), .calib(1'b1), .in_tog(in_tog), .in_data({36'h0AAAAAAAA, 36'h0BBBBBBBB, 36'h0CCCCCCCC}),
        .in_inst(in_inst),
        .c_rq(c_rq), .c_wr(c_wr), .c_beat(c_beat), .c_len(c_len), .c_ack(c_ack), .c_pull(c_pull), .c_wd(c_wd),
        .c_rv(c_rv), .c_rd(c_rd),
        .cmd_ready(cmd_ready), .cmd(cmd), .cmd_en(cmd_en), .addr(addr), .wr_data_rdy(wr_data_rdy),
        .wr_data(wr_data), .wr_data_en(wr_data_en), .wr_data_end(wr_data_end), .rd_data(rd_data),
        .rd_data_valid(rd_data_valid), .burst_number(burst_number), .pub_tog(pub_tog), .head(head), .lost(lost));
    reg         go = 0;
    reg  [31:0] step, ph0;
    reg  signed [12:0] ys;
    reg         obuf = 0;
    wire        busy;
    wire [51:0] best, tot;
    wire [4:0]  bi;
    wire [3:0]  bd;
    ft8_demod #(.RB(RB)) dut (
        .clk(clk), .rst(rst), .go(go), .ch(CH), .win(WIN), .step(step), .ph0(ph0), .ys(ys), .obuf(obuf),
        .busy(busy), .best(best), .tot(tot), .bi(bi), .bd(bd),
        .rq(c_rq), .rq_wr(c_wr), .rq_beat(c_beat), .rq_len(c_len), .rq_ack(c_ack), .wd_pull(c_pull), .wd(c_wd),
        .rd_v(c_rv), .rd_d(c_rd));

    // ── the vectors ──
    integer f, r, n, cands = 0, errs = 0, yn, t0;
    reg [7:0]  tag;
    reg [17:0] xi, xq, er, ei;
    reg [23:0] zr_e, zi_e;
    reg [51:0] best_e, tot_e;
    integer    bi_e, bd_e, ys_i, yrel;
    reg [35:0] y_e [0:2551];
    reg        y_ok [0:2551];
    reg [47:0] z_e [0:631];
    initial begin
        for (i = 0; i < (1 << 19); i = i + 1) mem[i] = 128'd0;
        f = $fopen("dm_vec.txt", "r");
        if (f == 0) begin $display("FAIL: no dm_vec.txt"); $finish; end
        // the window, in channel CH's place of each beat (the others: something else)
        for (n = 0; n < 48000; n = n + 1) begin
            r = $fscanf(f, " X %h %h", xi, xq);
            if (r != 2) begin $display("FAIL: the window's samples"); $finish; end
            mem[(WIN + n) % (1 << RB)] = {20'd0, 36'h123456789, {xi, xq}, 36'h0FEDCBA98} << 0;
            if (CH == 2'd0) mem[(WIN + n) % (1 << RB)] = {20'd0, 36'h123456789, 36'h0FEDCBA98, xi, xq};
            if ((WIN + n) % (1 << RB) < 64) mem[(1 << RB) + (WIN + n) % (1 << RB)] = mem[(WIN + n) % (1 << RB)];   // the store's copy
        end
        repeat (5) @(posedge clk);
        rst = 0;
        repeat (5) @(posedge clk);
        while ($fscanf(f, " C %h %h %d %h %h %d %d", step, ph0, ys_i, best_e, tot_e, bi_e, bd_e) == 7) begin
            for (n = 0; n < 2552; n = n + 1) y_ok[n] = 0;
            for (n = 0; n < 632; n = n + 1) begin
                r = $fscanf(f, " %c", tag);
                if (tag == "Y") begin r = $fscanf(f, " %d %h %h", yrel, er, ei); y_e[yrel] = {er, ei}; y_ok[yrel] = 1; n = n - 1; end
                else begin r = $fscanf(f, " %h %h", zr_e, zi_e); z_e[n] = {zr_e, zi_e}; end
            end
            ys = ys_i;
            @(posedge clk) go <= 1;
            @(posedge clk) go <= 0;
            t0 = now;
            @(posedge clk);
            while (busy) @(posedge clk);
            repeat (100) @(posedge clk);         // the last write's command (any read through the store comes after it)
            yn = 0;
            for (n = 0; n < 2552; n = n + 1)
                if (y_ok[n]) begin
                    yn = yn + 1;
                    if (mem[24'h042000 + n][35:0] !== y_e[n]) begin
                        if (errs < 400) $display("  cand %0d y %0d: %h, the model %h", cands, n, mem[24'h042000 + n][35:0], y_e[n]);
                        errs = errs + 1;
                    end
                end
            if (best !== best_e || tot !== tot_e || bi !== bi_e || bd !== bd_e) begin
                $display("  cand %0d sync: best %h tot %h bi %0d bd %0d, the model %h %h %0d %0d", cands, best, tot, bi, bd, best_e, tot_e, bi_e, bd_e);
                errs = errs + 1;
            end
            for (n = 0; n < 632; n = n + 1)
                if (mem[24'h043000 + {obuf, 11'd0} + n][47:0] !== z_e[n]) begin
                    if (errs < 400) $display("  cand %0d DFT %0d: %h, the model %h", cands, n, mem[24'h043000 + {obuf, 11'd0} + n][47:0], z_e[n]);
                    errs = errs + 1;
                end
            $display("cand %0d: ys %0d, %0d y checked, bi %0d bd %0d, %0d clocks", cands, ys_i, yn, bi, bd, now - t0);
            cands = cands + 1;
            obuf = ~obuf;
        end
        if (lost != 0) begin $display("  the store lost %0d samples", lost); errs = errs + 1; end
        if (cands == 0) $display("FAIL tb_demod: no candidates");
        else if (errs) $display("FAIL tb_demod: %0d mismatches", errs);
        else $display("PASS tb_demod: %0d candidates bit for bit (samples written meanwhile: %0d groups)", cands, head);
        $finish;
    end
endmodule
`default_nettype wire
