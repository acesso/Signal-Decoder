// The I/Q history (design 0.11): the last 60 s of the WM8782's frames in the
// DDR3, a ring, and reads of it for the S3 (clips) and, later, the monitor.
// Runs in the DDR3 controller's user clock; the frames and the S3's requests
// come from the system clock with toggle handshakes (their data is held
// steady far longer than the synchronizers take).
//
// A frame is stored as {Q << 8, I << 8}, 32-bit two's complement each (the
// 24-bit samples at full scale); two frames are one 128-bit beat, the first
// in the low half. Frames are written 16 at a time (one 8-beat command). The
// ring holds RING_BEATS beats (60 s at 96 kHz: 2,880,000) and wraps.
// Frame numbers are the I2S receiver's (FRAMES): the ring's first frame is
// f0, the next one to come in is head; frame f (f0 <= f < head, and within
// the last 60 s) is at beat ((f - f0) / 2) mod RING_BEATS, the low half when
// f - f0 is even.
//
// A read: 8 beats (128 bytes) from a beat of the ring into rbuf, little-endian
// (bytes 0-3 the first frame's I, 4-7 its Q, ...: a WAV's int32 stereo order).
// The writer goes first; a read waits for it (one command each).
//
// A stream (0.16, rd_stream at the request): rbuf is two halves of 8 beats. Both
// are filled from rd_beat on (half 0, then half 1 at rd_beat + 8), and each time
// the S3 has read a half (cons_tog) that half is filled again with the next 8
// beats, following the ring's wrap: the S3 reads on without asking. under: the
// S3 moved into a half not filled yet (sticky until the next request).
// rd_done_tog toggles once per request, when half 0 is in.
`timescale 1ns/1ps
`default_nettype none
module iq_ring #(
    parameter integer RING_BEATS = 2_880_000,
    parameter integer NS = 4,                   // tracking slots (trk_chan)
    parameter [21:0]  SLOT_BASE = 22'h2C0000,   // their rings, 65536 beats each
    parameter integer SLOT_BEATS = 65536
) (
    input  wire         clk,            // the DDR3 user clock
    input  wire         rst,
    input  wire         calib,
    input  wire         enable,         // (system clock, steady)
    // frames from the system clock: a toggle per frame, the data steady until the next
    input  wire         fr_tog,
    input  wire [79:0]  fr_data,        // {frame number, I, Q}
    // read requests from the system clock
    input  wire         rd_tog,
    input  wire [21:0]  rd_beat,
    input  wire         rd_stream,      // (steady at rd_tog) a stream, not one read
    input  wire [2:0]   rd_region,      // (steady at rd_tog) 0 the I/Q ring, 1..NS slot 0..NS-1's ring: a stream wraps in it
    // the tracking slots' beats (trk_chan, system clock): a toggle per beat, data and address held
    // until s_ack follows it (written)
    input  wire              s_tog,
    input  wire [127:0]      s_data,
    input  wire [21:0]       s_addr,
    output wire              s_ack,
    input  wire         cons_tog,       // a toggle: the S3 has read a half (a stream)
    // block reads for the monitor (mon_fft, same clock): a toggle asks for the 8 beats at m_beat
    input  wire         m_tog,
    input  wire [21:0]  m_beat,
    output wire         m_valid,
    output reg          m_done,
    // the controller's user side
    input  wire         cmd_ready,
    output reg  [2:0]   cmd,
    output wire         cmd_en,
    output wire [27:0]  addr,
    input  wire         wr_data_rdy,
    output wire [127:0] wr_data,
    output wire         wr_data_en,
    output wire         wr_data_end,
    input  wire [127:0] rd_data,
    input  wire         rd_data_valid,
    output wire [5:0]   burst_number,
    // state, for the system clock (published with pub_tog; steady between toggles)
    output reg          pub_tog,
    output reg  [31:0]  head,           // the next frame number to come in
    output reg  [31:0]  f0,             // the ring's first frame
    output reg          running,
    output reg  [15:0]  lost,           // frames dropped (the writer was late)
    output reg          rd_done_tog,
    output reg  [2047:0] rbuf,          // two halves of 8 beats (one read: half 0)
    output reg          under,          // a stream ran dry (sticky until the next request)
    output wire [2:0]   arb            // the arbiter's state (MON_STAT)
);
    localparam [2:0] CMD_WR = 3'd0, CMD_RD = 3'd1;
    reg  [5:0] bn;                      // beats a command - 1: 8 (the frames, reads), 1 (a slot's beat)
    assign burst_number = bn;

    // ── the handshakes in ──
    reg [2:0] fr_s, rd_s, en_s, cs_s;
    always @(posedge clk) begin fr_s <= {fr_s[1:0], fr_tog}; rd_s <= {rd_s[1:0], rd_tog}; en_s <= {en_s[1:0], enable}; cs_s <= {cs_s[1:0], cons_tog}; end
    wire fr_new = fr_s[2] ^ fr_s[1];
    wire rd_new = rd_s[2] ^ rd_s[1];
    wire cons_new = cs_s[2] ^ cs_s[1];
    // the slots' beats: the synchronized toggle; s_seen, the last written, is the acknowledgement
    reg st_s1, st_s2, st_s3, s_seen;
    always @(posedge clk) begin st_s1 <= s_tog; st_s2 <= st_s1; st_s3 <= st_s2; end
    wire s_pend = st_s3 ^ s_seen;
    assign s_ack = s_seen;
    // registered (timing): s_cool keeps the just-written beat's stale pending flag from writing it twice
    reg [1:0] s_cool;
    reg       s_any_r;
    always @(posedge clk) s_any_r <= s_pend;

    // ── packing: 16 frames into 8 beats ──
    reg [127:0] wbuf [0:7];
    reg [3:0]   nfr;                    // frames packed in wbuf (0..15)
    reg         full;                   // wbuf holds 16 frames waiting for the writer
    reg [21:0]  wbeat;                  // the beat the next 8-beat write goes to
    reg [31:0]  fr_num;
    wire [63:0] fr64 = {fr_data[23:0], 8'd0, fr_data[47:24], 8'd0};   // {Q << 8, I << 8}

    // ── the arbiter: one command at a time, the writer first ──
    localparam [3:0] A_IDLE = 4'd0, A_WDATA = 4'd1, A_WCMD = 4'd2, A_RCMD = 4'd3, A_RDATA = 4'd4, A_MCMD = 4'd5, A_MDATA = 4'd6,
                     A_SDATA = 4'd9, A_SLD = 4'd8;  // a slot's beat: loaded, offered (then A_WCMD)
    // A_WDATA and A_SDATA are the only states with ast[2:0] = 1 (timing, 0.18: the write enable
    // goes straight into the DDR3 controller's FIFO, one LUT with wr_data_rdy)
    reg m_seen;                         // the last monitor toggle served
    reg [3:0]  ast;
    assign m_valid = (ast == A_MDATA) && rd_data_valid;
    assign arb = ast[2:0];
    reg [2:0]  k;                       // beat within the command
    // the reads (fills of rbuf's halves)
    reg [1:0]  nfill;                   // fills to do
    reg        fhalf;                   // the half the next fill goes to
    reg        chalf;                   // the half the current fill goes to
    reg [21:0] rbeat;                   // the beat the next fill reads
    reg [1:0]  avail;                   // halves filled and not yet read (a stream)
    reg        stream_r, first_pend, stale, slotw;
    reg [21:0] reg_lo, reg_hi;                // the stream's region: [reg_lo, reg_hi)
    wire [21:0] rnext = (rbeat + 22'd8 >= reg_hi) ? reg_lo : rbeat + 22'd8;
    wire       rfill_done = (ast == A_RDATA) && rd_data_valid && (k == 3'd7) && !stale;
    reg [21:0] cbeat;                   // the current command's beat
    function [27:0] map(input [21:0] b);   // beat -> word address -> {bank, row, column}, as Sipeed's tester
        reg [26:0] a;
        begin a = {2'b0, b, 3'b000}; map = {1'b0, a[12:10], a[26:13], a[9:0]}; end
    endfunction
    assign addr        = map(cbeat);
    reg [127:0] wd_q;                   // the beat on offer: wbuf[k], loaded ahead (timing)
    assign wr_data     = wd_q;
    assign wr_data_en  = (ast[2:0] == 3'd1) && wr_data_rdy;
    assign wr_data_end = wr_data_en;
    assign cmd_en      = (ast == A_WCMD || ast == A_RCMD || ast == A_MCMD) && cmd_ready;

    reg calib_r;
    integer i;
    always @(posedge clk) begin
        calib_r <= calib;
        if (rst) begin
            nfr <= 4'd0; full <= 1'b0; wbeat <= 22'd0; ast <= A_IDLE; k <= 3'd0; nfill <= 2'd0; fhalf <= 1'b0; chalf <= 1'b0;
            bn <= 6'd7; s_seen <= st_s3; s_cool <= 2'd0; slotw <= 1'b0; reg_lo <= 22'd0; reg_hi <= RING_BEATS;
            avail <= 2'd0; stream_r <= 1'b0; first_pend <= 1'b0; stale <= 1'b0; under <= 1'b0;
            rbeat <= 22'd0; cbeat <= 22'd0; cmd <= CMD_WR; pub_tog <= 1'b0; head <= 32'd0; f0 <= 32'd0;
            running <= 1'b0; lost <= 16'd0; rd_done_tog <= 1'b0; fr_num <= 32'd0; m_seen <= 1'b0; m_done <= 1'b0;
        end else begin
            m_done <= 1'b0;
            if (s_cool != 2'd0) s_cool <= s_cool - 2'd1;
            // a frame in
            if (fr_new && calib_r && en_s[2]) begin
                if (full) lost <= lost + 16'd1;          // the writer is late: this frame is lost
                else begin
                    if (!running) begin running <= 1'b1; f0 <= fr_data[79:48]; head <= fr_data[79:48]; nfr <= 4'd0; end   // head with f0: none stored yet
                    if (nfr[0] == 1'b0 || !running) wbuf[running ? nfr[3:1] : 3'd0][63:0] <= fr64;
                    else wbuf[nfr[3:1]][127:64] <= fr64;
                    fr_num <= fr_data[79:48];
                    if (running && nfr == 4'd15) begin full <= 1'b1; nfr <= 4'd0; end
                    else nfr <= running ? nfr + 4'd1 : 4'd1;
                end
            end
            // the reads: a request starts afresh (a fill under way is let finish, its data unused)
            if (rd_new) begin
                nfill <= rd_stream ? 2'd2 : 2'd1; fhalf <= 1'b0; rbeat <= rd_beat; avail <= 2'd0;
                if (rd_region == 3'd0 || rd_region > NS) begin reg_lo <= 22'd0; reg_hi <= RING_BEATS; end
                else begin
                    reg_lo <= SLOT_BASE + ({19'd0, rd_region} - 22'd1) * SLOT_BEATS;
                    reg_hi <= SLOT_BASE + {19'd0, rd_region} * SLOT_BEATS;
                end
                stream_r <= rd_stream; first_pend <= 1'b1; under <= 1'b0;
                if (ast == A_RCMD || ast == A_RDATA) stale <= 1'b1;
            end else begin
                // a fill done and a half read may meet in one clock
                nfill <= nfill + ((cons_new && stream_r) ? 2'd1 : 2'd0) - (rfill_done ? 2'd1 : 2'd0);
                avail <= avail + (rfill_done ? 2'd1 : 2'd0) - ((cons_new && stream_r && (avail != 2'd0 || rfill_done)) ? 2'd1 : 2'd0);
                if (cons_new && stream_r && avail + (rfill_done ? 2'd1 : 2'd0) < 2'd2) under <= 1'b1;   // the other half was not in
                if (rfill_done) begin
                    fhalf <= ~fhalf;
                    rbeat <= rnext;
                    if (first_pend) begin first_pend <= 1'b0; rd_done_tog <= ~rd_done_tog; end
                end
            end
            case (ast)
                A_IDLE: if (full) begin
                    ast <= A_WDATA; k <= 3'd0; cbeat <= wbeat; cmd <= CMD_WR; wd_q <= wbuf[0]; bn <= 6'd7; slotw <= 1'b0;
                end else if (s_any_r && s_cool == 2'd0) begin        // a slot's beat: one-beat write
                    ast <= A_SLD; bn <= 6'd0; cmd <= CMD_WR; slotw <= 1'b1;
                end else if (nfill != 2'd0 && !rd_new) begin
                    ast <= A_RCMD; k <= 3'd0; cbeat <= rbeat; cmd <= CMD_RD; chalf <= fhalf; bn <= 6'd7;
                end else if (m_tog != m_seen) begin
                    ast <= A_MCMD; k <= 3'd0; cbeat <= m_beat; cmd <= CMD_RD; m_seen <= m_tog; bn <= 6'd7;
                end
                A_SLD: begin wd_q <= s_data; cbeat <= s_addr; ast <= A_SDATA; end
                A_SDATA: if (wr_data_en) ast <= A_WCMD;
                A_WDATA: if (wr_data_en) begin
                    if (k == 3'd7) ast <= A_WCMD;
                    k <= k + 3'd1;
                    wd_q <= wbuf[k + 3'd1];
                end
                A_WCMD: if (cmd_en) begin
                    if (slotw) begin s_seen <= ~s_seen; s_cool <= 2'd3; end
                    else begin
                        full <= 1'b0;
                        wbeat <= (wbeat + 22'd8 >= RING_BEATS) ? 22'd0 : wbeat + 22'd8;
                        head <= fr_num + 32'd1;
                        pub_tog <= ~pub_tog;
                    end
                    ast <= A_IDLE;
                end
                A_RCMD: if (cmd_en) ast <= A_RDATA;
                A_MCMD: if (cmd_en) ast <= A_MDATA;
                A_MDATA: if (rd_data_valid) begin
                    k <= k + 3'd1;
                    if (k == 3'd7) begin m_done <= 1'b1; ast <= A_IDLE; end
                end
                A_RDATA: if (rd_data_valid) begin
                    for (i = 0; i < 16; i = i + 1) if ({chalf, k} == i) rbuf[i * 128 +: 128] <= rd_data;
                    k <= k + 3'd1;
                    if (k == 3'd7) begin pub_tog <= ~pub_tog; stale <= 1'b0; ast <= A_IDLE; end
                end
                default: ast <= A_IDLE;
            endcase
        end
    end
endmodule
`default_nettype wire
