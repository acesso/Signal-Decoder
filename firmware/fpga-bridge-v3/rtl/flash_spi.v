// The core board's configuration flash (XT25B32, SPI NOR) from user logic:
// the FPGA updates its own bitstream for the S3 (POST /fpga-ota). The MSPI
// pins (CS M9, CLK L10, DI R10, DO P10) are regular IO after configuration
// (use_mspi_as_gpio); the design runs from SRAM, so writing the flash does
// not disturb it. The new design starts on the next reconfiguration (the
// Dock's reconfigure key, B10, or a power cycle).
//
// A 256-byte page buffer between the S3 and the flash: the S3 fills it
// (we/wd, a pointer that moves on) and reads it (rdata at a read pointer,
// next moves it on); rewind puts both pointers back to 0.
//
// Commands (one-clock pulses, taken only when idle):
//   erase  WREN, 64 KB block erase (D8) at addr, wait for WIP to clear
//   prog   WREN, page program (02) of the buffer's 256 bytes at addr, wait
//   read   read (03) of 256 bytes at addr into the buffer
//   id     JEDEC ID (9F) into id
// err: a wait passed ~4 s (cleared by the next command). sr: the last
// status register read. done: the last command finished.
//
// SPI mode 0, SCLK = clk / 8 (13.5 MHz at 108 MHz); a byte takes 64 clocks.
`timescale 1ns/1ps
`default_nettype none
module flash_spi #(
    parameter integer CLK_HZ = 108_000_000
) (
    input  wire        clk,
    input  wire        rst,
    input  wire        erase,
    input  wire        prog,
    input  wire        read,
    input  wire        id_cmd,
    input  wire        rewind,
    input  wire [23:0] addr,
    input  wire        we,
    input  wire [7:0]  wd,
    input  wire        next,
    output reg  [7:0]  rdata,
    output wire        busy,
    output reg         err,
    output reg         done,
    output reg  [7:0]  sr,
    output reg  [23:0] id,
    output reg         f_cs_n,
    output reg         f_clk,
    output reg         f_mosi,
    input  wire        f_miso
);
    localparam integer TIMEOUT = CLK_HZ / 16;   // status reads in ~4 s (64 clocks each)

    localparam [3:0] S_IDLE = 4'd0, S_GAP = 4'd1, S_A2 = 4'd2, S_A1 = 4'd3, S_A0 = 4'd4, S_DATA = 4'd5,
                     S_END = 4'd6, S_POLL = 4'd7, S_LAST = 4'd8, S_DONE = 4'd9, S_BYTE = 4'd10, S_FETCH = 4'd11;
    localparam [1:0] OP_ERASE = 2'd0, OP_PROG = 2'd1, OP_READ = 2'd2, OP_ID = 2'd3;
    reg [3:0]  st, ret;
    reg [1:0]  op;
    reg [23:0] a;
    reg [8:0]  cnt;
    reg [31:0] tmo;
    reg [3:0]  gap;
    reg        after_wren;
    wire       idle = (st == S_IDLE);
    assign busy = !idle;

    // ── the page buffer ──
    reg [7:0] mem [0:255];
    reg [7:0] wp, rp, bi;             // the S3's write and read pointers; the SPI side's index
    reg       bwe;                    // the SPI side writes mem[bwa]
    reg [7:0] bwa, bwd;
    wire [7:0] ra = idle ? rp : bi;
    reg [7:0] mq;
    always @(posedge clk) begin
        if (idle && we) mem[wp] <= wd;
        else if (bwe) mem[bwa] <= bwd;
        mq <= mem[ra];
        rdata <= mq;
    end

    // ── one byte out and in, mode 0 ──
    reg       bgo, bbusy;
    reg [7:0] btx, bsh, brx;
    reg [1:0] bdiv;
    reg [3:0] bn;                     // clock edges left: 16 a byte
    always @(posedge clk) begin
        if (rst) begin
            bbusy <= 1'b0; f_clk <= 1'b0; f_mosi <= 1'b0; bdiv <= 2'd0; bn <= 4'd0; bsh <= 8'd0; brx <= 8'd0;
        end else if (bgo && !bbusy) begin
            bbusy <= 1'b1; bn <= 4'd15; bdiv <= 2'd0;
            f_mosi <= btx[7]; bsh <= {btx[6:0], 1'b0};
        end else if (bbusy) begin
            bdiv <= bdiv + 2'd1;
            if (bdiv == 2'd3) begin
                f_clk <= ~f_clk;
                if (!f_clk) brx <= {brx[6:0], f_miso};                          // rising edge: sample
                else begin f_mosi <= bsh[7]; bsh <= {bsh[6:0], 1'b0}; end       // falling edge: the next bit
                if (bn == 4'd0) bbusy <= 1'b0;
                else bn <= bn - 4'd1;
            end
        end
    end

    // ── the command sequencer ──
    always @(posedge clk) begin
        bgo <= 1'b0; bwe <= 1'b0;
        if (idle && we) wp <= wp + 8'd1;
        if (idle && next) rp <= rp + 8'd1;
        if (rewind) begin wp <= 8'd0; rp <= 8'd0; end
        if (rst) begin
            st <= S_IDLE; f_cs_n <= 1'b1; err <= 1'b0; done <= 1'b0; sr <= 8'd0; id <= 24'd0;
            wp <= 8'd0; rp <= 8'd0; bi <= 8'd0; after_wren <= 1'b0; tmo <= 32'd0; cnt <= 9'd0;
            op <= OP_ID; a <= 24'd0; ret <= S_IDLE; btx <= 8'd0; gap <= 4'd0; bwa <= 8'd0; bwd <= 8'd0;
        end else case (st)
            S_IDLE: if (erase || prog || read || id_cmd) begin
                op <= erase ? OP_ERASE : prog ? OP_PROG : read ? OP_READ : OP_ID;
                a <= addr; err <= 1'b0; done <= 1'b0; bi <= 8'd0;
                after_wren <= erase || prog;
                cnt <= read ? 9'd256 : 9'd3;
                f_cs_n <= 1'b0;
                btx <= (erase || prog) ? 8'h06 : read ? 8'h03 : 8'h9F; bgo <= 1'b1;
                ret <= (erase || prog) ? S_END : read ? S_A2 : S_DATA;
                st <= S_BYTE;
            end
            S_BYTE: if (!bgo && !bbusy) st <= ret;
            S_END: begin f_cs_n <= 1'b1; gap <= 4'd15; st <= S_GAP; end
            S_GAP: if (gap != 4'd0) gap <= gap - 4'd1;
                else if (after_wren) begin                                       // WREN went: the operation
                    after_wren <= 1'b0; f_cs_n <= 1'b0; cnt <= 9'd256;
                    btx <= (op == OP_ERASE) ? 8'hD8 : 8'h02; bgo <= 1'b1; ret <= S_A2; st <= S_BYTE;
                end else if (op == OP_ERASE || op == OP_PROG) begin              // it went: wait for WIP
                    tmo <= 32'd0; f_cs_n <= 1'b0;
                    btx <= 8'h05; bgo <= 1'b1; ret <= S_POLL; st <= S_BYTE;
                end else st <= S_DONE;
            S_A2: begin btx <= a[23:16]; bgo <= 1'b1; ret <= S_A1; st <= S_BYTE; end
            S_A1: begin btx <= a[15:8];  bgo <= 1'b1; ret <= S_A0; st <= S_BYTE; end
            S_A0: begin
                btx <= a[7:0]; bgo <= 1'b1; st <= S_BYTE;
                ret <= (op == OP_ERASE) ? S_END : (op == OP_PROG) ? S_FETCH : S_DATA;
                bi <= 8'd0;
            end
            S_FETCH: st <= S_DATA;                                                // mq = mem[bi] by now
            S_DATA: if (op == OP_PROG) begin
                    if (cnt == 9'd0) st <= S_END;
                    else begin
                        cnt <= cnt - 9'd1; bi <= bi + 8'd1;
                        btx <= mq; bgo <= 1'b1; ret <= S_FETCH; st <= S_BYTE;
                    end
                end else begin                                                    // read or ID: clock bytes in
                    if (cnt != (op == OP_READ ? 9'd256 : 9'd3)) begin            // brx holds the previous byte
                        if (op == OP_READ) begin bwe <= 1'b1; bwa <= bi; bwd <= brx; bi <= bi + 8'd1; end
                        else id <= {id[15:0], brx};
                    end
                    cnt <= cnt - 9'd1;
                    btx <= 8'h00; bgo <= 1'b1; ret <= (cnt == 9'd1) ? S_LAST : S_DATA; st <= S_BYTE;
                end
            S_LAST: begin                                                         // the last byte in
                if (op == OP_READ) begin bwe <= 1'b1; bwa <= bi; bwd <= brx; end
                else id <= {id[15:0], brx};
                st <= S_END;
            end
            S_POLL: begin                                                         // the status register, until WIP clears
                if (tmo != 32'd0) sr <= brx;                                      // (the first byte is the opcode's)
                tmo <= tmo + 32'd1;
                if (tmo != 32'd0 && !brx[0]) st <= S_DONE;
                else if (tmo >= TIMEOUT) begin err <= 1'b1; st <= S_DONE; end
                else begin btx <= 8'h00; bgo <= 1'b1; ret <= S_POLL; st <= S_BYTE; end
            end
            S_DONE: begin f_cs_n <= 1'b1; done <= 1'b1; st <= S_IDLE; end
            default: st <= S_IDLE;
        endcase
    end
endmodule
`default_nettype wire
