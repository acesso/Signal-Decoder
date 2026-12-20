// SPI slave (mode 0, MSB first, CS active low) with a byte-wide register
// file. The S3 is the master. The lines are oversampled with the system
// clock (SCLK up to clk/8).
//
// Transaction: the first byte is the address, bit 7 set for a write. Then
// data bytes follow, the address incrementing after each one. On a read,
// MISO carries register[addr] during the second byte, register[addr+1]
// during the third, and so on.
//
// Read values come from `snap`, a copy of the live registers taken when CS
// goes low, so multi-byte values (counters, samples) are always coherent.
//
// Addresses 0x12-0x26 reach the configuration flash (flash_spi): FL_DATA
// (0x23) streams through its 256-byte page buffer, reads and writes alike,
// and the address stays put, so any port selection by other users of the
// link does not matter.
// Addresses 0x40-0x4C set up the station display's waterfall (wf_core).
// Addresses 0x50-0x5F run the FT8 channel (ft8_chan), or channels (ft8_multi, 0.27: CTRL below).
// Addresses 0x60 and up are a read port (PORT_SEL, 0x5F: 1 the FT8 rows, 2
// the FT8 channel's samples): each byte read there is the next byte of the
// buffer, in as many transactions as needed. A byte counts as read once it has gone out
// on MISO, so the prefetch at the end of a transaction loses nothing.
// Writes there fill the display's text plane instead: two bytes a cell
// (high byte first) at TXT_PTR (0x3E-0x3F), which then moves on; the
// address does not move, so a transaction can carry any number of cells.
// TXT_PTR 0x800-0x9FF reaches the S3's own glyphs (codes 128-255, 3 words
// each at 0x800 + 4 * (code - 128)); 0xA00-0xA7F each text row's two own
// colours (RGB565, row * 2 + 0 for palette code 14, + 1 for code 15).
//
// Register map (version 0.13): see doc/plans/bridge-v3/DESIGN.md. Multi-byte
// values are big-endian (the lowest address holds the top byte).
`timescale 1ns/1ps
`default_nettype none
module spi_regs (
    input  wire        clk,
    input  wire        rst,
    input  wire        sclk_s,          // synchronized
    input  wire        mosi_s,
    input  wire        cs_n_s,
    output reg         miso,
    // live values
    input  wire [31:0] frames,          // I2S frames received since reset
    input  wire [23:0] frame_rate,      // frames in the last second
    input  wire [23:0] last_left,
    input  wire [23:0] last_right,
    input  wire [7:0]  status,
    input  wire [7:0]  caps,                 // 0.23: CAPS (0x4F), what the design has (bridge_top)
    input  wire [7:0]  kind,                 // 0.23: KIND (0x5E), the design's kind: 1 band
    // the LDPC engine (0.24, ldpc_bp), behind the TRK window with TRK_ADDR bit 7: 0x80 its LLRs (one a
    // byte, written in order), 0x81 a write starts it (bits 5:0 iterations, bit 6 early stop) and a
    // read is its status (bit 7 busy, 6 a codeword, 5:0 iterations run), 0x82 its 22 bytes of hard
    // decisions (read in order); writing TRK_ADDR starts the order over
    output reg         ld_we,
    output reg  [7:0]  ld_addr,
    output reg  [5:0]  ld_data,
    output reg         ld_start,
    output reg  [5:0]  ld_iter,
    output reg         ld_early,
    input  wire        ld_busy,
    input  wire        ld_ok,
    input  wire [5:0]  ld_iters,
    output wire [4:0]  ld_rbyte,
    input  wire [7:0]  ld_rdata,
    // the OSD engine (0.25, osd_eng), the same way: 0x84 its LLRs and 0x85 the reference's (one a byte,
    // bit 6 the hard decision, 5:0 the reliability), 0x86 two bytes start it (pairs; then bits 1:0
    // depth, bit 2 a reference) and a read is its status (bit 7 busy, 6 a full basis), 0x87 the result
    // (the distance, 2 bytes big-endian, then the winner's 22 bytes)
    output reg         os_we,
    output reg         os_sel,
    output reg  [7:0]  os_addr,
    output reg  [7:0]  os_data,
    output reg         os_start,
    output reg  [1:0]  os_depth,
    output reg  [6:0]  os_pairs,
    output reg         os_ref,
    input  wire        os_busy,
    input  wire        os_full,
    input  wire [15:0] os_best,
    output wire [4:0]  os_rbyte,
    input  wire [7:0]  os_rdata,
    // the demodulator (0.29, dm_link), the same way: 0x88 its parameters (14 bytes, in order: step and
    // ph0 4 each, ys 2, win 3, then bits 2:0 {obuf, ch}), 0x89 a write starts it and a read is the
    // status (bit 7 busy, 6 the reader ran dry, 5 the reader's beat in, 0 present), 0x8A the result
    // (best and tot 7 bytes each, bi, bd), 0x8B the reader's start (its beat in 3 bytes, then the
    // bytes a beat: the fourth starts it), 0x8C the reader's bytes, 0x8D the channels' latest instant
    // (3 bytes, at CS fall)
    output wire        dm_go,
    output wire [31:0] dm_step,
    output wire [31:0] dm_ph0,
    output wire [12:0] dm_ys,
    output wire [17:0] dm_win,
    output wire [1:0]  dm_ch,
    output wire        dm_obuf,
    input  wire        dm_present,
    input  wire        dm_busy,
    input  wire [51:0] dm_best,
    input  wire [51:0] dm_tot,
    input  wire [4:0]  dm_bi,
    input  wire [3:0]  dm_bd,
    input  wire [95:0] cs_dbg,            // (debugging) at 0x8E, 12 bytes, the top first
    output reg         rd_start,
    output reg  [23:0] rd_beat,
    output reg  [4:0]  rd_w,
    output wire        rd_next,
    input  wire [7:0]  rd_byte,
    input  wire        rd_under,
    input  wire        rd_ready,
    input  wire [17:0] inst_now,
    // the configuration flash (flash_spi)
    input  wire [7:0]  fl_state,        // bit 0 busy, bit 1 error, bit 2 done
    input  wire [7:0]  fl_sr,
    input  wire [23:0] fl_id,
    input  wire [7:0]  fl_rdata,        // the page buffer at its read pointer
    output wire        fl_next,
    // the I/Q ring in the DDR3 (iq_ring, its own clock domain: its state steady between updates)
    input  wire [3:0]  ring_state,      // bit 0 calibrated, bit 1 a read pending, bit 2 the DDR3 PLL locked, bit 3 running
    input  wire [7:0]  ring_reads,      // reads finished (wraps)
    input  wire [31:0] ring_head,
    input  wire [31:0] ring_f0,
    input  wire [15:0] ring_lost,
    input  wire [32:0] mon_stat,        // {spectra (16), mon_fft's state (4), waiting, block (9), the ring's arbiter (3)}
    // the monitor's spectrum (mon_view, port 3)
    output reg         mon_ptr_we,      // MON_PTR written (one clock)
    output reg  [11:0] mon_ptr_val,
    output wire        mon_port_next,
    input  wire [11:0] mon_ptr,
    input  wire [7:0]  mon_port_data,
    input  wire [7:0]  ring_byte,       // the read buffer at ring_ptr
    input  wire        ring_under,      // a stream ran dry (RING_STATE bit 4, 0.16)
    output reg  [7:0]  ring_ptr,        // bit 7: the half (a stream; one read stays in half 0)
    output reg         ring_stream,     // RING_CTRL bit 2 at the last request (0.16)
    output reg         ring_cons_tog,   // a stream: the S3 has read a half
    output reg         ring_rd_tog,
    output reg  [21:0] ring_rd_beat,
    output reg         ring_off,
    // the FT8 channel
    input  wire [7:0]  ft8_port_data,
    output wire        ft8_port_next,
    input  wire [2:0]  ft8_avail,
    input  wire [7:0]  ft8_lost,
    input  wire [7:0]  ft8_epoch,
    input  wire [7:0]  ft8_rows,
    output reg  [7:0]  ft8_ctrl,        // bit 0 on
    output reg         ft8_align,
    output reg         ft8_pop,
    output reg         ft8_rewind,
    output reg  [7:0]  ft8_ofs,
    output reg  [31:0] ft8_nco,
    // 0.27: the FT8 channels past the first (ft8_multi): CTRL written with bit 7 set picks channel
    // bits 5:4 (bit 0 its on, then FT8_NCO's bytes in the same transaction go to it); read, CTRL is bit 0 channel 0 on,
    // bits 3:1 channels 1-3 on, bits 6:4 the channel count less one (0 in a single-channel design)
    output reg  [3:1]  ft8_en,
    output reg  [95:0] ft8_nco_x,           // channels 1, 2, 3
    input  wire [2:0]  ft8_nch,
    // the FT8 channel's samples (ch_fifo)
    input  wire [7:0]  iq_port_data,
    output wire        iq_port_next,
    input  wire [11:0] iq_level,
    input  wire [7:0]  iq_lost,
    output reg         iq_enable,
    output reg         iq_flush,
    // the waterfall
    input  wire [15:0] wf_floor_est,
    input  wire [7:0]  wf_rows,
    output reg  [7:0]  wf_ctrl,         // bit 0 on, 1 flip, 2 manual floor, 3-5 LCD clock halvings, 6 LCD pin test (write bit 7: LCD reset + init)
    output reg         wf_reinit,
    output reg  [2:0]  wf_zoom,
    output reg  [2:0]  wf_avg,
    output reg  [7:0]  wf_gain,
    output reg  [15:0] wf_floor,
    output reg  [31:0] wf_nco,
    // written by the S3
    // the station display's text plane (tft_view) and the Dock's keys
    input  wire [3:0]  keys_held,       // S1..S4, debounced, 1 = pressed
    input  wire [7:0]  key_count,       // presses, 2 bits a key (S1 in bits 1:0), wrapping
    output reg  [5:0]  txt_top,         // text rows above the waterfall
    output reg  [5:0]  txt_bot,         // and below it
    output reg         txt_off,         // text only, no waterfall
    output reg         txt_land,        // landscape: 53 x 30 cells, the waterfall sweeps at x 64-319
    output reg         twe,             // a text cell written (one clock)
    output reg  [11:0] twa,             // 0x000-0x7FF text cells, 0x800-0x9FF the S3's glyphs, 0xA00-0xA7F row colours
    output reg  [15:0] twd,
    output reg  [7:0]  control,
    output reg  [7:0]  scratch,
    // the tracking slots (trk_chan, 0.18): TRK_ADDR (0x1F) picks a slot's byte, TRK_DATA (0x27) reads
    // and writes it, stepping on (a port: a transaction reads or writes on through the slot's bytes)
    output reg  [3:0]   trk_en,
    output reg  [7:0]   trk_dec,
    output reg  [7:0]   trk_gain,             // 0.19: CTRL bits 4:3, 12 dB steps
    output reg  [127:0] trk_nco,
    input  wire [127:0] trk_head,
    output reg  [2:0]   ring_region,     // RING_CTRL bits 5:3 at the last request: the stream's ring
    output reg         fl_erase,        // one-clock pulses from FL_CMD
    output reg         fl_prog,
    output reg         fl_read,
    output reg         fl_id_cmd,
    output reg         fl_rewind,
    output reg  [23:0] fl_addr,
    output reg         fl_we,           // a byte for the page buffer (FL_DATA writes)
    output reg  [7:0]  fl_wd
);
    localparam [7:0] ID0 = 8'h42, ID1 = 8'h33;   // "B3"
    localparam [7:0] VER_MAJ = 8'd0, VER_MIN = 8'd30;
    reg [1:0] nco_sel;                     // FT8_NCO's channel (0.27)

    reg sclk_q, cs_q;
    wire sclk_rise = sclk_s & ~sclk_q;
    wire sclk_fall = ~sclk_s & sclk_q;
    wire cs_fall = ~cs_n_s & cs_q;

    reg [2:0] bitc;
    /* verilator lint_off UNUSEDSIGNAL */
    reg [7:0] sr_in;                      // bit 7 is shifted out unused
    /* verilator lint_on UNUSEDSIGNAL */
    reg [7:0] sr_out;
    reg       have_addr, wr;
    reg       from_port;                  // the byte in sr_out came from the read buffer
    reg [2:0] port_load;                  // counts down to loading the buffer's next byte
    reg [7:0] la, rdq;                    // the next byte's address, and its value two clocks later
    reg [7:0] rd_lo, rd_hi;
    reg       la6;
    reg [2:0] reg_load;                   // counts down to loading rdq
    reg [7:0] addr;
    reg [1:0] port_sel;                   // 1: the FT8 rows, 2: the FT8 channel's samples, 3: the monitor's spectrum (0: nothing)
    reg [3:0] mon_ptr_hi;                 // MON_PTR's first byte
    reg       fl_port;                    // this transaction is at FL_DATA (0x23): the flash's page buffer
    reg       tk_port;                    // ... at TRK_DATA (0x27): a tracking slot's bytes
    reg [7:0] trk_addr;                   // bits 5:4 the slot, 3:0 its byte; bit 7 the LDPC engine
    reg [7:0] ld_ptr;                     // the engine's byte (LLRs in, decisions out)
    assign ld_rbyte = ld_ptr[4:0];
    assign os_rbyte = ld_ptr[4:0] - 5'd2;   // the result's bytes after the distance's two
    reg [23:0] trk_sh;                    // NCO bytes 1-3, until byte 4 sets the slot's NCO at once
    reg [127:0] s_thead;                  // the slots' heads at CS fall (a coherent read)
    // a slot's bytes: 0 CTRL (bit 0 on, bits 2:1 decimation), 1-4 NCO (big-endian), 5-8 HEAD (samples)
    wire [1:0] tk_s = trk_addr[5:4];
    wire [31:0] tk_n = trk_nco[32 * tk_s +: 32], tk_h = s_thead[32 * tk_s +: 32];
    reg  [7:0] trk_rdata;                // registered (timing): a clock behind TRK_ADDR, well within a byte
    reg  [111:0] dm_par;                 // the demodulator's parameter bytes, shifted in (0x88)
    reg  [23:0]  rd_cfg;                 // the reader's start bytes (0x8B)
    reg  [17:0]  s_inst;                 // inst_now at CS fall
    reg          dm_go_r;
    assign dm_go = dm_go_r;
    assign dm_step = dm_par[111:80];
    assign dm_ph0 = dm_par[79:48];
    assign dm_ys = dm_par[44:32];
    assign dm_win = dm_par[25:8];
    assign {dm_obuf, dm_ch} = dm_par[2:0];
    wire [127:0] dm_res = {4'd0, dm_best, 4'd0, dm_tot, 3'd0, dm_bi, 4'd0, dm_bd};
    wire [23:0]  inst_b = {6'd0, s_inst};
    always @(posedge clk) if (trk_addr[7]) case (trk_addr[3:0])
        4'd1: trk_rdata <= {ld_busy, ld_ok, ld_iters};
        4'd2: trk_rdata <= ld_rdata;
        4'd6: trk_rdata <= {os_busy, os_full, 6'd0};
        4'd7: trk_rdata <= ld_ptr == 8'd0 ? os_best[15:8] : ld_ptr == 8'd1 ? os_best[7:0] : os_rdata;
        4'd9: trk_rdata <= {dm_busy, rd_under, rd_ready, 4'd0, dm_present};
        4'd10: trk_rdata <= dm_res[{~ld_ptr[3:0], 3'b000} +: 8];
        4'd12: trk_rdata <= rd_byte;
        4'd14: trk_rdata <= cs_dbg[{4'd11 - ld_ptr[3:0], 3'b000} +: 8];
        4'd13: trk_rdata <= ld_ptr == 8'd0 ? inst_b[23:16] : ld_ptr == 8'd1 ? inst_b[15:8] : inst_b[7:0];
        default: trk_rdata <= 8'h00;
    endcase
    else case (trk_addr[3:0])
        4'd0: trk_rdata <= {3'd0, trk_gain[2 * tk_s +: 2], trk_dec[2 * tk_s +: 2], trk_en[tk_s]};
        4'd1: trk_rdata <= tk_n[31:24];
        4'd2: trk_rdata <= tk_n[23:16];
        4'd3: trk_rdata <= tk_n[15:8];
        4'd4: trk_rdata <= tk_n[7:0];
        4'd5: trk_rdata <= tk_h[31:24];
        4'd6: trk_rdata <= tk_h[23:16];
        4'd7: trk_rdata <= tk_h[15:8];
        4'd8: trk_rdata <= tk_h[7:0];
        default: trk_rdata <= 8'h00;
    endcase
    reg       rg_port;                    // ... at RING_DATA (0x1B): the I/Q ring's read buffer
    reg [31:0] align_frames;              // FRAMES at the last FT8 align pulse (a UTC mark)
    reg       pnext;
    reg [11:0] txt_ptr;                   // the next text cell (or glyph word) a write to 0x60 and up fills
    reg [7:0]  txt_hi;                    // its first byte
    reg        txt_phase;                 // 1: the first byte is in
    assign fl_next = pnext & fl_port;
    assign rd_next = pnext & tk_port & (trk_addr == 8'h8C);
    assign ft8_port_next = pnext & !fl_port & !rg_port & !tk_port & (port_sel == 2'd1);
    assign iq_port_next = pnext & !fl_port & !rg_port & !tk_port & (port_sel == 2'd2);
    assign mon_port_next = pnext & !fl_port & !rg_port & !tk_port & (port_sel == 2'd3);
    wire [7:0] pdata = fl_port ? fl_rdata : rg_port ? ring_byte : tk_port ? trk_rdata : port_sel == 2'd3 ? mon_port_data : port_sel == 2'd2 ? iq_port_data : port_sel == 2'd1 ? ft8_port_data : 8'h00;
    reg [7:0] pdata_r;                    // pdata a clock late, for the register mux (timing; rdq still comes in time)
    always @(posedge clk) pdata_r <= pdata;
    reg [11:0] s_iqlevel;
    reg [7:0]  s_iqlost;

    // snapshot of the readable registers, taken at CS fall
    reg [31:0] s_frames;
    reg [23:0] s_rate, s_left, s_right;
    reg [7:0]  s_status;
    reg [7:0]  s_flstate, s_flsr;
    reg [23:0] s_flid;
    reg [3:0]  s_rstate;
    reg        s_runder;
    reg [7:0]  s_rreads;
    reg [31:0] s_rhead, s_rf0, s_align;
    reg [15:0] s_rlost;
    reg [32:0] s_mon;
    reg [2:0]  s_favail;
    reg [7:0]  s_flost, s_fepoch, s_frows;

    wire [31:0] nco_rd = nco_sel == 2'd0 ? ft8_nco : ft8_nco_x[{nco_sel - 2'd1, 5'd0} +: 32];   // the picked channel's
    function [7:0] rd;
        input [7:0] a;
        begin
            case (a)
                8'h00: rd = ID0;
                8'h01: rd = ID1;
                8'h02: rd = VER_MAJ;
                8'h03: rd = VER_MIN;
                8'h04: rd = s_frames[31:24];
                8'h05: rd = s_frames[23:16];
                8'h06: rd = s_frames[15:8];
                8'h07: rd = s_frames[7:0];
                8'h08: rd = s_status;
                8'h09: rd = s_rate[23:16];
                8'h0A: rd = s_rate[15:8];
                8'h0B: rd = s_rate[7:0];
                8'h0C: rd = s_left[23:16];
                8'h0D: rd = s_left[15:8];
                8'h0E: rd = s_left[7:0];
                8'h0F: rd = s_right[23:16];
                8'h10: rd = s_right[15:8];
                8'h11: rd = s_right[7:0];
                8'h12: rd = s_flstate;
                8'h13: rd = s_flsr;
                8'h14: rd = s_flid[23:16];
                8'h15: rd = s_flid[15:8];
                8'h16: rd = s_flid[7:0];
                8'h17: rd = s_rlost[15:8];
                8'h18: rd = s_rlost[7:0];
                8'h1B: rd = ring_byte;
                8'h19: rd = {7'd0, s_mon[32]};
                8'h1A: rd = s_mon[31:24];
                8'h1C: rd = s_mon[23:16];
                8'h1D: rd = s_mon[15:8];
                8'h1E: rd = s_mon[7:0];
                8'h20: rd = scratch;
                8'h21: rd = control;
                8'h23: rd = fl_rdata;
                8'h1F: rd = trk_addr;
                8'h27: rd = trk_rdata;
                8'h24: rd = fl_addr[23:16];
                8'h25: rd = fl_addr[15:8];
                8'h26: rd = fl_addr[7:0];
                8'h28: rd = {6'd0, ring_off, 1'b0};
                8'h29: rd = {3'd0, s_runder, s_rstate};
                8'h2A: rd = s_rreads;
                8'h2B: rd = {2'd0, ring_rd_beat[21:16]};
                8'h2C: rd = ring_rd_beat[15:8];
                8'h2D: rd = ring_rd_beat[7:0];
                8'h2E: rd = {4'd0, mon_ptr[11:8]};
                8'h2F: rd = mon_ptr[7:0];
                8'h30: rd = s_rhead[31:24];
                8'h31: rd = s_rhead[23:16];
                8'h32: rd = s_rhead[15:8];
                8'h33: rd = s_rhead[7:0];
                8'h34: rd = s_rf0[31:24];
                8'h35: rd = s_rf0[23:16];
                8'h36: rd = s_rf0[15:8];
                8'h37: rd = s_rf0[7:0];
                8'h38: rd = s_align[31:24];
                8'h39: rd = s_align[23:16];
                8'h3A: rd = s_align[15:8];
                8'h3B: rd = s_align[7:0];
                8'h40: rd = wf_ctrl;
                8'h41: rd = {5'd0, wf_zoom};
                8'h42: rd = {5'd0, wf_avg};
                8'h43: rd = wf_gain;
                8'h44: rd = wf_floor[15:8];
                8'h45: rd = wf_floor[7:0];
                8'h46: rd = wf_floor_est[15:8];
                8'h47: rd = wf_floor_est[7:0];
                8'h48: rd = wf_nco[31:24];
                8'h49: rd = wf_nco[23:16];
                8'h4A: rd = wf_nco[15:8];
                8'h4B: rd = wf_nco[7:0];
                8'h4C: rd = wf_rows;
                8'h50: rd = {1'b0, ft8_nch, ft8_en, ft8_ctrl[0]};
                8'h51: rd = ft8_ofs;
                8'h52: rd = nco_rd[31:24];
                8'h53: rd = nco_rd[23:16];
                8'h54: rd = nco_rd[15:8];
                8'h55: rd = nco_rd[7:0];
                8'h56: rd = {5'd0, s_favail};
                8'h57: rd = s_flost;
                8'h58: rd = s_fepoch;
                8'h59: rd = s_frows;
                8'h5A: rd = {4'd0, s_iqlevel[11:8]};
                8'h5B: rd = s_iqlevel[7:0];
                8'h5C: rd = {7'd0, iq_enable};
                8'h5D: rd = s_iqlost;
                8'h5F: rd = {6'd0, port_sel};
                8'h3C: rd = {4'd0, keys_held};
                8'h3D: rd = key_count;
                8'h3E: rd = {4'd0, txt_ptr[11:8]};
                8'h3F: rd = txt_ptr[7:0];
                8'h4D: rd = {2'd0, txt_top};
                8'h4E: rd = {txt_land, txt_off, txt_bot};
                8'h4F: rd = caps;
                8'h5E: rd = kind;
                default: rd = (a >= 8'h60) ? pdata_r : 8'h00;
            endcase
        end
    endfunction

    wire [7:0] wbyte = {sr_in[6:0], mosi_s};

    always @(posedge clk) begin
        sclk_q <= sclk_s;
        cs_q   <= cs_n_s;
        fl_erase <= 1'b0; fl_prog <= 1'b0; fl_read <= 1'b0; fl_id_cmd <= 1'b0; fl_rewind <= 1'b0; fl_we <= 1'b0;
        pnext <= 1'b0; twe <= 1'b0; mon_ptr_we <= 1'b0; wf_reinit <= 1'b0; ft8_align <= 1'b0; ft8_pop <= 1'b0; ft8_rewind <= 1'b0; iq_flush <= 1'b0;
        // the read mux in two halves, then the half (timing): rdq follows la by two clocks
        rd_lo <= rd({2'b00, la[5:0]}); rd_hi <= rd({2'b01, la[5:0]}); la6 <= la[6];
        rdq <= la6 ? rd_hi : rd_lo;
        if (ft8_align) align_frames <= frames;          // the frame at a UTC mark
        ld_we <= 1'b0; ld_start <= 1'b0; os_we <= 1'b0; os_start <= 1'b0; dm_go_r <= 1'b0; rd_start <= 1'b0;
        if (pnext && tk_port) begin
            if (trk_addr[7]) ld_ptr <= ld_ptr + 8'd1;
            else trk_addr[3:0] <= trk_addr[3:0] + 4'd1;
        end
        if (pnext && rg_port) begin
            // one read wraps within its 128 bytes; a stream runs on into the other half, and each half
            // read through (the pointer leaving its last byte) has the FPGA fill it again
            ring_ptr <= ring_stream ? ring_ptr + 8'd1 : {1'b0, ring_ptr[6:0] + 7'd1};
            if (ring_stream && ring_ptr[6:0] == 7'h7F) ring_cons_tog <= ~ring_cons_tog;
        end
        if (reg_load != 3'd0) begin
            reg_load <= reg_load - 3'd1;
            if (reg_load == 3'd1) sr_out <= rdq;
        end
        if (port_load != 3'd0) begin
            port_load <= port_load - 3'd1;
            if (port_load == 3'd1) sr_out <= pdata;       // the pointer has moved and the RAM answered
        end
        if (rst) begin
            sclk_q <= 1'b0; cs_q <= 1'b1;
            bitc <= 3'd0; have_addr <= 1'b0; wr <= 1'b0; addr <= 8'd0;
            sr_in <= 8'd0; sr_out <= 8'd0; miso <= 1'b0;
            control <= 8'h00;                    // bit 0 swaps I and Q (0.15), bit 1 the CMC (0.26), bits 3:2 the LED row (0.30)
            scratch <= 8'h00;
            fl_addr <= 24'd0; fl_wd <= 8'd0; fl_port <= 1'b0; tk_port <= 1'b0;
            trk_addr <= 8'd0; ld_ptr <= 8'd0; ld_addr <= 8'd0; ld_data <= 6'd0; ld_iter <= 6'd25; ld_early <= 1'b1; os_sel <= 1'b0; os_addr <= 8'd0; os_data <= 8'd0; os_depth <= 2'd2; os_pairs <= 7'd40; os_ref <= 1'b0; trk_en <= 4'd0; trk_dec <= 8'd0; trk_gain <= 8'd0; trk_nco <= 128'd0; trk_sh <= 24'd0; ring_region <= 3'd0;
            ring_ptr <= 8'd0; ring_stream <= 1'b0; ring_cons_tog <= 1'b0; ring_rd_tog <= 1'b0; ring_rd_beat <= 22'd0; ring_off <= 1'b0; rg_port <= 1'b0; align_frames <= 32'd0;
            from_port <= 1'b0; port_load <= 3'd0; reg_load <= 3'd0; la <= 8'd0;
            // the waterfall's defaults: on, the FT8 band from a 7069 kHz VFO
            // (+6.5 kHz at 96 kHz), 6 kHz span, 4 FFTs a row, 48 dB of range
            wf_ctrl <= 8'h01; wf_zoom <= 3'd4; wf_avg <= 3'd2; wf_gain <= 8'd32;
            wf_floor <= 16'd0; wf_nco <= 32'h11555555;
            // the FT8 channel: on, audio 1600 Hz of a 7074 kHz dial from a 7069 kHz VFO (+6.6 kHz)
            ft8_ctrl <= 8'h01; ft8_ofs <= 8'd120; ft8_nco <= 32'h1199999A; port_sel <= 2'd0;
            ft8_en <= 3'd0; ft8_nco_x <= 96'd0; nco_sel <= 2'd0;
            iq_enable <= 1'b0;
            // the display: the waterfall alone until the S3 sets a layout
            txt_top <= 6'd0; txt_bot <= 6'd0; txt_off <= 1'b0; txt_land <= 1'b0; txt_ptr <= 12'd0; txt_hi <= 8'd0; txt_phase <= 1'b0;
            twa <= 12'd0; twd <= 16'd0;
        end else if (cs_n_s) begin
            bitc <= 3'd0; have_addr <= 1'b0; wr <= 1'b0; from_port <= 1'b0; port_load <= 3'd0; reg_load <= 3'd0; fl_port <= 1'b0; rg_port <= 1'b0; tk_port <= 1'b0;
            nco_sel <= 2'd0;                    // a channel picked lasts its transaction
            txt_phase <= 1'b0;
            miso <= 1'b0;
        end else begin
            if (cs_fall) begin
                s_frames <= frames; s_rate <= frame_rate;
                s_left <= last_left; s_right <= last_right; s_status <= status;
                s_flstate <= fl_state; s_flsr <= fl_sr; s_flid <= fl_id;
                s_rstate <= ring_state; s_runder <= ring_under; s_rreads <= ring_reads; s_rhead <= ring_head; s_rf0 <= ring_f0;
                s_mon <= mon_stat; s_rlost <= ring_lost; s_align <= align_frames; s_thead <= trk_head;
                s_favail <= ft8_avail; s_flost <= ft8_lost; s_fepoch <= ft8_epoch; s_frows <= ft8_rows;
                s_iqlevel <= iq_level; s_iqlost <= iq_lost; s_inst <= inst_now;
                sr_out <= 8'h00;                 // the address byte clocks out zeros
                miso   <= 1'b0;
            end
            if (sclk_rise) begin
                sr_in <= {sr_in[6:0], mosi_s};
                bitc  <= bitc + 3'd1;
                // a port byte half out (0.17): move the port on now, so its next byte is ready when this
                // one ends (moved at the byte's end, it came ~5 clocks late: past 4 MHz, past the next
                // falling edge). A transaction ends on a byte boundary: still one move per byte sent
                if (have_addr && from_port && bitc == 3'd3) pnext <= 1'b1;
                if (bitc == 3'd7) begin
                    // a byte is complete: {sr_in[6:0], mosi_s}
                    if (!have_addr) begin
                        have_addr <= 1'b1;
                        wr   <= sr_in[6];                   // bit 7 of the byte
                        addr <= {1'b0, sr_in[5:0], mosi_s};
                        la <= {1'b0, sr_in[5:0], mosi_s};
                        reg_load <= 3'd4;
                        fl_port <= ({sr_in[5:0], mosi_s} == 7'h23);
                        tk_port <= ({sr_in[5:0], mosi_s} == 7'h27);
                        rg_port <= ({sr_in[5:0], mosi_s} == 7'h1B);
                        from_port <= !sr_in[6] && ((sr_in[5] && sr_in[4]) || {sr_in[5:0], mosi_s} == 7'h23 || {sr_in[5:0], mosi_s} == 7'h1B || {sr_in[5:0], mosi_s} == 7'h27);   // a read at 0x60 and up, or FL_DATA
                    end else begin
                        if (wr && fl_port) begin
                            fl_we <= 1'b1; fl_wd <= wbyte;          // FL_DATA: the page buffer, the address stays
                        end else if (wr && tk_port && trk_addr[7]) begin   // the LDPC engine
                            case (trk_addr[3:0])
                                4'd0: begin ld_we <= 1'b1; ld_addr <= ld_ptr; ld_data <= wbyte[5:0]; end
                                4'd1: begin ld_start <= 1'b1; ld_iter <= wbyte[5:0]; ld_early <= wbyte[6]; end
                                4'd4, 4'd5: begin os_we <= 1'b1; os_sel <= trk_addr[0]; os_addr <= ld_ptr; os_data <= wbyte; end
                                4'd6: if (ld_ptr == 8'd0) os_pairs <= wbyte[6:0];
                                      else begin os_depth <= wbyte[1:0]; os_ref <= wbyte[2]; os_start <= 1'b1; end
                                4'd8: dm_par <= {dm_par[103:0], wbyte};
                                4'd9: dm_go_r <= 1'b1;
                                4'd11: if (ld_ptr == 8'd3) begin rd_start <= 1'b1; rd_beat <= rd_cfg; rd_w <= wbyte[4:0]; end
                                       else rd_cfg <= {rd_cfg[15:0], wbyte};
                                default: ;
                            endcase
                            ld_ptr <= ld_ptr + 8'd1;
                        end else if (wr && tk_port) begin           // TRK_DATA: the slot's byte, then the next
                            case (trk_addr[3:0])
                                4'd0: begin trk_en[tk_s] <= wbyte[0]; trk_dec[2 * tk_s +: 2] <= wbyte[2:1]; trk_gain[2 * tk_s +: 2] <= wbyte[4:3]; end
                                4'd1: trk_sh[23:16] <= wbyte;
                                4'd2: trk_sh[15:8] <= wbyte;
                                4'd3: trk_sh[7:0] <= wbyte;
                                4'd4: trk_nco[32 * tk_s +: 32] <= {trk_sh, wbyte};
                                default: ;
                            endcase
                            trk_addr[3:0] <= trk_addr[3:0] + 4'd1;
                        end else if (wr) begin
                            case (addr)
                                8'h20: scratch <= wbyte;
                                8'h1F: begin trk_addr <= wbyte; ld_ptr <= 8'd0; end
                                8'h21: control <= wbyte;
                                8'h22: begin fl_erase <= wbyte[0]; fl_prog <= wbyte[1]; fl_read <= wbyte[2];
                                             fl_id_cmd <= wbyte[3]; fl_rewind <= wbyte[4]; end
                                8'h24: fl_addr[23:16] <= wbyte;
                                8'h25: fl_addr[15:8]  <= wbyte;
                                8'h26: fl_addr[7:0]   <= wbyte;
                                8'h28: begin ring_off <= wbyte[1]; if (wbyte[0]) begin ring_rd_tog <= ~ring_rd_tog; ring_ptr <= 8'd0; ring_stream <= wbyte[2]; ring_region <= wbyte[5:3]; end end
                                8'h2B: ring_rd_beat[21:16] <= wbyte[5:0];
                                8'h2C: ring_rd_beat[15:8] <= wbyte;
                                8'h2D: ring_rd_beat[7:0] <= wbyte;
                                8'h2E: mon_ptr_hi <= wbyte[3:0];
                                8'h2F: begin mon_ptr_we <= 1'b1; mon_ptr_val <= {mon_ptr_hi, wbyte}; end   // set with the second byte
                                8'h40: begin wf_ctrl <= {1'b0, wbyte[6:0]}; wf_reinit <= wbyte[7] | (wbyte[1] != wf_ctrl[1]); end
                                8'h41: wf_zoom <= wbyte[2:0];
                                8'h42: wf_avg <= wbyte[2:0];
                                8'h43: wf_gain <= wbyte;
                                8'h44: wf_floor[15:8] <= wbyte;
                                8'h45: wf_floor[7:0] <= wbyte;
                                8'h48: wf_nco[31:24] <= wbyte;
                                8'h49: wf_nco[23:16] <= wbyte;
                                8'h4A: wf_nco[15:8] <= wbyte;
                                8'h4B: wf_nco[7:0] <= wbyte;
                                8'h50: if (wbyte[7]) begin                  // a channel's on, and FT8_NCO to it
                                           nco_sel <= wbyte[5:4];
                                           if (wbyte[5:4] == 2'd0) ft8_ctrl <= {7'd0, wbyte[0]};
                                           else ft8_en[wbyte[5:4]] <= wbyte[0];
                                       end else begin
                                           ft8_ctrl <= {5'd0, wbyte[0]}; ft8_align <= wbyte[1]; ft8_pop <= wbyte[2]; ft8_rewind <= wbyte[3];
                                           nco_sel <= 2'd0;
                                       end
                                8'h51: ft8_ofs <= wbyte;
                                8'h52: if (nco_sel == 2'd0) ft8_nco[31:24] <= wbyte; else ft8_nco_x[{nco_sel - 2'd1, 5'd24} +: 8] <= wbyte;
                                8'h53: if (nco_sel == 2'd0) ft8_nco[23:16] <= wbyte; else ft8_nco_x[{nco_sel - 2'd1, 5'd16} +: 8] <= wbyte;
                                8'h54: if (nco_sel == 2'd0) ft8_nco[15:8]  <= wbyte; else ft8_nco_x[{nco_sel - 2'd1, 5'd8} +: 8] <= wbyte;
                                8'h55: if (nco_sel == 2'd0) ft8_nco[7:0]   <= wbyte; else ft8_nco_x[{nco_sel - 2'd1, 5'd0} +: 8] <= wbyte;
                                8'h5C: begin iq_enable <= wbyte[0]; iq_flush <= wbyte[1]; end
                                8'h5F: port_sel <= wbyte[1:0];
                                8'h3E: begin txt_ptr[11:8] <= wbyte[3:0]; txt_phase <= 1'b0; end
                                8'h3F: begin txt_ptr[7:0] <= wbyte; txt_phase <= 1'b0; end
                                8'h4D: txt_top <= wbyte[5:0];
                                8'h4E: begin txt_bot <= wbyte[5:0]; txt_off <= wbyte[6]; txt_land <= wbyte[7]; end
                                default: if (addr >= 8'h60) begin   // the text port: cells, high byte first
                                    if (!txt_phase) begin txt_hi <= wbyte; txt_phase <= 1'b1; end
                                    else begin
                                        twe <= 1'b1; twa <= txt_ptr; twd <= {txt_hi, wbyte};
                                        txt_ptr <= txt_ptr + 12'd1; txt_phase <= 1'b0;
                                    end
                                end
                            endcase
                        end
                        if (!(wr && (addr >= 8'h60 || fl_port || tk_port))) addr <= addr + 8'd1;   // the text port, FL_DATA and TRK_DATA stay put
                        if (from_port) begin
                            port_load <= 3'd1;            // the port moved at bit 4: its byte is ready
                        end else begin
                            la <= addr + 8'd1;
                            reg_load <= 3'd4;
                            from_port <= !wr && (addr + 8'd1 >= 8'h60);
                        end
                    end
                end
            end
            if (sclk_fall) begin
                // mode 0: the slave shifts out on the falling edge
                miso   <= sr_out[7];
                sr_out <= {sr_out[6:0], 1'b0};
            end
        end
    end
endmodule
`default_nettype wire
