// Bridge v3, first station bitstream: I/Q pass-through and the SPI link.
//
// - The WM8782's I2S (PMOD0 T7, P8, P6) is synchronized and sent on to the
//   S3 (PMOD0 R8, T8, T6), re-timed by the system clock. The S3 cannot tell
//   the difference. The S3 has no other I/Q source: every design must keep
//   this pass-through.
// - The same stream is received (i2s_rx): frame count, frames per second
//   and the last left/right sample are readable over SPI (PMOD1).
// - LED0-LED5 (C13, A13, N16, N14, L14, L16): a wave the S3 asks for (0.30, led_wave.v: transmitting, decoding).
//   LED0/LED1 sit on DONE/READY: the configuration, then user IO (0.31).
// - PMOD0 T9 drives the Dock's WS2812: held low.
// - No SD recorder (dropped in 0.8: a card, if any, will sit on the S3's
//   board; rtl/sd_rec.v and its bench stay for later).
// - The configuration flash (flash_spi, 0.9): the S3 writes new bitstreams
//   into it over the SPI link; they start at the next reconfiguration.
`timescale 1ns/1ps
`default_nettype none
// The design's blocks come from build/cfg_<design>.v, read first (MODE-DESIGNS.md); the benches and a
// build without one get the band design
`ifndef CFG_KIND
`define CFG_KIND 1
`endif
`ifndef CFG_STATION_LCD
`define CFG_STATION_LCD 0
`endif
`ifndef CFG_TRACK
`define CFG_TRACK 1
`endif
`ifndef CFG_LDPC
`define CFG_LDPC 0
`endif
`ifndef CFG_OSD
`define CFG_OSD 0
`endif
`ifndef CFG_MONITOR
`define CFG_MONITOR 1
`endif
`ifndef CFG_FT8_NCH
`define CFG_FT8_NCH 1
`endif
`ifndef CFG_CHQ_AW
`define CFG_CHQ_AW 11
`endif
// CFG_NO_RING (0.27): no DDR3 and no I/Q ring (their pins left out too; the build drops their
// constraints): the room of a design without the monitor and the tracking slots, which read the ring.
// CFG_CHSTORE (0.28, the ft8 design): the DDR3 with the FT8 channels' samples (ch_store), no I/Q ring
`ifdef CFG_CHSTORE
`define BT_NO_IQRING
`endif
`ifdef CFG_NO_RING
`define BT_NO_IQRING
`endif
module bridge_top #(
    parameter integer CLK_HZ = 108_000_000,
    // the Dock's station display (tft_view): left out of the board build since 0.18, when the chip
    // filled up (the views live in the browser); the benches keep it (1)
    parameter integer STATION_LCD = `CFG_STATION_LCD,
    // the tracking slots (trk_chan, 0.18): out of a design that needs their room (0.23)
    parameter integer TRACK = `CFG_TRACK,
    // the LDPC (174,91) engine for the S3's FT8 decoder (ldpc_bp, 0.24)
    parameter integer LDPC = `CFG_LDPC,
    // the OSD engine for the same (osd_eng, 0.25)
    parameter integer OSD = `CFG_OSD,
    // the full-span monitor (mon_fft) and its view (mon_view: the S3's spectrum port, the display's
    // waterfall); a design that needs their room leaves them out (0.25)
    parameter integer MONITOR = `CFG_MONITOR,
    // the design's kind for the S3 (KIND, 0x5E; 0.23): 1 band, 2 ft8
    parameter integer KIND = `CFG_KIND,
    // the FT8 channels (0.27): 1 ft8_chan, 2-4 ft8_multi
    parameter integer FT8_NCH = `CFG_FT8_NCH
) (
    input  wire clk27,
    // PMOD0: from the WM8782, through H_IQ
    input  wire wm_bclk,        // T7
    input  wire wm_lrck,        // P8
    input  wire wm_data,        // P6
    // PMOD0: to the S3 (GPIO 4, 5, 6), through H_IQ and 330 Ohm
    output reg  s3_bclk,        // R8
    output reg  s3_lrck,        // T8
    output reg  s3_data,        // T6
    output wire ws2812,         // T9 (Dock RGB LED)
    // the core board's configuration flash (MSPI pins, user IO after configuration)
    output wire flash_cs_n,     // M9
    output wire flash_clk,      // L10
    output wire flash_mosi,     // R10 (the flash's SI)
    input  wire flash_miso,     // P10 (its SO)
    // PMOD1: SPI from the S3
    input  wire spi_sclk,       // P11
    input  wire spi_mosi,       // R11
    input  wire spi_cs_n,       // M15
    output wire spi_miso,       // J16
    // Dock LEDs (active low: the LED's anode is on 3V3)
    output wire led0_n,         // C13 (DONE until the design runs)
    output wire led1_n,         // A13 (READY until the design runs)
    output wire led2_n,         // N16
    output wire led3_n,         // N14
    output wire led4_n,         // L14
    output wire led5_n,         // L16
    // PMOD3: the station display (ST7789, write-only SPI)
    output wire lcd_sclk,       // B11
    output wire lcd_mosi,       // D11
    output wire lcd_rst_n,      // N7
    output wire lcd_dc,         // N8
    output wire lcd_cs_n,       // A11
    output wire lcd_bl,         // N6
`ifndef CFG_NO_RING
    // the core board's DDR3 (cst/bridge.cst)
    output wire [13:0] ddr_addr,
    output wire [2:0]  ddr_bank,
    output wire        ddr_cs,
    output wire        ddr_ras,
    output wire        ddr_cas,
    output wire        ddr_we,
    output wire        ddr_ck,
    output wire        ddr_ck_n,
    output wire        ddr_cke,
    output wire        ddr_odt,
    output wire        ddr_reset_n,
    output wire [1:0]  ddr_dm,
    inout  wire [15:0] ddr_dq,
    inout  wire [1:0]  ddr_dqs,
    inout  wire [1:0]  ddr_dqs_n,
`endif
    // the Dock's keys S1..S4 (bank 4, 1.5 V; low when pressed)
    input  wire [3:0] key_n     // T3, T2, D7, T10 (S1-S3, S0)
);
    wire clk, lock;
    pll108 u_pll (.clkin(clk27), .clkout(clk), .lock(lock));

    reg [3:0] rst_cnt = 4'd0;
    wire rst = ~rst_cnt[3];
    always @(posedge clk) if (!lock) rst_cnt <= 4'd0; else if (rst) rst_cnt <= rst_cnt + 4'd1;

    wire bclk_s, lrck_s, data_s;
    sync3 #(.W(3)) u_sync_i2s (.clk(clk), .d({wm_bclk, wm_lrck, wm_data}), .q({bclk_s, lrck_s, data_s}));
    wire sclk_s, mosi_s, cs_n_s;
    sync3 #(.W(2)) u_sync_spi (.clk(clk), .d({spi_sclk, spi_mosi}), .q({sclk_s, mosi_s}));
    sync3 #(.W(1), .INIT(1'b1)) u_sync_cs (.clk(clk), .d(spi_cs_n), .q(cs_n_s));

    /* verilator lint_off UNUSEDSIGNAL */
    wire [7:0] control, scratch;          // scratch: link test only; control: bit 0 swaps I and Q (0.15), bit 1 the monitor's common-mode canceller (0.26), bits 3:2 the LED row's wave (0.30: 0 off, 1 TX, 2 quick decode, 3 deep pass), the rest reserved
    /* verilator lint_on UNUSEDSIGNAL */

    // pass-through: all three lines take the same path, so their relative
    // timing is kept to within one system clock (9.3 ns at 108 MHz)
    always @(posedge clk) begin
        s3_bclk <= bclk_s;
        s3_lrck <= lrck_s;
        s3_data <= data_s;
    end

    // receiver and statistics
    wire [23:0] left, right;
    wire valid, bclk_rise;
    /* verilator lint_off UNUSEDSIGNAL */
    wire lrck_edge;                       // for the DSP blocks to come
    /* verilator lint_on UNUSEDSIGNAL */
    i2s_rx #(.BITS(24)) u_rx (
        .clk(clk), .rst(rst), .bclk_s(bclk_s), .lrck_s(lrck_s), .data_s(data_s),
        .left(left), .right(right), .valid(valid), .bclk_rise(bclk_rise), .lrck_edge(lrck_edge)
    );

    // I and Q as the DSP sees them (0.15): left/right, or swapped by control bit 0 (the radio's tap
    // can give a mirrored spectrum); the levels (last_l/last_r) stay per ADC channel
    wire        iq_swap = control[0];
    wire [23:0] in_i = iq_swap ? right : left;
    wire [23:0] in_q = iq_swap ? left : right;

    reg [31:0] frames;
    reg [23:0] frame_rate, rate_acc;
    reg [31:0] sec_cnt;
    reg [23:0] last_l, last_r;
    reg [15:0] bclk_seen;           // counts down after each bit clock edge
    always @(posedge clk) begin
        if (rst) begin
            frames <= 32'd0; frame_rate <= 24'd0; rate_acc <= 24'd0; sec_cnt <= 32'd0;
            last_l <= 24'd0; last_r <= 24'd0; bclk_seen <= 16'd0;
        end else begin
            if (valid) begin
                frames <= frames + 32'd1;
                last_l <= left;
                last_r <= right;
            end
            if (sec_cnt == CLK_HZ - 1) begin
                sec_cnt    <= 32'd0;
                frame_rate <= rate_acc + (valid ? 24'd1 : 24'd0);
                rate_acc   <= 24'd0;
            end else begin
                sec_cnt <= sec_cnt + 32'd1;
                if (valid) rate_acc <= rate_acc + 24'd1;
            end
            if (bclk_rise) bclk_seen <= 16'hFFFF;
            else if (bclk_seen != 16'd0) bclk_seen <= bclk_seen - 16'd1;
        end
    end

    wire [7:0] status = {3'd0, STATION_LCD == 0, lock, 1'b0, (frame_rate != 24'd0), (bclk_seen != 16'd0)};

    // the DDR3 (0.10): Gowin's controller (ddr_if); its own clock domain
    wire         d_clk, d_calib, d_lock, d_cmd_en, d_cmd_ready, d_wen, d_wend, d_wrdy, d_rvalid;
    wire [2:0]   d_cmd;
    wire [27:0]  d_addr;
    wire [127:0] d_wdata, d_rdata;
    wire [5:0]   d_burst;
`ifndef CFG_NO_RING
    ddr_if u_ddr (
        .clk27(clk27), .rst_n(lock), .clk_out(d_clk), .calib(d_calib), .pll_lock(d_lock),
        .cmd_en(d_cmd_en), .cmd(d_cmd), .addr(d_addr), .cmd_ready(d_cmd_ready),
        .wr_data(d_wdata), .wr_data_en(d_wen), .wr_data_end(d_wend), .wr_data_rdy(d_wrdy),
        .rd_data(d_rdata), .rd_data_valid(d_rvalid), .burst_number(d_burst),
        .ddr_addr(ddr_addr), .ddr_bank(ddr_bank), .ddr_cs(ddr_cs), .ddr_ras(ddr_ras), .ddr_cas(ddr_cas),
        .ddr_we(ddr_we), .ddr_ck(ddr_ck), .ddr_ck_n(ddr_ck_n), .ddr_cke(ddr_cke), .ddr_odt(ddr_odt),
        .ddr_reset_n(ddr_reset_n), .ddr_dm(ddr_dm), .ddr_dq(ddr_dq), .ddr_dqs(ddr_dqs), .ddr_dqs_n(ddr_dqs_n)
    );
`else
    assign d_clk = 1'b0; assign d_calib = 1'b0; assign d_lock = 1'b0;
`endif
    reg [2:0] d_rst_s = 3'b111;                     // the system reset, into the DDR3's clock domain
    always @(posedge d_clk) d_rst_s <= {d_rst_s[1:0], rst};
    // the I/Q ring (0.11): the last 60 s of frames in the DDR3, read by the S3
    reg         fr_tog;                             // a frame for the ring: {its number, I, Q}, held until the next
    reg  [79:0] fr_data;
    always @(posedge clk) if (rst) fr_tog <= 1'b0; else if (valid) begin fr_tog <= ~fr_tog; fr_data <= {frames, in_i, in_q}; end
    wire          ring_pub_tog, ring_running, ring_done_tog, ring_rd_tog, ring_off;
    wire [31:0]   r_head, r_f0;
    wire [15:0]   r_lost;
    wire [2047:0] ring_rbuf;
    wire [21:0]   ring_rd_beat;
    wire [7:0]    ring_ptr;
    wire          ring_stream, ring_cons_tog, r_under;
    wire [2:0]    ring_region;
    // the tracking slots (0.18): narrow channels for the S3 to follow signals, into their DDR3 rings
    wire [3:0]    trk_en;
    wire          trk_tog, trk_ack;
    wire [7:0]    trk_dec;
    wire [7:0]    trk_gain;
    wire [127:0]  trk_nco, trk_head, trk_data;
    wire [21:0]   trk_addr;
    generate if (TRACK != 0) begin : g_trk
        trk_chan u_trk (
            .clk(clk), .rst(rst), .in_valid(valid), .in_i(in_i), .in_q(in_q),
            .en(trk_en), .dec(trk_dec), .gain(trk_gain), .nco(trk_nco),
            .beat_tog(trk_tog), .beat_data(trk_data), .beat_addr(trk_addr), .beat_ack(trk_ack), .head(trk_head)
        );
    end else begin : g_no_trk
        assign trk_tog = 1'b0;
        assign trk_data = 128'd0;
        assign trk_addr = 22'd0;
        assign trk_head = 128'd0;
    end endgenerate
    // what this design has, for the S3 (CAPS, 0x4F; 0.23): bit 0 the full-span monitor, 1 the tracking
    // slots, 2 the FT8 channel, 3 the station display, 4 the I/Q ring in the DDR3, 5 the LDPC engine (0.24),
    // 6 the OSD engine (0.25), 7 the monitor's common-mode canceller (0.26)
`ifdef BT_NO_IQRING
    localparam RING = 1'b0;
`else
    localparam RING = 1'b1;
`endif
    wire [7:0] caps = {MONITOR != 0, OSD != 0, LDPC != 0, RING, STATION_LCD != 0, 1'b1, TRACK != 0, MONITOR != 0};
    wire        os_we, os_sel, os_start, os_ref, os_busy, os_full;
    wire [7:0]  os_addr, os_data, os_rdata;
    wire [1:0]  os_depth;
    wire [6:0]  os_pairs;
    wire [15:0] os_best;
    wire [4:0]  os_rbyte;
    generate if (OSD != 0) begin : g_osd
        osd_eng u_osd (.clk(clk), .rst(rst), .in_we(os_we), .in_sel(os_sel), .in_addr(os_addr), .in_data(os_data),
            .start(os_start), .depth(os_depth), .pairs(os_pairs), .use_ref(os_ref), .busy(os_busy), .full(os_full),
            .best(os_best), .rd_byte(os_rbyte), .rd_data(os_rdata));
    end else begin : g_no_osd
        assign os_busy = 1'b0; assign os_full = 1'b0; assign os_best = 16'd0; assign os_rdata = 8'd0;
    end endgenerate
    // the LDPC engine (0.24): the S3 writes a candidate's LLRs and reads whether they decode
    wire        ld_we, ld_start, ld_early, ld_busy, ld_ok;
    wire [7:0]  ld_addr, ld_rdata;
    wire [5:0]  ld_data, ld_iter, ld_iters;
    wire [4:0]  ld_rbyte;
    generate if (LDPC != 0) begin : g_ldpc
        ldpc_bp u_ldpc (.clk(clk), .rst(rst), .llr_we(ld_we), .llr_addr(ld_addr), .llr_data(ld_data),
            .start(ld_start), .max_iter(ld_iter), .early(ld_early), .busy(ld_busy), .ok(ld_ok), .iters(ld_iters),
            .rd_byte(ld_rbyte), .rd_data(ld_rdata));
    end else begin : g_no_ldpc
        assign ld_busy = 1'b0; assign ld_ok = 1'b0; assign ld_iters = 6'd0; assign ld_rdata = 8'd0;
    end endgenerate
    wire        mon_m_tog, mon_m_valid, mon_m_done, mon_we, mon_frame_tog;   // the monitor's ring reads (below)
    wire [21:0] mon_m_beat;
    wire [2:0]  ring_arb;
    wire [13:0] mon_status;
    wire        mon_ptr_we, mon_port_next;     // the S3's spectrum reads (MON_PTR, port 3)
    wire [11:0] mon_ptr_val, mon_ptr;
    wire [7:0]  mon_port_data;
`ifndef BT_NO_IQRING
    iq_ring u_ring (
        .clk(d_clk), .rst(d_rst_s[2]), .calib(d_calib), .enable(!ring_off),
        .fr_tog(fr_tog), .fr_data(fr_data), .rd_tog(ring_rd_tog), .rd_beat(ring_rd_beat),
        .rd_stream(ring_stream), .cons_tog(ring_cons_tog), .under(r_under), .rd_region(ring_region),
        .s_tog(trk_tog), .s_data(trk_data), .s_addr(trk_addr), .s_ack(trk_ack),
        .cmd_ready(d_cmd_ready), .cmd(d_cmd), .cmd_en(d_cmd_en), .addr(d_addr),
        .wr_data_rdy(d_wrdy), .wr_data(d_wdata), .wr_data_en(d_wen), .wr_data_end(d_wend),
        .rd_data(d_rdata), .rd_data_valid(d_rvalid), .burst_number(d_burst),
        .pub_tog(ring_pub_tog), .head(r_head), .f0(r_f0), .running(ring_running), .lost(r_lost),
        .rd_done_tog(ring_done_tog), .rbuf(ring_rbuf),
        .m_tog(mon_m_tog), .m_beat(mon_m_beat), .m_valid(mon_m_valid), .m_done(mon_m_done), .arb(ring_arb)
    );
`else
    assign ring_pub_tog = 1'b0; assign ring_running = 1'b0; assign ring_done_tog = 1'b0; assign r_under = 1'b0;
    assign r_head = 32'd0; assign r_f0 = 32'd0; assign r_lost = 16'd0; assign ring_rbuf = 2048'd0;
    assign trk_ack = 1'b0; assign mon_m_valid = 1'b0; assign mon_m_done = 1'b0; assign ring_arb = 3'd0;
`ifndef CFG_CHSTORE
    assign d_cmd_en = 1'b0; assign d_cmd = 3'd0; assign d_addr = 28'd0; assign d_wen = 1'b0; assign d_wend = 1'b0; assign d_wdata = 128'd0;
    assign d_burst = 6'd0;
`endif
`endif
    // the full-span monitor (0.13): a 4096-point FFT every 2048 frames, out of the ring
    wire [11:0] mon_addr;
    wire [7:0]  mon_level;
    /* verilator lint_off UNUSEDSIGNAL */
    wire [15:0] mon_frames;
    /* verilator lint_on UNUSEDSIGNAL */
    // the common-mode canceller (control bit 1, 0.26), into the DDR3's clock
    reg [1:0] cmc_s;
    always @(posedge d_clk) cmc_s <= {cmc_s[0], control[1]};
    generate if (MONITOR != 0) begin : g_mon
        mon_fft u_mon (
            .clk(d_clk), .rst(d_rst_s[2]), .enable(1'b1), .cmc_en(cmc_s[1]), .running(ring_running), .head(r_head), .f0(r_f0),
            .m_tog(mon_m_tog), .m_beat(mon_m_beat), .m_valid(mon_m_valid), .m_data(d_rdata), .m_done(mon_m_done),
            .o_we(mon_we), .o_addr(mon_addr), .o_level(mon_level), .frame_tog(mon_frame_tog), .frames(mon_frames), .status(mon_status)
        );
    end else begin : g_no_mon                  // no ring reads asked; nothing out
        assign mon_m_tog = 1'b0; assign mon_m_beat = 22'd0; assign mon_we = 1'b0; assign mon_addr = 12'd0;
        assign mon_level = 8'd0; assign mon_frame_tog = 1'b0; assign mon_frames = 16'd0; assign mon_status = 14'd0;
    end endgenerate
    // back into the system clock: the flags synchronized, the state copied on each update
    reg [2:0]  dcal_s, dlock_s, rpub_s, rdone_s, runder_s;
    reg [31:0] ring_head, ring_f0;
    reg [15:0] ring_lost;
    reg        ring_run;
    reg [7:0]  ring_reads;
    reg [32:0] mon_s1, mon_s2;           // MON_STAT: two flops (a status view: a stall reads steady)
    always @(posedge clk) begin
        mon_s1 <= {mon_frames, mon_status, ring_arb}; mon_s2 <= mon_s1;
        dcal_s <= {dcal_s[1:0], d_calib}; dlock_s <= {dlock_s[1:0], d_lock}; runder_s <= {runder_s[1:0], r_under};
        rpub_s <= {rpub_s[1:0], ring_pub_tog}; rdone_s <= {rdone_s[1:0], ring_done_tog};
        if (rpub_s[2] ^ rpub_s[1]) begin ring_head <= r_head; ring_f0 <= r_f0; ring_lost <= r_lost; ring_run <= ring_running; end
        if (rst) ring_reads <= 8'd0;
        else if (rdone_s[2] ^ rdone_s[1]) ring_reads <= ring_reads + 8'd1;
    end
    wire ring_rd_pend = ring_rd_tog ^ rdone_s[2];
    // the read buffer's byte at ring_ptr, in two registered steps (timing): the beat, then the byte;
    // the SPI port loads a byte 5 clocks after moving the pointer, so 2 clocks of latency fit
    // (the beat from 16: a 2-clock path in bridge.sdc, 0.18; since 0.17 the port moves at bit 4 of a
    // byte and its next byte is wanted at the byte's end, ~40 clocks later)
    reg [127:0] ring_beat_r;
    reg [7:0]   ring_byte;
    always @(posedge clk) begin
        ring_beat_r <= ring_rbuf[{ring_ptr[7:4], 7'b0} +: 128];
        ring_byte   <= ring_beat_r[{ring_ptr[3:0], 3'b000} +: 8];
    end

    // the configuration flash: the S3 writes new bitstreams into it (POST /fpga-ota)
    wire        fl_erase, fl_prog, fl_read, fl_id_cmd, fl_rewind, fl_we, fl_next, fl_busy, fl_err, fl_done;
    wire [23:0] fl_addr, fl_id;
    wire [7:0]  fl_wd, fl_rdata, fl_sr;
    flash_spi #(.CLK_HZ(CLK_HZ)) u_flash (
        .clk(clk), .rst(rst), .erase(fl_erase), .prog(fl_prog), .read(fl_read), .id_cmd(fl_id_cmd),
        .rewind(fl_rewind), .addr(fl_addr), .we(fl_we), .wd(fl_wd), .next(fl_next), .rdata(fl_rdata),
        .busy(fl_busy), .err(fl_err), .done(fl_done), .sr(fl_sr), .id(fl_id),
        .f_cs_n(flash_cs_n), .f_clk(flash_clk), .f_mosi(flash_mosi), .f_miso(flash_miso)
    );

    // the station display: its waterfall from the monitor's spectra (mon_view, wf_core's interface)
    wire [7:0]  wf_ctrl, wf_gain, wf_rows, wf_row_addr, wf_row_idx;
    wire [2:0]  wf_zoom, wf_avg;
    wire [15:0] wf_floor, wf_floor_est;
    wire [31:0] wf_nco;
    wire        wf_reinit, wf_row_ready;
    /* verilator lint_off UNUSEDSIGNAL */
    wire [7:0]  lcd_lines;
    /* verilator lint_on UNUSEDSIGNAL */
    wire [5:0]  txt_top, txt_bot;
    wire        txt_off, txt_land, twe;
    wire [11:0] twa;
    wire [15:0] twd;
    generate if (MONITOR != 0) begin : g_mview
        mon_view u_wf (
            .clk(clk), .rst(rst), .wclk(d_clk), .s_we(mon_we), .s_addr(mon_addr), .s_level(mon_level), .frame_tog(mon_frame_tog),
            .nco_inc(wf_nco), .zoom(wf_zoom), .avg_log(wf_avg), .manual_floor(wf_ctrl[2]), .floor_l(wf_floor),
            .gain_q4(wf_gain), .row_ready(wf_row_ready), .floor_est(wf_floor_est), .rows(wf_rows),
            .row_addr(wf_row_addr), .row_idx(wf_row_idx),
            .ptr_we(mon_ptr_we), .ptr_val(mon_ptr_val), .ptr_next(mon_port_next), .ptr(mon_ptr), .port_byte(mon_port_data)
        );
    end else begin : g_no_mview
        assign wf_row_ready = 1'b0; assign wf_floor_est = 16'd0; assign wf_rows = 8'd0; assign wf_row_idx = 8'd0;
        assign mon_ptr = 12'd0; assign mon_port_data = 8'd0;
    end endgenerate
    wire [5:0]  lcd_drv;        // the driver's SCL, SDA, RST, DC, CS, BL
    generate if (STATION_LCD != 0) begin : g_lcd
        tft_view #(.CLK_HZ(CLK_HZ)) u_lcd (
            .clk(clk), .rst(rst), .enable(wf_ctrl[0]), .flip(wf_ctrl[1]), .slow(wf_ctrl[5:3]), .wf_off(txt_off), .land(txt_land),
            .reinit(wf_reinit), .top_rows(txt_top), .bot_rows(txt_bot),
            .row_ready(wf_row_ready), .row_addr(wf_row_addr), .row_idx(wf_row_idx),
            .twe(twe), .twa(twa), .twd(twd),
            .lcd_sclk(lcd_drv[0]), .lcd_mosi(lcd_drv[1]), .lcd_rst_n(lcd_drv[2]), .lcd_dc(lcd_drv[3]),
            .lcd_cs_n(lcd_drv[4]), .lcd_bl(lcd_drv[5]), .lines(lcd_lines)
        );
    end else begin : g_no_lcd
        // the panel held idle: deselected, in reset, backlight off (mon_view's row side then drives nothing)
        assign lcd_drv = 6'b010000;
        assign wf_row_addr = 8'd0;
        assign lcd_lines = 8'd0;
    end endgenerate

    // the Dock's keys: synchronized, sampled every 8 ms (two equal samples: debounced), presses counted
    reg  [3:0]  key_s1, key_s2, key_a, key_held;
    localparam [19:0] KEY_DIV = CLK_HZ / 125 - 1;
    reg  [19:0] key_div;
    reg  [7:0]  key_count;
    integer     kk;
    always @(posedge clk) begin
        key_s1 <= ~key_n; key_s2 <= key_s1;
        if (rst) begin key_div <= 20'd0; key_a <= 4'd0; key_held <= 4'd0; key_count <= 8'd0; end
        else if (key_div == KEY_DIV) begin
            key_div <= 20'd0;
            key_a <= key_s2;
            for (kk = 0; kk < 4; kk = kk + 1)
                if (key_a[kk] == key_s2[kk] && key_held[kk] != key_s2[kk]) begin
                    key_held[kk] <= key_s2[kk];
                    if (key_s2[kk]) key_count[2*kk +: 2] <= key_count[2*kk +: 2] + 2'd1;
                end
        end else key_div <= key_div + 20'd1;
    end
    // WF_CTRL bit 6: the display's pins blink their own count instead (SCL 1, SDA 2, RST 3, DC 4, CS 5, BL 6;
    // 200 ms on, 200 ms off, a 4 s cycle): the module's backlight wire moved from pin to pin finds each one
    localparam [16:0] PT_DIV = CLK_HZ / 1000 - 1;
    reg  [16:0] pt_div;
    reg  [11:0] pt_ms;
    reg  [8:0]  pt_in;              // ms within the 400 ms blink
    reg  [3:0]  pt_n;               // the blink number
    reg  [5:0]  pt_out;
    integer     pk;
    always @(posedge clk) begin
        if (pt_div == PT_DIV) begin
            pt_div <= 17'd0;
            if (pt_ms == 12'd3999) begin pt_ms <= 12'd0; pt_in <= 9'd0; pt_n <= 4'd0; end
            else begin
                pt_ms <= pt_ms + 12'd1;
                if (pt_in == 9'd399) begin pt_in <= 9'd0; pt_n <= pt_n + 4'd1; end
                else pt_in <= pt_in + 9'd1;
            end
        end else pt_div <= pt_div + 17'd1;
        for (pk = 0; pk < 6; pk = pk + 1) pt_out[pk] <= ({28'd0, pt_n} < pk + 1) && (pt_in < 9'd200);
    end
    wire [5:0] lcd_pins = wf_ctrl[6] ? pt_out : lcd_drv;
    assign lcd_sclk = lcd_pins[0];
    assign lcd_mosi = lcd_pins[1];
    assign lcd_rst_n = lcd_pins[2];
    assign lcd_dc = lcd_pins[3];
    assign lcd_cs_n = lcd_pins[4];
    assign lcd_bl = lcd_pins[5];

    // the FT8 channel: ft8_lib's spectrogram of the sub-band, for the S3's decoder
    wire [7:0]  ft8_ctrl, ft8_ofs, ft8_port_data, ft8_lost, ft8_epoch, ft8_rows;
    wire [31:0] ft8_nco;
    wire [2:0]  ft8_avail;
    wire        ft8_align, ft8_pop, ft8_rewind, ft8_port_next;
    wire        ch_valid, iq_enable, iq_flush, iq_port_next;
    wire [35:0] ch_data;
    wire [7:0]  iq_port_data, iq_lost;
    wire [11:0] iq_level;
    wire [3:1]  ft8_en;
    wire [95:0] ft8_nco_x;
`ifdef CFG_CHSTORE
    localparam integer WIN_DDR = 1;
`else
    localparam integer WIN_DDR = 0;
`endif
    // ft8_multi's instants for the store and its windows back (WIN_DDR, 0.28)
    wire        ft_inst_tog, ft_win_tog;
    wire [36*FT8_NCH-1:0] ft_inst_data;
    wire [17:0] ft_inst_num, ft_win_start;
    wire [1:0]  ft_win_ch;
    wire [4:0]  ft_wcnt_g, ft_ccnt_g;
    wire [8:0]  ft_wb_ra;
    wire [35:0] ft_wb_rd;
    generate if (FT8_NCH > 1) begin : g_ft8m
        // the ft8 design (0.27): more channels from one set of arithmetic; rows carry their channel
        ft8_multi #(.NCH(FT8_NCH), .WIN_DDR(WIN_DDR)) u_ft8 (
            .clk(clk), .rst(rst), .in_valid(valid), .in_i(in_i), .in_q(in_q),
            .enable({ft8_en[FT8_NCH-1:1], ft8_ctrl[0]}), .nco_inc({ft8_nco_x[32*(FT8_NCH-1)-1:0], ft8_nco}), .ofs(ft8_ofs),
            .align(ft8_align), .pop(ft8_pop), .rewind(ft8_rewind),
            .port_next(ft8_port_next), .port_data(ft8_port_data),
            .avail(ft8_avail), .lost(ft8_lost), .epoch(ft8_epoch), .rows_made(ft8_rows),
            .ch_valid(ch_valid), .ch_data(ch_data),
            .inst_tog(ft_inst_tog), .inst_data(ft_inst_data), .inst_num(ft_inst_num),
            .win_tog(ft_win_tog), .win_start(ft_win_start), .win_ch(ft_win_ch), .win_wcnt_g(ft_wcnt_g),
            .win_ccnt_g(ft_ccnt_g), .wb_ra(ft_wb_ra), .wb_rd(ft_wb_rd)
        );
    end else begin : g_ft8
        assign ft_inst_tog = 1'b0; assign ft_inst_data = {36*FT8_NCH{1'b0}}; assign ft_inst_num = 18'd0;
        assign ft_win_tog = 1'b0; assign ft_win_start = 18'd0; assign ft_win_ch = 2'd0; assign ft_ccnt_g = 5'd0;
        assign ft_wb_ra = 9'd0;
        ft8_chan u_ft8 (
            .clk(clk), .rst(rst), .in_valid(valid), .in_i(in_i), .in_q(in_q),
            .enable(ft8_ctrl[0]), .nco_inc(ft8_nco), .ofs(ft8_ofs),
            .align(ft8_align), .pop(ft8_pop), .rewind(ft8_rewind),
            .port_next(ft8_port_next), .port_data(ft8_port_data),
            .avail(ft8_avail), .lost(ft8_lost), .epoch(ft8_epoch), .rows_made(ft8_rows),
            .ch_valid(ch_valid), .ch_data(ch_data)
        );
    end endgenerate
    // its channel samples, queued for the S3
    // the FT8 channel's samples for the S3: 2048 (640 ms), 1024 in the ft8 design (block RAM; the S3
    // empties it every 20 ms)
    wire [`CFG_CHQ_AW:0] chq_level;
    assign iq_level = {{(11 - `CFG_CHQ_AW){1'b0}}, chq_level};
    ch_fifo #(.AW(`CFG_CHQ_AW)) u_chq (
        .clk(clk), .rst(rst), .enable(iq_enable), .flush(iq_flush), .in_valid(ch_valid), .in_data(ch_data),
        .port_next(iq_port_next), .port_data(iq_port_data), .level(chq_level), .lost(iq_lost)
    );
    // the demodulator and the S3's reader of the DDR3 (dm_link, 0.29), from spi_regs
    wire         dm_go, dm_obuf, dm_busy, rd_start, rd_next, rd_under, rd_ready;
    wire [31:0]  dm_step, dm_ph0;
    wire [12:0]  dm_ys;
    wire [17:0]  dm_win;
    wire [1:0]   dm_ch;
    wire [51:0]  dm_best, dm_tot;
    wire [4:0]   dm_bi, rd_w;
    wire [3:0]   dm_bd;
    wire [23:0]  rd_beat;
    wire [7:0]   rd_byte;
    wire [95:0]  cs_dbg;                  // (debugging) the store's and its arbiters' state
`ifdef CFG_CHSTORE
    localparam DM_PRESENT = 1'b1;
    // the channels' samples into the DDR3 (ch_store, 0.28; three channels: FT8_NCH 3), and the store's
    // client port shared (ch_arb) by ft8_multi's windows (ch_win) and dm_link (the demodulator and the
    // S3's reader, 0.29)
    /* verilator lint_off UNUSEDSIGNAL */
    wire         s_rq, s_wr, s_ack, s_pull, s_rv;
    wire [23:0]  s_beat;
    wire [5:0]   s_len;
    wire [127:0] s_rd;
    wire         a_rq, a_ack, a_rv;
    wire [23:0]  a_beat;
    wire [5:0]   a_len;
    wire         b_rq, b_wr, b_ack, b_pull, b_rv;
    wire [23:0]  b_beat;
    wire [5:0]   b_len;
    wire [127:0] b_wd;
    wire         cs_pub;
    wire [63:0]  st_dbg;
    wire [15:0]  arbo_dbg, arbi_dbg;
    wire [31:0]  cs_head;
    wire [15:0]  cs_lost;
    /* verilator lint_on UNUSEDSIGNAL */
    ch_store u_store (
        .clk(d_clk), .rst(d_rst_s[2]), .calib(d_calib), .in_tog(ft_inst_tog), .in_data(ft_inst_data[107:0]),
        .in_inst(ft_inst_num),
        .c_rq(s_rq), .c_wr(s_wr), .c_beat(s_beat), .c_len(s_len), .c_ack(s_ack), .c_pull(s_pull), .c_wd(b_wd),
        .c_rv(s_rv), .c_rd(s_rd),
        .cmd_ready(d_cmd_ready), .cmd(d_cmd), .cmd_en(d_cmd_en), .addr(d_addr),
        .wr_data_rdy(d_wrdy), .wr_data(d_wdata), .wr_data_en(d_wen), .wr_data_end(d_wend),
        .rd_data(d_rdata), .rd_data_valid(d_rvalid), .burst_number(d_burst),
        .pub_tog(cs_pub), .head(cs_head), .lost(cs_lost), .dbg(st_dbg)
    );
    ch_arb u_arb (
        .clk(d_clk), .rst(d_rst_s[2]),
        .a_rq(a_rq), .a_beat(a_beat), .a_len(a_len), .a_ack(a_ack), .a_rv(a_rv),
        .b_rq(b_rq), .b_wr(b_wr), .b_beat(b_beat), .b_len(b_len), .b_ack(b_ack), .b_pull(b_pull), .b_rv(b_rv),
        .c_rq(s_rq), .c_wr(s_wr), .c_beat(s_beat), .c_len(s_len), .c_ack(s_ack), .c_pull(s_pull), .c_rv(s_rv),
        .dbg(arbo_dbg)
    );
    ch_win u_win (
        .clk(clk), .ra(ft_wb_ra), .rd(ft_wb_rd), .w_tog(ft_win_tog), .w_start(ft_win_start), .w_ch(ft_win_ch),
        .ccnt_g(ft_ccnt_g), .wcnt_g(ft_wcnt_g), .dclk(d_clk), .drst(d_rst_s[2]),
        .c_rq(a_rq), .c_beat(a_beat), .c_len(a_len), .c_ack(a_ack), .c_rv(a_rv), .c_rd(s_rd)
    );
    dm_link u_dml (
        .clk(clk), .rst(rst), .go(dm_go), .step(dm_step), .ph0(dm_ph0), .ys(dm_ys), .win(dm_win), .ch(dm_ch),
        .obuf(dm_obuf), .busy(dm_busy), .best(dm_best), .tot(dm_tot), .bi(dm_bi), .bd(dm_bd),
        .rd_start(rd_start), .rd_beat(rd_beat), .rd_w(rd_w), .rd_next(rd_next), .rd_byte(rd_byte),
        .rd_under(rd_under), .rd_ready(rd_ready),
        .dclk(d_clk), .drst(d_rst_s[2]),
        .c_rq(b_rq), .c_wr(b_wr), .c_beat(b_beat), .c_len(b_len), .c_ack(b_ack), .c_pull(b_pull), .c_wd(b_wd),
        .c_rv(b_rv), .c_rd(s_rd), .arb_dbg(arbi_dbg)
    );
    assign cs_dbg = {st_dbg, arbo_dbg, arbi_dbg};
`else
    localparam DM_PRESENT = 1'b0;
    assign ft_wcnt_g = 5'd0; assign ft_wb_rd = 36'd0;
    assign dm_busy = 1'b0; assign dm_best = 52'd0; assign dm_tot = 52'd0; assign dm_bi = 5'd0; assign dm_bd = 4'd0;
    assign cs_dbg = 96'd0;
    assign rd_byte = 8'd0; assign rd_under = 1'b0; assign rd_ready = 1'b0;
`endif

    reg miso_r;
    wire miso_w;
    spi_regs u_spi (
        .clk(clk), .rst(rst), .sclk_s(sclk_s), .mosi_s(mosi_s), .cs_n_s(cs_n_s), .miso(miso_w),
        .frames(frames), .frame_rate(frame_rate), .last_left(last_l), .last_right(last_r),
        .status(status), .caps(caps), .kind(KIND[7:0]),
        .ld_we(ld_we), .ld_addr(ld_addr), .ld_data(ld_data), .ld_start(ld_start), .ld_iter(ld_iter), .ld_early(ld_early),
        .ld_busy(ld_busy), .ld_ok(ld_ok), .ld_iters(ld_iters), .ld_rbyte(ld_rbyte), .ld_rdata(ld_rdata),
        .os_we(os_we), .os_sel(os_sel), .os_addr(os_addr), .os_data(os_data), .os_start(os_start), .os_depth(os_depth),
        .os_pairs(os_pairs), .os_ref(os_ref), .os_busy(os_busy), .os_full(os_full), .os_best(os_best),
        .os_rbyte(os_rbyte), .os_rdata(os_rdata),
        .dm_go(dm_go), .dm_step(dm_step), .dm_ph0(dm_ph0), .dm_ys(dm_ys), .dm_win(dm_win), .dm_ch(dm_ch), .dm_obuf(dm_obuf),
        .dm_present(DM_PRESENT), .dm_busy(dm_busy), .dm_best(dm_best), .dm_tot(dm_tot), .dm_bi(dm_bi), .dm_bd(dm_bd), .cs_dbg(cs_dbg),
        .rd_start(rd_start), .rd_beat(rd_beat), .rd_w(rd_w), .rd_next(rd_next), .rd_byte(rd_byte), .rd_under(rd_under),
        .rd_ready(rd_ready), .inst_now(ft_inst_num),
        .fl_state({5'd0, fl_done, fl_err, fl_busy}), .fl_sr(fl_sr), .fl_id(fl_id), .fl_rdata(fl_rdata), .fl_next(fl_next),
        .ring_state({ring_run, dlock_s[2], ring_rd_pend, dcal_s[2]}), .ring_reads(ring_reads), .ring_head(ring_head),
        .ring_f0(ring_f0), .ring_lost(ring_lost), .mon_stat(mon_s2), .mon_ptr_we(mon_ptr_we), .mon_ptr_val(mon_ptr_val),
        .mon_port_next(mon_port_next), .mon_ptr(mon_ptr), .mon_port_data(mon_port_data), .ring_byte(ring_byte), .ring_ptr(ring_ptr),
        .ring_rd_tog(ring_rd_tog), .ring_rd_beat(ring_rd_beat), .ring_off(ring_off),
        .ring_under(runder_s[2]), .ring_stream(ring_stream), .ring_cons_tog(ring_cons_tog),
        .trk_en(trk_en), .trk_dec(trk_dec), .trk_gain(trk_gain), .trk_nco(trk_nco), .trk_head(trk_head), .ring_region(ring_region),
        .wf_floor_est(wf_floor_est), .wf_rows(wf_rows), .wf_ctrl(wf_ctrl), .wf_reinit(wf_reinit),
        .wf_zoom(wf_zoom), .wf_avg(wf_avg), .wf_gain(wf_gain), .wf_floor(wf_floor), .wf_nco(wf_nco),
        .ft8_port_data(ft8_port_data), .ft8_port_next(ft8_port_next), .ft8_avail(ft8_avail), .ft8_lost(ft8_lost),
        .ft8_epoch(ft8_epoch), .ft8_rows(ft8_rows), .ft8_ctrl(ft8_ctrl), .ft8_align(ft8_align), .ft8_pop(ft8_pop),
        .ft8_rewind(ft8_rewind), .ft8_ofs(ft8_ofs), .ft8_nco(ft8_nco),
        .ft8_en(ft8_en), .ft8_nco_x(ft8_nco_x), .ft8_nch(FT8_NCH[2:0] - 3'd1),
        .iq_port_data(iq_port_data), .iq_port_next(iq_port_next), .iq_level(iq_level), .iq_lost(iq_lost),
        .iq_enable(iq_enable), .iq_flush(iq_flush),
        .keys_held(key_held), .key_count(key_count), .txt_top(txt_top), .txt_bot(txt_bot), .txt_off(txt_off), .txt_land(txt_land),
        .twe(twe), .twa(twa), .twd(twd),
        .control(control), .scratch(scratch),
        .fl_erase(fl_erase), .fl_prog(fl_prog), .fl_read(fl_read), .fl_id_cmd(fl_id_cmd), .fl_rewind(fl_rewind),
        .fl_addr(fl_addr), .fl_we(fl_we), .fl_wd(fl_wd)
    );
    always @(posedge clk) miso_r <= miso_w;
    assign spi_miso = miso_r;

    assign ws2812 = 1'b0;
    // the LED row: the S3's CONTROL bits 3:2 (0.30): off, transmitting, the quick decode, the deep pass
    led_wave u_leds (.clk(clk), .mode(control[3:2]), .led_n({led5_n, led4_n, led3_n, led2_n, led1_n, led0_n}));
endmodule
`default_nettype wire
