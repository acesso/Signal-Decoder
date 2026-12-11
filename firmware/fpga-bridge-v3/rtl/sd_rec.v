// I/Q recorder to the core board's microSD card, in SPI mode (v0: raw
// sectors, no filesystem; doc/plans/bridge-v3/PLAN.md, "microSD card").
//
// The S3 drives it through the SPI registers: INIT brings the card up
// (CMD0, CMD8, ACMD41, CMD58, CMD16 on a byte-addressed card), START begins
// a session at start_lba, STOP (or max_sectors data sectors) ends it.
//
// A session on the card, from start_lba (all values little-endian):
//   sector 0, the session header:
//     "IQSS", session id (4), utc_us (8, written by the S3 before START),
//     fs (4, frames in the last second), frames per sector (1) = 82,
//     bytes per sample (1) = 3, channels (1) = 2, format version (1) = 1,
//     start_lba (4), zeros
//   sectors 1.., the data:
//     "IQRS", session id (4), first frame (4), dropped so far (4),
//     82 frame slots of I then Q, 24-bit (492 bytes),
//     frames in this sector (2), 0 (2)
// "first frame" is the index since START of the sector's first frame,
// dropped frames included, so a gap shows as first frame jumping by more
// than the previous sector's frame count. A sector holds 82 frames unless a
// gap follows its last one: it then ends early, the rest of it zeros.
//
// The frames wait in a FIFO in block RAM (FIFO_AW bits of address: 8192
// frames, 85 ms at 96 kHz) while the card is busy between sectors. Frames
// that find it full are dropped and counted; when there is room again a
// marker entry with that count goes in, so the gap is placed exactly.
// fifo_max is the FIFO's high-water mark since START: how close the card
// came to a drop.
//
// READ copies one sector (read_lba, CMD17) into a 512-byte buffer that the
// S3 reads through the SPI port (port_data at the buffer pointer, port_next
// moves it on; READ and REWIND set it back to 0), so a session goes back to
// the PC through the S3 without taking the card out.
`timescale 1ns/1ps
`default_nettype none
module sd_rec #(
    parameter integer FIFO_AW = 13,
    parameter integer HP_SLOW = 135,
    parameter integer HP_FAST = 5,
    parameter integer ACMD41_TRIES = 4000,
    parameter integer BUSY_BYTES = 2_000_000   // ~1.5 s at 10.8 MHz
) (
    input  wire        clk,
    input  wire        rst,
    // the I/Q frames (i2s_rx)
    input  wire        in_valid,
    input  wire [23:0] in_l,
    input  wire [23:0] in_r,
    input  wire [23:0] frame_rate,
    // from the S3 (spi_regs)
    input  wire        cmd_init,       // one-clock pulses
    input  wire        cmd_start,
    input  wire        cmd_stop,
    input  wire        cmd_read,
    input  wire        cmd_rewind,
    input  wire [31:0] read_lba,
    input  wire        port_next,
    output reg  [7:0]  port_data,
    input  wire [31:0] start_lba,
    input  wire [31:0] max_sectors,    // data sectors; 0 = until STOP
    input  wire [31:0] session,
    input  wire [63:0] utc_us,
    // status
    output reg  [3:0]  state,          // 0 off, 1 initializing, 2 ready, 3 recording, 4 stopping, 15 error
    output reg  [7:0]  err,            // the first error since INIT (see ERR_*)
    output reg         sdhc,           // block-addressed card (SDHC/SDXC)
    output reg  [31:0] sectors,        // data sectors written this session
    output reg  [31:0] dropped,
    output reg  [23:0] fifo_max,
    // the card (SPI mode)
    output wire        sd_clk,
    output reg         sd_cs_n,
    output wire        sd_mosi,
    input  wire        sd_miso
);
    localparam [3:0] S_OFF = 4'd0, S_INIT = 4'd1, S_READY = 4'd2, S_REC = 4'd3, S_STOPPING = 4'd4, S_READING = 4'd5, S_ERR = 4'd15;
    localparam [7:0] ERR_CMD0 = 8'd1, ERR_CMD8 = 8'd2, ERR_ACMD41 = 8'd3, ERR_CMD58 = 8'd4, ERR_CMD16 = 8'd5,
                     ERR_CMD25 = 8'd6, ERR_DATA = 8'd7, ERR_BUSY = 8'd8, ERR_NOT_READY = 8'd9,
                     ERR_CMD17 = 8'd10, ERR_READ = 8'd11;
    localparam integer FPS = 82;          // frames per sector

    // ── byte engine ─────────────────────────────────────────────────────────
    reg        fast, go;
    reg  [7:0] txb;
    wire [7:0] rxb;
    wire       done;
    /* verilator lint_off UNUSEDSIGNAL */
    wire       busy;
    /* verilator lint_on UNUSEDSIGNAL */
    sd_spi #(.HP_SLOW(HP_SLOW), .HP_FAST(HP_FAST)) u_spi (
        .clk(clk), .rst(rst), .fast(fast), .go(go), .tx(txb), .rx(rxb), .done(done), .busy(busy),
        .sclk(sd_clk), .mosi(sd_mosi), .miso(sd_miso)
    );

    // ── FIFO ────────────────────────────────────────────────────────────────
    // An entry is a frame {1'b0, R, L} or a gap marker {1'b1, 16'd0, frames dropped}.
    localparam integer DEPTH = 1 << FIFO_AW;
    reg [48:0] mem [0:DEPTH-1];
    reg [FIFO_AW-1:0] wptr, rptr;
    reg [FIFO_AW:0]   count;
    reg [48:0] rd_data;
    reg        armed;                     // frames go into the FIFO
    reg        pop;
    reg        fifo_clear;
    reg [31:0] drop_run;                  // frames dropped since the last marker
    wire       full = count == DEPTH[FIFO_AW:0];
    wire       take_frame = armed && in_valid && drop_run == 32'd0 && !full;
    wire       lose_frame = armed && in_valid && (drop_run != 32'd0 || full);
    wire       put_marker = armed && !in_valid && drop_run != 32'd0 && count < DEPTH[FIFO_AW:0] - 1'b1;
    wire       push = take_frame || put_marker;

    always @(posedge clk) begin
        rd_data <= mem[rptr];
        if (push) mem[wptr] <= take_frame ? {1'b0, in_r, in_l} : {1'b1, 16'd0, drop_run};
    end

    always @(posedge clk) begin
        if (rst || fifo_clear) begin
            wptr <= {FIFO_AW{1'b0}}; rptr <= {FIFO_AW{1'b0}}; count <= {(FIFO_AW+1){1'b0}};
            dropped <= 32'd0; drop_run <= 32'd0; fifo_max <= 24'd0;
        end else begin
            if (push) wptr <= wptr + 1'b1;
            if (pop) rptr <= rptr + 1'b1;
            if (push && !pop) count <= count + 1'b1;
            else if (pop && !push) count <= count - 1'b1;
            if (lose_frame) begin dropped <= dropped + 32'd1; drop_run <= drop_run + 32'd1; end
            else if (put_marker) drop_run <= 32'd0;
            if ({{(23-FIFO_AW){1'b0}}, count} > fifo_max) fifo_max <= {{(23-FIFO_AW){1'b0}}, count};
        end
    end

    // ── sequencer ───────────────────────────────────────────────────────────
    localparam [5:0]
        Q_IDLE = 6'd0, Q_PWR = 6'd1, Q_CMD0 = 6'd2, Q_CMD0_C = 6'd3, Q_CMD8 = 6'd4, Q_CMD8_C = 6'd5,
        Q_CMD55 = 6'd6, Q_CMD55_C = 6'd7, Q_ACMD41 = 6'd8, Q_ACMD41_C = 6'd9, Q_CMD58 = 6'd10, Q_CMD58_C = 6'd11,
        Q_CMD16 = 6'd12, Q_CMD16_C = 6'd13, Q_CMD25 = 6'd14, Q_CMD25_C = 6'd15,
        Q_BLK_WAIT = 6'd16, Q_BLK_TOKEN = 6'd17, Q_BLK_DATA = 6'd18, Q_BLK_CRC = 6'd19, Q_BLK_RESP = 6'd20,
        Q_BLK_BUSY = 6'd21, Q_STOP_TOKEN = 6'd22, Q_STOP_GAP = 6'd23, Q_STOP_BUSY = 6'd24, Q_FAIL = 6'd25,
        Q_RD_CMD = 6'd26, Q_RD_C = 6'd27, Q_RD_TOKEN = 6'd28, Q_RD_DATA = 6'd29, Q_RD_CRC = 6'd30,
        // the command sub-sequence: a spacer byte, six command bytes, R1, then 4 more bytes when asked
        Q_C_SP = 6'd32, Q_C_BYTE = 6'd33, Q_C_R1 = 6'd34, Q_C_EXT = 6'd35;

    reg [5:0]  q, ret;
    reg        pend;                      // a byte is in flight
    reg [47:0] cmd;                       // the six command bytes, first in [47:40]
    reg        cmd_ext;                   // R3/R7: four bytes after R1
    reg [7:0]  r1;
    /* verilator lint_off UNUSEDSIGNAL */
    reg [31:0] r32;                       // R7 echo / OCR: bits 11:0 and 30 are read
    /* verilator lint_on UNUSEDSIGNAL */
    reg [3:0]  n;                         // byte counters in the sub-sequence and the power-up clocks
    reg [12:0] tries;
    reg [20:0] polls;
    reg [9:0]  bi;                        // byte in the sector
    reg [2:0]  fb;                        // byte in the frame
    reg [47:0] cur;                       // the frame being sent
    reg        cut;                       // a gap marker reached: zeros to the sector's end
    reg [6:0]  nframes;                   // frames in this sector
    reg [1:0]  settle;                    // rd_data catching up after a pop
    reg        hdr_sector;                // this sector is the session header
    reg        stop_req;
    reg [31:0] s_lba, s_max, s_session, first_frame, s_dropped;
    reg [63:0] s_utc;
    reg [23:0] s_fs;
    reg [31:0] rd_index;                  // index since START of the next frame out of the FIFO
    // the session's sector limit reached, a clock late (sectors only changes after a whole sector, so the
    // check in Q_BLK_WAIT never misses it; registered, it stays off the FIFO's timing path)
    reg at_max;
    always @(posedge clk) at_max <= (s_max != 32'd0) && (sectors == s_max);
    reg [31:0] r_lba;

    // the read buffer and its port
    reg [7:0] rbuf [0:511];
    reg [8:0] rptr_port;
    reg       rbuf_we;
    reg [7:0] rbuf_wd;
    reg [8:0] rbuf_wa;
    always @(posedge clk) begin
        if (rbuf_we) rbuf[rbuf_wa] <= rbuf_wd;
        port_data <= rbuf[rptr_port];
        if (rst || cmd_read || cmd_rewind) rptr_port <= 9'd0;
        else if (port_next) rptr_port <= rptr_port + 9'd1;
    end
    wire [31:0] rd_addr = sdhc ? r_lba : {r_lba[22:0], 9'd0};

    function [47:0] mkcmd;
        input [5:0] idx;
        input [31:0] arg;
        input [7:0] crc;
        mkcmd = {2'b01, idx, arg, crc};
    endfunction

    function [7:0] le;                    // byte k of a little-endian value
        input [63:0] v;
        input [2:0] k;
        le = v[8*k +: 8];
    endfunction

    // the byte at bi of a sector (the payload bytes come from cur/rd_data, see Q_BLK_DATA)
    function [7:0] hdr_byte;
        input [9:0] i;
        input       is_session;
        begin
            hdr_byte = 8'h00;
            if (is_session) begin
                case (i)
                    10'd0: hdr_byte = 8'h49; 10'd1: hdr_byte = 8'h51; 10'd2: hdr_byte = 8'h53; 10'd3: hdr_byte = 8'h53;
                    10'd20: hdr_byte = FPS[7:0];
                    10'd21: hdr_byte = 8'd3;
                    10'd22: hdr_byte = 8'd2;
                    10'd23: hdr_byte = 8'd1;
                    default: begin
                        if (i >= 10'd4 && i < 10'd8) hdr_byte = le({32'd0, s_session}, i[2:0] - 3'd4);
                        else if (i >= 10'd8 && i < 10'd16) hdr_byte = le(s_utc, i[2:0]);
                        else if (i >= 10'd16 && i < 10'd20) hdr_byte = le({40'd0, s_fs}, i[2:0]);
                        else if (i >= 10'd24 && i < 10'd28) hdr_byte = le({32'd0, s_lba}, i[2:0]);
                    end
                endcase
            end else begin
                case (i)
                    10'd0: hdr_byte = 8'h49; 10'd1: hdr_byte = 8'h51; 10'd2: hdr_byte = 8'h52; 10'd3: hdr_byte = 8'h53;
                    default: begin
                        if (i >= 10'd4 && i < 10'd8) hdr_byte = le({32'd0, s_session}, i[2:0] - 3'd4);
                        else if (i >= 10'd8 && i < 10'd12) hdr_byte = le({32'd0, first_frame}, i[2:0]);
                        else if (i >= 10'd12 && i < 10'd16) hdr_byte = le({32'd0, s_dropped}, i[2:0] - 3'd4);
                        else if (i == 10'd508) hdr_byte = {1'b0, nframes};
                    end
                endcase
            end
        end
    endfunction

    wire [31:0] card_addr = sdhc ? s_lba : {s_lba[22:0], 9'd0};

    always @(posedge clk) begin
        go <= 1'b0;
        pop <= 1'b0;
        rbuf_we <= 1'b0;
        if (settle != 2'd0) settle <= settle - 2'd1;
        fifo_clear <= 1'b0;
        if (rst) begin
            q <= Q_IDLE; ret <= Q_IDLE; pend <= 1'b0; fast <= 1'b0; txb <= 8'hFF;
            sd_cs_n <= 1'b1; state <= S_OFF; err <= 8'd0; sdhc <= 1'b0; armed <= 1'b0;
            sectors <= 32'd0; stop_req <= 1'b0; n <= 4'd0; tries <= 13'd0; polls <= 21'd0;
            cmd <= 48'd0; cmd_ext <= 1'b0; r1 <= 8'hFF; r32 <= 32'd0; bi <= 10'd0; fb <= 3'd0; cur <= 48'd0;
            hdr_sector <= 1'b0; s_lba <= 32'd0; s_max <= 32'd0; s_session <= 32'd0; s_utc <= 64'd0; s_fs <= 24'd0;
            first_frame <= 32'd0; s_dropped <= 32'd0; rd_index <= 32'd0; cut <= 1'b0; nframes <= 7'd0; settle <= 2'd0;
            r_lba <= 32'd0; rbuf_wd <= 8'd0; rbuf_wa <= 9'd0;
        end else begin
            if (cmd_stop) stop_req <= 1'b1;
            if (cmd_init && q == Q_IDLE) begin
                q <= Q_PWR; n <= 4'd0; fast <= 1'b0; sd_cs_n <= 1'b1; err <= 8'd0; state <= S_INIT;
            end else if (cmd_start && q == Q_IDLE) begin
                if (state != S_READY) begin
                    if (err == 8'd0) err <= ERR_NOT_READY;
                end else begin
                    s_lba <= start_lba; s_max <= max_sectors; s_session <= session; s_utc <= utc_us; s_fs <= frame_rate;
                    fifo_clear <= 1'b1; armed <= 1'b1; stop_req <= 1'b0; sectors <= 32'd0; rd_index <= 32'd0;
                    state <= S_REC; sd_cs_n <= 1'b0; q <= Q_CMD25;
                end
            end else if (cmd_read && q == Q_IDLE) begin
                if (state != S_READY) begin
                    if (err == 8'd0) err <= ERR_NOT_READY;
                end else begin
                    r_lba <= read_lba; state <= S_READING; sd_cs_n <= 1'b0; q <= Q_RD_CMD;
                end
            end
            case (q)
                Q_IDLE: ;
                Q_PWR: begin                       // 80+ clocks with CS high, then CS low
                    if (!pend) begin txb <= 8'hFF; go <= 1'b1; pend <= 1'b1; end
                    else if (done) begin
                        pend <= 1'b0;
                        n <= n + 4'd1;
                        if (n == 4'd9) begin sd_cs_n <= 1'b0; tries <= 13'd0; q <= Q_CMD0; end
                    end
                end
                Q_CMD0: begin cmd <= mkcmd(6'd0, 32'd0, 8'h95); cmd_ext <= 1'b0; ret <= Q_CMD0_C; q <= Q_C_SP; end
                Q_CMD0_C: begin
                    if (r1 == 8'h01) begin q <= Q_CMD8; end
                    else if (tries == 13'd50) begin err <= ERR_CMD0; q <= Q_FAIL; end
                    else begin tries <= tries + 13'd1; q <= Q_CMD0; end
                end
                Q_CMD8: begin cmd <= mkcmd(6'd8, 32'h0000_01AA, 8'h87); cmd_ext <= 1'b1; ret <= Q_CMD8_C; q <= Q_C_SP; end
                Q_CMD8_C: begin
                    if (r1 == 8'h01 && r32[11:0] == 12'h1AA) begin tries <= 13'd0; q <= Q_CMD55; end
                    else begin err <= ERR_CMD8; q <= Q_FAIL; end   // v1 cards (no CMD8) are not supported
                end
                Q_CMD55: begin cmd <= mkcmd(6'd55, 32'd0, 8'h65); cmd_ext <= 1'b0; ret <= Q_CMD55_C; q <= Q_C_SP; end
                Q_CMD55_C: q <= Q_ACMD41;
                Q_ACMD41: begin cmd <= mkcmd(6'd41, 32'h4000_0000, 8'h77); cmd_ext <= 1'b0; ret <= Q_ACMD41_C; q <= Q_C_SP; end
                Q_ACMD41_C: begin
                    if (r1 == 8'h00) q <= Q_CMD58;
                    else if (tries == ACMD41_TRIES[12:0]) begin err <= ERR_ACMD41; q <= Q_FAIL; end
                    else begin tries <= tries + 13'd1; q <= Q_CMD55; end
                end
                Q_CMD58: begin cmd <= mkcmd(6'd58, 32'd0, 8'hFD); cmd_ext <= 1'b1; ret <= Q_CMD58_C; q <= Q_C_SP; end
                Q_CMD58_C: begin
                    if (r1 != 8'h00) begin err <= ERR_CMD58; q <= Q_FAIL; end
                    else begin
                        sdhc <= r32[30];
                        if (r32[30]) begin fast <= 1'b1; sd_cs_n <= 1'b1; state <= S_READY; q <= Q_IDLE; end
                        else q <= Q_CMD16;
                    end
                end
                Q_CMD16: begin cmd <= mkcmd(6'd16, 32'd512, 8'hFF); cmd_ext <= 1'b0; ret <= Q_CMD16_C; q <= Q_C_SP; end
                Q_CMD16_C: begin
                    if (r1 != 8'h00) begin err <= ERR_CMD16; q <= Q_FAIL; end
                    else begin fast <= 1'b1; sd_cs_n <= 1'b1; state <= S_READY; q <= Q_IDLE; end
                end

                // ── recording ──
                Q_CMD25: begin cmd <= mkcmd(6'd25, card_addr, 8'hFF); cmd_ext <= 1'b0; ret <= Q_CMD25_C; q <= Q_C_SP; end
                Q_CMD25_C: begin
                    if (r1 != 8'h00) begin err <= ERR_CMD25; q <= Q_FAIL; end
                    else begin hdr_sector <= 1'b1; q <= Q_BLK_TOKEN; end
                end
                Q_BLK_WAIT: begin                  // a data sector waits for 82 frames, or ends the session
                    if (stop_req || at_max) begin
                        armed <= 1'b0; state <= S_STOPPING; q <= Q_STOP_TOKEN;
                    end else if (settle == 2'd0 && count != {(FIFO_AW+1){1'b0}} && rd_data[48]) begin
                        rd_index <= rd_index + rd_data[31:0];   // a gap marker at the head
                        pop <= 1'b1; settle <= 2'd3;
                    end else if (settle == 2'd0 && count >= FPS[FIFO_AW:0]) begin
                        first_frame <= rd_index;
                        s_dropped <= dropped;
                        hdr_sector <= 1'b0; cut <= 1'b0; nframes <= 7'd0;
                        q <= Q_BLK_TOKEN;
                    end
                end
                Q_BLK_TOKEN: begin
                    if (!pend) begin txb <= 8'hFC; go <= 1'b1; pend <= 1'b1; end
                    else if (done) begin pend <= 1'b0; bi <= 10'd0; fb <= 3'd0; q <= Q_BLK_DATA; end
                end
                Q_BLK_DATA: begin
                    if (!pend) begin
                        if (!hdr_sector && bi >= 10'd16 && bi < 10'd508) begin
                            if (fb == 3'd0) begin
                                if (cut || rd_data[48]) begin       // a gap follows: zeros from here
                                    cut <= 1'b1; cur <= 48'd0; txb <= 8'h00;
                                end else begin
                                    txb <= rd_data[7:0]; cur <= rd_data[47:0]; pop <= 1'b1;
                                    rd_index <= rd_index + 32'd1; nframes <= nframes + 7'd1;
                                end
                            end else begin
                                txb <= cur[8*fb +: 8];
                            end
                        end else begin
                            txb <= hdr_byte(bi, hdr_sector);
                        end
                        go <= 1'b1; pend <= 1'b1;
                    end else if (done) begin
                        pend <= 1'b0;
                        if (!hdr_sector && bi >= 10'd16 && bi < 10'd508) fb <= (fb == 3'd5) ? 3'd0 : fb + 3'd1;
                        bi <= bi + 10'd1;
                        if (bi == 10'd511) begin n <= 4'd0; q <= Q_BLK_CRC; end
                    end
                end
                Q_BLK_CRC: begin                   // two CRC bytes (not checked in SPI mode)
                    if (!pend) begin txb <= 8'hFF; go <= 1'b1; pend <= 1'b1; end
                    else if (done) begin
                        pend <= 1'b0; n <= n + 4'd1;
                        if (n == 4'd1) begin n <= 4'd0; q <= Q_BLK_RESP; end
                    end
                end
                Q_BLK_RESP: begin                  // the data response: xxx0_0101 = accepted
                    if (!pend) begin txb <= 8'hFF; go <= 1'b1; pend <= 1'b1; end
                    else if (done) begin
                        pend <= 1'b0; n <= n + 4'd1;
                        if (rxb != 8'hFF) begin
                            if (rxb[4:0] == 5'b00101) begin polls <= 21'd0; q <= Q_BLK_BUSY; end
                            else begin err <= ERR_DATA; q <= Q_FAIL; end
                        end else if (n == 4'd8) begin err <= ERR_DATA; q <= Q_FAIL; end
                    end
                end
                Q_BLK_BUSY: begin                  // MISO held low while the card writes
                    if (!pend) begin txb <= 8'hFF; go <= 1'b1; pend <= 1'b1; end
                    else if (done) begin
                        pend <= 1'b0; polls <= polls + 21'd1;
                        if (rxb == 8'hFF) begin
                            if (!hdr_sector) sectors <= sectors + 32'd1;
                            q <= Q_BLK_WAIT;
                        end else if (polls == BUSY_BYTES[20:0]) begin err <= ERR_BUSY; q <= Q_FAIL; end
                    end
                end
                Q_STOP_TOKEN: begin
                    if (!pend) begin txb <= 8'hFD; go <= 1'b1; pend <= 1'b1; end
                    else if (done) begin pend <= 1'b0; q <= Q_STOP_GAP; end
                end
                Q_STOP_GAP: begin                  // one byte before the card shows busy
                    if (!pend) begin txb <= 8'hFF; go <= 1'b1; pend <= 1'b1; end
                    else if (done) begin pend <= 1'b0; polls <= 21'd0; q <= Q_STOP_BUSY; end
                end
                Q_STOP_BUSY: begin
                    if (!pend) begin txb <= 8'hFF; go <= 1'b1; pend <= 1'b1; end
                    else if (done) begin
                        pend <= 1'b0; polls <= polls + 21'd1;
                        if (rxb == 8'hFF) begin sd_cs_n <= 1'b1; state <= S_READY; q <= Q_IDLE; end
                        else if (polls == BUSY_BYTES[20:0]) begin err <= ERR_BUSY; q <= Q_FAIL; end
                    end
                end
                // ── reading one sector into rbuf ──
                Q_RD_CMD: begin cmd <= mkcmd(6'd17, rd_addr, 8'hFF); cmd_ext <= 1'b0; ret <= Q_RD_C; q <= Q_C_SP; end
                Q_RD_C: begin
                    if (r1 != 8'h00) begin err <= ERR_CMD17; q <= Q_FAIL; end
                    else begin polls <= 21'd0; q <= Q_RD_TOKEN; end
                end
                Q_RD_TOKEN: begin                  // 0xFE starts the data; 0000_xxxx is an error token
                    if (!pend) begin txb <= 8'hFF; go <= 1'b1; pend <= 1'b1; end
                    else if (done) begin
                        pend <= 1'b0; polls <= polls + 21'd1;
                        if (rxb == 8'hFE) begin bi <= 10'd0; q <= Q_RD_DATA; end
                        else if (rxb[7:4] == 4'd0 || polls == BUSY_BYTES[20:0]) begin err <= ERR_READ; q <= Q_FAIL; end
                    end
                end
                Q_RD_DATA: begin
                    if (!pend) begin txb <= 8'hFF; go <= 1'b1; pend <= 1'b1; end
                    else if (done) begin
                        pend <= 1'b0;
                        rbuf_we <= 1'b1; rbuf_wa <= bi[8:0]; rbuf_wd <= rxb;
                        bi <= bi + 10'd1;
                        if (bi == 10'd511) begin n <= 4'd0; q <= Q_RD_CRC; end
                    end
                end
                Q_RD_CRC: begin
                    if (!pend) begin txb <= 8'hFF; go <= 1'b1; pend <= 1'b1; end
                    else if (done) begin
                        pend <= 1'b0; n <= n + 4'd1;
                        if (n == 4'd1) begin sd_cs_n <= 1'b1; state <= S_READY; q <= Q_IDLE; end
                    end
                end

                Q_FAIL: begin                      // INIT starts over from Q_IDLE
                    armed <= 1'b0; sd_cs_n <= 1'b1; state <= S_ERR; q <= Q_IDLE;
                end

                // ── a command: spacer, 6 bytes, R1 (polled up to 9 bytes), 4 more bytes when cmd_ext ──
                Q_C_SP: begin
                    if (!pend) begin txb <= 8'hFF; go <= 1'b1; pend <= 1'b1; end
                    else if (done) begin pend <= 1'b0; n <= 4'd0; q <= Q_C_BYTE; end
                end
                Q_C_BYTE: begin
                    if (!pend) begin txb <= cmd[47:40]; go <= 1'b1; pend <= 1'b1; end
                    else if (done) begin
                        pend <= 1'b0; cmd <= {cmd[39:0], 8'hFF}; n <= n + 4'd1;
                        if (n == 4'd5) begin n <= 4'd0; q <= Q_C_R1; end
                    end
                end
                Q_C_R1: begin
                    if (!pend) begin txb <= 8'hFF; go <= 1'b1; pend <= 1'b1; end
                    else if (done) begin
                        pend <= 1'b0; n <= n + 4'd1;
                        if (!rxb[7]) begin r1 <= rxb; n <= 4'd0; q <= cmd_ext ? Q_C_EXT : ret; end
                        else if (n == 4'd8) begin r1 <= 8'hFF; q <= ret; end
                    end
                end
                Q_C_EXT: begin
                    if (!pend) begin txb <= 8'hFF; go <= 1'b1; pend <= 1'b1; end
                    else if (done) begin
                        pend <= 1'b0; r32 <= {r32[23:0], rxb}; n <= n + 4'd1;
                        if (n == 4'd3) q <= ret;
                    end
                end
                default: q <= Q_FAIL;
            endcase
        end
    end
endmodule
`default_nettype wire
