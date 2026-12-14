// ft8_multi (3 channels) against three ft8_chan, each at one of its NCOs: every row of each channel
// must equal, byte for byte, the row of the ft8_chan at its NCO with the same hop, and channel 0's
// samples (ch_valid) must be ft8_chan's. A channel's FFT comes STG samples after the one before it
// (ft8_multi), so ft8_chan c is aligned STG * c channel samples after the multi.
// One FFT pass (~83,000 clocks) must fit in STG * 30 frames: the board's 1125 clocks a frame with STG 4;
// here 200 with STG 16 (quicker; the arithmetic is the same). The memories start at zero in both, so
// rows can come from the start.
// With -DWIN_DDR: the multi's windows from the DDR3 (ft8_multi WIN_DDR, ch_store, ch_arb, ch_win; the
// DDR3 a model, sim/ddr_beats.v, in a clock of its own), the store's port shared with a reader and
// writer that checks what it reads (beats away from the samples, each its own number).
`timescale 1ns/1ps
module tb_ft8m;
    localparam integer NCH = 3, STG = 16, P = 200, E0 = 8, HOPS = 5;
    reg clk = 0;
    always #5 clk = ~clk;
    reg rst = 1;
    localparam real FS = 96000.0;
    real nco_hz [0:NCH-1];
    real tone_hz [0:NCH-1];
    real ph [0:NCH-1];
    initial begin
        nco_hz[0] = 6600.0;   tone_hz[0] = 6000.0;     // dial 5000 + audio 1000
        nco_hz[1] = 26600.0;  tone_hz[1] = 26800.0;    // dial 25000 + audio 1800
        nco_hz[2] = -29400.0; tone_hz[2] = -30400.0;   // dial -31000 + audio 600
        ph[0] = 0.0; ph[1] = 0.0; ph[2] = 0.0;
    end
    reg in_valid = 0;
    reg [23:0] in_i = 0, in_q = 0;
    integer fc = 0, frames = 0, t;
    reg [31:0] lfsr = 32'h1;
    real si, sq;
    always @(posedge clk) begin
        in_valid <= 1'b0;
        fc <= fc + 1;
        if (fc == P - 1) begin
            fc <= 0;
            frames <= frames + 1;
            lfsr <= {lfsr[30:0], lfsr[31] ^ lfsr[21] ^ lfsr[1] ^ lfsr[0]};
            si = 0.0; sq = 0.0;
            for (t = 0; t < NCH; t = t + 1) begin
                si = si + 90000.0 * $cos(ph[t]); sq = sq + 90000.0 * $sin(ph[t]);
                ph[t] = ph[t] + 2.0 * 3.14159265358979 * tone_hz[t] / FS;
                if (ph[t] > 6.28318530717959) ph[t] = ph[t] - 6.28318530717959;
                if (ph[t] < 0.0) ph[t] = ph[t] + 6.28318530717959;
            end
            in_i <= $rtoi(si) + $signed({{12{lfsr[11]}}, lfsr[11:0]}) * 4;
            in_q <= $rtoi(sq) + $signed({{12{lfsr[23]}}, lfsr[23:12]}) * 4;
            in_valid <= 1'b1;
        end
    end
    function [31:0] inc(input real hz);
        inc = $rtoi((hz < 0.0 ? hz + FS : hz) / FS * 4294967296.0);
    endfunction

    // the multi
    reg align = 0, pop = 0;
    wire [7:0] pdata, lost, epoch, rows; wire [2:0] avail;
    wire m_valid; wire [35:0] m_data;
`ifdef WIN_DDR
    localparam integer WD = 1;
`else
    localparam integer WD = 0;
`endif
    wire        inst_tog, win_tog;
    wire [36*NCH-1:0] inst_data;
    wire [17:0] inst_num, win_start;
    wire [1:0]  win_ch;
    wire [4:0]  wcnt_g, ccnt_g;
    wire [8:0]  wb_ra;
    wire [35:0] wb_rd;
    ft8_multi #(.NCH(NCH), .STG(STG), .WIN_DDR(WD)) dut (.clk(clk), .rst(rst), .in_valid(in_valid), .in_i(in_i), .in_q(in_q),
        .enable({NCH{1'b1}}), .nco_inc({inc(nco_hz[2]), inc(nco_hz[1]), inc(nco_hz[0])}), .ofs(8'd120),
        .align(align), .pop(pop), .rewind(1'b0), .port_next(1'b0), .port_data(pdata),
        .avail(avail), .lost(lost), .epoch(epoch), .rows_made(rows), .ch_valid(m_valid), .ch_data(m_data),
        .inst_tog(inst_tog), .inst_data(inst_data), .inst_num(inst_num),
        .win_tog(win_tog), .win_start(win_start), .win_ch(win_ch), .win_wcnt_g(wcnt_g), .win_ccnt_g(ccnt_g),
        .wb_ra(wb_ra), .wb_rd(wb_rd));
`ifdef WIN_DDR
    // the DDR3's clock: its own (~91 MHz against 100)
    reg dclk = 0;
    always #5.5 dclk = ~dclk;
    reg [2:0] drs = 3'b111;
    always @(posedge dclk) drs <= {drs[1:0], rst};
    wire drst = drs[2];
    wire [2:0] d_cmd; wire d_cmd_en, d_wen, d_wend, d_ready, d_wrdy, d_rv; wire [27:0] d_addr;
    wire [127:0] d_wd, d_rd; wire [5:0] d_burst;
    ddr_beats u_ddr (.clk(dclk), .cmd(d_cmd), .cmd_en(d_cmd_en), .addr(d_addr), .wr_data(d_wd), .wr_data_en(d_wen),
        .burst_number(d_burst), .cmd_ready(d_ready), .wr_data_rdy(d_wrdy), .rd_data(d_rd), .rd_data_valid(d_rv));
    wire s_rq, s_wr, s_ack, s_pull, s_rv; wire [23:0] s_beat; wire [5:0] s_len; wire [127:0] s_rd;
    wire s_pub; wire [31:0] s_head; wire [15:0] s_lost;
    reg  [127:0] b_wd;
    ch_store u_store (.clk(dclk), .rst(drst), .calib(1'b1), .in_tog(inst_tog), .in_data(inst_data), .in_inst(inst_num),
        .c_rq(s_rq), .c_wr(s_wr), .c_beat(s_beat), .c_len(s_len), .c_ack(s_ack), .c_pull(s_pull), .c_wd(b_wd),
        .c_rv(s_rv), .c_rd(s_rd),
        .cmd_ready(d_ready), .cmd(d_cmd), .cmd_en(d_cmd_en), .addr(d_addr), .wr_data_rdy(d_wrdy), .wr_data(d_wd),
        .wr_data_en(d_wen), .wr_data_end(d_wend), .rd_data(d_rd), .rd_data_valid(d_rv), .burst_number(d_burst),
        .pub_tog(s_pub), .head(s_head), .lost(s_lost));
    wire a_rq, a_ack, a_rv; wire [23:0] a_beat; wire [5:0] a_len;
    reg  b_rq = 0, b_wr = 0; reg [23:0] b_beat; reg [5:0] b_len;
    wire b_ack, b_pull, b_rv;
    ch_arb u_arb (.clk(dclk), .rst(drst), .a_rq(a_rq), .a_beat(a_beat), .a_len(a_len), .a_ack(a_ack), .a_rv(a_rv),
        .b_rq(b_rq), .b_wr(b_wr), .b_beat(b_beat), .b_len(b_len), .b_ack(b_ack), .b_pull(b_pull), .b_rv(b_rv),
        .c_rq(s_rq), .c_wr(s_wr), .c_beat(s_beat), .c_len(s_len), .c_ack(s_ack), .c_pull(s_pull), .c_rv(s_rv));
    ch_win u_win (.clk(clk), .ra(wb_ra), .rd(wb_rd), .w_tog(win_tog), .w_start(win_start), .w_ch(win_ch),
        .ccnt_g(ccnt_g), .wcnt_g(wcnt_g), .dclk(dclk), .drst(drst),
        .c_rq(a_rq), .c_beat(a_beat), .c_len(a_len), .c_ack(a_ack), .c_rv(a_rv), .c_rd(s_rd));
    // the other client: reads (and writes of the same values) at beats 0x30000 + 0 .. 4095, beat n
    // holding n; each read's beats checked in order
    localparam [23:0] BB = 24'h030000;
    reg  [23:0] bq_b [0:255];            // the reads in flight: the next beat due, the beats left
    reg  [6:0]  bq_n [0:255];
    integer bq_w = 0, bq_r = 0, b_reads = 0, b_beats = 0, b_errs = 0, b_wrs = 0, bk;
    reg  [23:0] b_at, nb;
    initial for (bk = 0; bk < 8192; bk = bk + 1) u_ddr.mem[BB + bk] = {104'd0, BB + bk[23:0]};
    always @(posedge dclk) if (!drst) begin
        if (b_rq) begin
            if (b_ack) begin
                b_rq <= 1'b0;
                if (b_wr) b_wrs = b_wrs + 1;
                else begin bq_b[bq_w % 256] = b_beat; bq_n[bq_w % 256] = {1'b0, b_len} + 7'd1; bq_w = bq_w + 1; end
            end
        end else if (($random & 3) == 0 && bq_w - bq_r < 200) begin
            nb = BB + ($random & 12'hFF8);
            b_rq <= 1'b1; b_beat <= nb; b_wd <= {104'd0, nb}; b_at = nb;
            if (($random & 7) == 0) begin b_wr <= 1'b1; b_len <= 6'd7; end
            else begin b_wr <= 1'b0; b_len <= $random & 6'h3F; end
        end
        if (b_pull) begin b_at = b_at + 1; b_wd <= {104'd0, b_at}; end
        if (b_rv) begin
            if (bq_r == bq_w) begin $display("FAIL: the other client got a beat it did not ask for"); b_errs = b_errs + 1; end
            else begin
                if (s_rd !== {104'd0, bq_b[bq_r % 256]}) begin
                    if (b_errs < 10) $display("FAIL: the other client read %h for beat %h", s_rd, bq_b[bq_r % 256]);
                    b_errs = b_errs + 1;
                end
                b_beats = b_beats + 1;
                bq_b[bq_r % 256] = bq_b[bq_r % 256] + 1;
                bq_n[bq_r % 256] = bq_n[bq_r % 256] - 1;
                if (bq_n[bq_r % 256] == 0) begin bq_r = bq_r + 1; b_reads = b_reads + 1; end
            end
        end
    end
`else
    assign wcnt_g = 5'd0; assign wb_rd = 36'd0;
`endif
    // the references
    reg  [NCH-1:0] r_align = 0, r_pop = 0;
    wire [2:0] r_avail [0:NCH-1];
    wire [NCH-1:0] r_valid;
    wire [35:0] r_data [0:NCH-1];
    genvar g;
    generate for (g = 0; g < NCH; g = g + 1) begin : rf
        wire [7:0] pd, lo, ep, ro;
        ft8_chan u (.clk(clk), .rst(rst), .in_valid(in_valid), .in_i(in_i), .in_q(in_q), .enable(1'b1),
            .nco_inc(inc(nco_hz[g])), .ofs(8'd120), .align(r_align[g]), .pop(r_pop[g]), .rewind(1'b0),
            .port_next(1'b0), .port_data(pd), .avail(r_avail[g]), .lost(lo), .epoch(ep), .rows_made(ro),
            .ch_valid(r_valid[g]), .ch_data(r_data[g]));
    end endgenerate

    // the aligns: the multi's E0 FIR outputs in, then 15 frames (between two outputs); reference c's
    // STG * c outputs later
    integer outs = 0;
    always @(posedge clk) if (dut.fir_go) begin outs <= outs + 1; if (outs % 100 == 0) $display("%0t FIR outputs %0d", $time, outs); end
    integer c, z;
    initial begin
`ifndef WIN_DDR
        for (z = 0; z < 1024; z = z + 1) begin dut.g_ring[0].g_mem.mem[z] = 36'd0; dut.g_ring[1].g_mem.mem[z] = 36'd0; dut.g_ring[2].g_mem.mem[z] = 36'd0; end
`endif
        for (z = 0; z < NCH * dut.DLN; z = z + 1) dut.dl[z] = 48'd0;
        for (z = 0; z < 1024; z = z + 1) begin rf[0].u.ring[z] = 36'd0; rf[1].u.ring[z] = 36'd0; rf[2].u.ring[z] = 36'd0; end
        for (z = 0; z < 512; z = z + 1) begin
            rf[0].u.dl_i[z] = 24'd0; rf[1].u.dl_i[z] = 24'd0; rf[2].u.dl_i[z] = 24'd0;
            rf[0].u.dl_q[z] = 24'd0; rf[1].u.dl_q[z] = 24'd0; rf[2].u.dl_q[z] = 24'd0;
        end
        repeat (10) @(posedge clk); rst = 0;
        for (c = 0; c < NCH; c = c + 1) begin
            wait (outs == E0 + STG * c);
            repeat (15 * P) @(posedge clk);
            if (c == 0) align <= 1;
            r_align[c] <= 1;
            @(posedge clk) begin align <= 0; r_align <= 0; end
        end
    end

    // rows: taken out of the row buffers as they come, by channel and hop
    reg [7:0] mrow [0:NCH*HOPS*903-1];
    reg [7:0] rrow [0:NCH*HOPS*903-1];
    reg [NCH*HOPS-1:0] mhave = 0, rhave = 0;
    integer k, ch, hp, rr;
    always @(posedge clk) begin
        pop <= 1'b0; r_pop <= 0;
        if (!rst && avail != 0 && !pop) begin
            ch = dut.obuf[{dut.rslot, 10'd902}]; hp = dut.obuf[{dut.rslot, 10'd1}];
            if (dut.obuf[{dut.rslot, 10'd0}] == 8'd1 && hp < HOPS && ch < NCH) begin
                for (k = 0; k < 902; k = k + 1) mrow[(ch * HOPS + hp) * 903 + k] = dut.obuf[{dut.rslot, k[9:0]}];
                mhave[ch * HOPS + hp] = 1'b1;
                $display("%0t multi row: channel %0d hop %0d (outs %0d, lost %0d)", $time, ch, hp, outs, lost);
            end
            pop <= 1'b1;
        end
    end
    generate for (g = 0; g < NCH; g = g + 1) begin : take
        integer kk, hh;
        always @(posedge clk) begin
            if (!rst && r_avail[g] != 0 && !r_pop[g]) begin
                hh = rf[g].u.obuf[{rf[g].u.rslot, 10'd1}];
                if (rf[g].u.obuf[{rf[g].u.rslot, 10'd0}] == 8'd1 && hh < HOPS) begin
                    for (kk = 0; kk < 902; kk = kk + 1) rrow[(g * HOPS + hh) * 903 + kk] = rf[g].u.obuf[{rf[g].u.rslot, kk[9:0]}];
                    rhave[g * HOPS + hh] = 1'b1;
                end
                r_pop[g] <= 1'b1;
            end
        end
    end endgenerate

    // channel 0's samples, in order
    reg [35:0] ms [0:4095], rs [0:4095];
    integer mn = 0, rn = 0;
    always @(posedge clk) begin
        if (m_valid && mn < 4096) begin ms[mn] = m_data; mn = mn + 1; end
        if (r_valid[0] && rn < 4096) begin rs[rn] = r_data[0]; rn = rn + 1; end
    end

    integer errors = 0, good, pk, pkv, bad;
    initial begin
        wait (mhave == {NCH*HOPS{1'b1}} && rhave == {NCH*HOPS{1'b1}});
        repeat (10) @(posedge clk);
        for (ch = 0; ch < NCH; ch = ch + 1) begin
            good = 0;
            for (hp = 0; hp < HOPS; hp = hp + 1) begin
                bad = 0;
                for (k = 0; k < 902; k = k + 1)
                    if (mrow[(ch * HOPS + hp) * 903 + k] !== rrow[(ch * HOPS + hp) * 903 + k]) begin
                        if (bad < 3) $display("ch %0d hop %0d byte %0d: multi %0d, ft8_chan %0d", ch, hp, k,
                                              mrow[(ch * HOPS + hp) * 903 + k], rrow[(ch * HOPS + hp) * 903 + k]);
                        bad = bad + 1;
                    end
                pk = 0; pkv = 0;
                for (k = 2; k < 902; k = k + 1) if (mrow[(ch * HOPS + hp) * 903 + k] >= pkv) begin pkv = mrow[(ch * HOPS + hp) * 903 + k]; pk = k; end
                $display("ch %0d hop %0d: %0d bytes differ; peak %0d at byte %0d", ch, hp, bad, pkv, pk);
                if (bad == 0) good = good + 1; else errors = errors + 1;
            end
        end
        for (k = 0; k < mn && k < rn; k = k + 1) if (ms[k] !== rs[k]) begin
            if (errors < 50) $display("channel sample %0d: multi %h, ft8_chan %h", k, ms[k], rs[k]);
            errors = errors + 1;
        end
        $display("channel 0 samples: %0d and %0d compared; lost %0d; rows made %0d", mn, rn, lost, rows);
        if (lost != 0) begin errors = errors + 1; $display("FAIL: rows lost"); end
`ifdef WIN_DDR
        $display("the other client: %0d reads (%0d beats), %0d writes, %0d wrong; store lost %0d", b_reads, b_beats, b_wrs, b_errs, s_lost);
        errors = errors + b_errs + s_lost;
        if (b_reads < 100) begin errors = errors + 1; $display("FAIL: the other client hardly ran"); end
`endif
        if (errors == 0) $display("PASS tb_ft8m"); else $display("FAILED tb_ft8m: %0d errors", errors);
        $finish;
    end
    initial begin #900_000_000; $display("FAILED tb_ft8m: timeout, have %b / %b, outs %0d, lost %0d", mhave, rhave, outs, lost); $finish; end
endmodule
