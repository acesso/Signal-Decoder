// DDR3 bench (design 0.10): measures what the core board's DDR3 really does
// through Gowin's controller (DDR3_Memory_Interface_Top, 1:4, ~99.6 MHz user
// clock, 128-bit beats), driven by the S3 over the SPI link.
//
// A run: count commands of (beats_m1 + 1) beats each, at consecutive
// addresses from 0 (a beat is 128 bits = 8 words of 16 bits; the address
// counts words and wraps at 128 MB). Every beat carries a pattern made from
// its own address, so reads are checked without storing anything.
//   op 0  write
//   op 1  read, commands pipelined (up to 8 outstanding), every beat checked
//   op 2  read, one command at a time: latency from the command to its first beat
// fast 1: a command or a beat counts as taken in the cycle its ready is high
//         (valid/ready); fast 0: a one-clock pulse after ready was seen, then
//         a clock's gap (Sipeed's tester does this). Reads tell which works.
// Results (stable once busy falls): cycles of the user clock from the start to
// the last command taken (writes) or the last beat in (reads), beats in, beats
// that did not match, the shortest and longest latency (op 2).
`timescale 1ns/1ps
`default_nettype none
module ddr_bench (
    input  wire         clk,            // the controller's user clock
    input  wire         rst,
    input  wire         calib,          // init_calib_complete
    input  wire         start_tog,      // from another clock domain: a run starts on each toggle
    input  wire [1:0]   op,
    input  wire         fast,
    input  wire [5:0]   beats_m1,
    input  wire [23:0]  count,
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
    // results
    output reg          busy,
    output reg          done_tog,
    output reg  [31:0]  cycles,
    output reg  [31:0]  beats_in,
    output reg  [31:0]  errors,
    output reg  [15:0]  lat_min,
    output reg  [15:0]  lat_max
);
    localparam [2:0] CMD_WR = 3'd0, CMD_RD = 3'd1;

    // the start, from the S3's clock domain
    reg [2:0] st_s;
    always @(posedge clk) st_s <= {st_s[1:0], start_tog};
    wire start = st_s[2] ^ st_s[1];

    // the run's settings, latched at the start
    reg [1:0]  r_op;
    reg        r_fast;
    reg [5:0]  r_bm1;
    reg [23:0] r_count;
    assign burst_number = r_bm1;

    // the pattern of the beat at word address a
    function [127:0] pat(input [26:0] a);
        reg [31:0] w;
        begin w = {5'd0, a}; pat = {w ^ 32'hA5A5_5A5A, ~w, {w[15:0], w[31:16]}, w ^ {w[7:0], w[31:8]} ^ 32'h3C3C_C3C3}; end
    endfunction

    // word address -> the controller's {bank, row, column} (as Sipeed's tester)
    function [27:0] map(input [26:0] a);
        map = {1'b0, a[12:10], a[26:13], a[9:0]};
    endfunction

    localparam [2:0] S_IDLE = 3'd0, S_WDATA = 3'd1, S_WCMD = 3'd2, S_RD = 3'd3, S_LAT = 3'd4, S_DONE = 3'd5;
    reg [2:0]  st;
    reg [26:0] a_cmd;               // the next command's address
    reg [26:0] a_beat;              // the next write beat's address
    reg [5:0]  k;                   // beats pushed for this command
    reg [23:0] issued, done_cmds;   // commands taken; reads: commands whose beats all came in
    reg [26:0] a_rx;                // the address the next read beat should carry
    reg [5:0]  k_rx;
    reg        p_en;                // safe mode: the pulse
    reg        gap;
    reg [15:0] lat;
    reg        lat_wait;
    reg [23:0] left;                // commands not yet taken
    reg        left_nz;             // left != 0, registered (timing)
    reg [3:0]  outst;               // read commands taken whose beats are not all in (at most 8)
    reg        calib_r;
    wire [26:0] step = {18'd0, r_bm1 + 6'd1, 3'd0};     // words a command moves

    // what is offered this clock
    wire want_wdata = (st == S_WDATA);
    wire want_cmd   = (st == S_WCMD) ||
                      (st == S_RD  && left_nz && !outst[3]) ||
                      (st == S_LAT && left_nz && outst == 4'd0 && !lat_wait);
    assign wr_data_en  = r_fast ? (want_wdata && wr_data_rdy) : (want_wdata && p_en);
    assign wr_data_end = wr_data_en;                    // every beat is a whole BL8 burst
    assign wr_data     = pat(a_beat);
    assign cmd_en      = r_fast ? (want_cmd && cmd_ready) : (want_cmd && p_en);
    assign addr        = map(a_cmd);
    wire wtaken = wr_data_en;
    wire ctaken = cmd_en;

    // the read check, two clocks behind (timing): four 32-bit compares, then their OR
    reg         v_q, v_q2;
    reg [127:0] d_q, e_q;
    reg [3:0]   mm;
    always @(posedge clk) begin
        v_q <= rd_data_valid && busy;
        d_q <= rd_data;
        e_q <= pat(a_rx);
        v_q2 <= v_q;
        mm <= {d_q[127:96] != e_q[127:96], d_q[95:64] != e_q[95:64], d_q[63:32] != e_q[63:32], d_q[31:0] != e_q[31:0]};
    end

    always @(posedge clk) begin
        if (rst) begin
            st <= S_IDLE; busy <= 1'b0; done_tog <= 1'b0; cmd <= CMD_WR; p_en <= 1'b0; gap <= 1'b0;
            cycles <= 32'd0; beats_in <= 32'd0; errors <= 32'd0; lat_min <= 16'hFFFF; lat_max <= 16'd0;
            r_op <= 2'd0; r_fast <= 1'b0; r_bm1 <= 6'd0; r_count <= 24'd0;
            a_cmd <= 27'd0; a_beat <= 27'd0; k <= 6'd0; issued <= 24'd0; done_cmds <= 24'd0;
            a_rx <= 27'd0; k_rx <= 6'd0; lat <= 16'd0; lat_wait <= 1'b0;
            left <= 24'd0; left_nz <= 1'b0; outst <= 4'd0; calib_r <= 1'b0;
        end else begin
            calib_r <= calib;
            // commands left and outstanding (registered flags for want_cmd)
            if (ctaken) begin left <= left - 24'd1; left_nz <= (left != 24'd1); end
            outst <= outst + (ctaken && cmd == CMD_RD ? 4'd1 : 4'd0) - (rd_data_valid && busy && k_rx == r_bm1 ? 4'd1 : 4'd0);
            // safe mode's pulse: one clock after ready was seen, then a clock's gap
            if (!r_fast) begin
                if (p_en) begin p_en <= 1'b0; gap <= 1'b1; end
                else if (gap) gap <= 1'b0;
                else if ((want_wdata && wr_data_rdy) || (want_cmd && cmd_ready)) p_en <= 1'b1;
            end
            if (busy && st != S_DONE) cycles <= cycles + 32'd1;
            // read beats coming in (ops 1 and 2)
            if (rd_data_valid && busy) begin
                beats_in <= beats_in + 32'd1;
                a_rx <= a_rx + 27'd8;
                if (k_rx == r_bm1) begin k_rx <= 6'd0; done_cmds <= done_cmds + 24'd1; end
                else k_rx <= k_rx + 6'd1;
                if (lat_wait) begin
                    lat_wait <= 1'b0;
                    if (lat < lat_min) lat_min <= lat;
                    if (lat > lat_max) lat_max <= lat;
                end
            end
            if (v_q2 && mm != 4'd0) errors <= errors + 32'd1;
            if (lat_wait) lat <= lat + 16'd1;
            case (st)
                S_IDLE: if (start && calib_r) begin
                    r_op <= op; r_fast <= fast; r_bm1 <= beats_m1; r_count <= count;
                    busy <= 1'b1; cycles <= 32'd0; beats_in <= 32'd0; errors <= 32'd0;
                    lat_min <= 16'hFFFF; lat_max <= 16'd0; lat_wait <= 1'b0;
                    a_cmd <= 27'd0; a_beat <= 27'd0; a_rx <= 27'd0; k <= 6'd0; k_rx <= 6'd0;
                    issued <= 24'd0; done_cmds <= 24'd0; p_en <= 1'b0; gap <= 1'b0;
                    left <= count; left_nz <= (count != 24'd0); outst <= 4'd0;
                    cmd <= (op == 2'd0) ? CMD_WR : CMD_RD;
                    st <= (count == 24'd0) ? S_DONE : (op == 2'd0) ? S_WDATA : (op == 2'd1) ? S_RD : S_LAT;
                end
                S_WDATA: if (wtaken) begin
                    a_beat <= a_beat + 27'd8;
                    if (k == r_bm1) begin k <= 6'd0; st <= S_WCMD; end
                    else k <= k + 6'd1;
                end
                S_WCMD: if (ctaken) begin
                    a_cmd <= a_cmd + step; issued <= issued + 24'd1;
                    st <= (left == 24'd1) ? S_DONE : S_WDATA;
                end
                S_RD: begin
                    if (ctaken) begin a_cmd <= a_cmd + step; issued <= issued + 24'd1; end
                    if (done_cmds == r_count) st <= S_DONE;
                end
                S_LAT: begin
                    if (ctaken) begin a_cmd <= a_cmd + step; issued <= issued + 24'd1; lat_wait <= 1'b1; lat <= 16'd0; end
                    if (done_cmds == r_count) st <= S_DONE;
                end
                S_DONE: if (!v_q && !v_q2) begin busy <= 1'b0; done_tog <= ~done_tog; st <= S_IDLE; end   // the last check went in
                default: st <= S_IDLE;
            endcase
        end
    end
endmodule
`default_nettype wire
