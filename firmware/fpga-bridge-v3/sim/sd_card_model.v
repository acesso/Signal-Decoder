// A behavioural microSD card in SPI mode, enough for sd_rec: CMD0, CMD8,
// CMD55/ACMD41 (busy for ACMD41_BUSY tries), CMD58 (SDHC), CMD25 multi-block
// write with the data response and a busy time per block, the stop token.
// Written blocks are kept in `disk` (block number - DISK_BASE).
// Busy per block: busy_bytes[blk] if set, else a short pseudo-random one.
`timescale 1ns/1ps
module sd_card_model #(
    parameter integer ACMD41_BUSY = 3,
    parameter integer DISK_BASE = 1000,
    parameter integer DISK_BLOCKS = 64
) (
    input  wire sclk,
    input  wire cs_n,
    input  wire mosi,
    output reg  miso
);
    reg [7:0] disk [0:DISK_BLOCKS*512-1];
    integer   busy_bytes [0:DISK_BLOCKS-1];

    // outgoing bytes
    reg [7:0] q [0:8191];
    integer   qh = 0, qt = 0;
    task put(input [7:0] b); begin q[qt % 8192] = b; qt = qt + 1; end endtask

    reg [7:0] in_sr, out_sr;
    integer   in_bits = 0, out_bits = 0;
    reg [7:0] cmdb [0:5];
    integer   cmd_n = 0;
    reg       app = 0;
    integer   acmd41_n = 0;
    reg       ready = 0;
    // write mode
    reg       wmode = 0;
    integer   wcount = -1;            // -1: waiting for a token; else data bytes received
    integer   wblock = 0;
    integer   blocks_written = 0, stops = 0, rnd = 12345;

    initial begin miso = 1'b1; out_sr = 8'hFF; for (int i = 0; i < DISK_BLOCKS; i++) busy_bytes[i] = -1; end

    always @(negedge cs_n) begin in_bits = 0; out_bits = 0; end

    task command(input [5:0] idx, input [31:0] arg);
        begin
            put(8'hFF);                   // NCR: one byte
            if (app && idx == 6'd41) begin
                app = 0;
                acmd41_n = acmd41_n + 1;
                if (acmd41_n > ACMD41_BUSY) begin ready = 1; put(8'h00); end else put(8'h01);
            end else begin
                app = 0;
                case (idx)
                    6'd0:  put(8'h01);
                    6'd8:  begin put(8'h01); put(8'h00); put(8'h00); put(8'h01); put(arg[7:0]); end
                    6'd55: begin app = 1; put(ready ? 8'h00 : 8'h01); end
                    6'd58: begin put(8'h00); put(8'hC0); put(8'hFF); put(8'h80); put(8'h00); end   // CCS = 1
                    6'd25: begin put(8'h00); wmode = 1; wcount = -1; wblock = arg; end
                    default: put(8'h04);  // illegal command
                endcase
            end
        end
    endtask

    task got_byte(input [7:0] b);
        integer k, nbusy;
        begin
            if (wmode) begin
                if (wcount < 0) begin
                    if (b == 8'hFC) wcount = 0;
                    else if (b == 8'hFD) begin
                        wmode = 0; stops = stops + 1;
                        put(8'hFF); for (k = 0; k < 5; k++) put(8'h00); put(8'hFF);
                    end
                end else begin
                    if (wcount < 512 && wblock >= DISK_BASE && wblock < DISK_BASE + DISK_BLOCKS)
                        disk[(wblock - DISK_BASE) * 512 + wcount] = b;
                    wcount = wcount + 1;
                    if (wcount == 514) begin          // data and CRC in
                        put(8'hE5);                   // accepted
                        nbusy = (wblock - DISK_BASE >= 0 && wblock - DISK_BASE < DISK_BLOCKS && busy_bytes[wblock - DISK_BASE] >= 0)
                                ? busy_bytes[wblock - DISK_BASE] : 0;
                        if (nbusy == 0) begin rnd = (rnd * 1103515245 + 12345) & 32'h7fffffff; nbusy = 1 + (rnd >> 16) % 40; end
                        for (k = 0; k < nbusy; k++) put(8'h00);
                        put(8'hFF);
                        wblock = wblock + 1; blocks_written = blocks_written + 1;
                        wcount = -1;
                    end
                end
            end else if (cmd_n == 0) begin
                if (b[7:6] == 2'b01) begin cmdb[0] = b; cmd_n = 1; end
            end else begin
                cmdb[cmd_n] = b; cmd_n = cmd_n + 1;
                if (cmd_n == 6) begin
                    cmd_n = 0;
                    command(cmdb[0][5:0], {cmdb[1], cmdb[2], cmdb[3], cmdb[4]});
                end
            end
        end
    endtask

    always @(posedge sclk) if (!cs_n) begin
        in_sr = {in_sr[6:0], mosi};
        in_bits = in_bits + 1;
        if (in_bits == 8) begin in_bits = 0; got_byte(in_sr); end
    end

    // mode 0: the next bit goes out after each falling edge; a new byte after the 8th
    always @(negedge sclk) if (!cs_n) begin
        out_bits = out_bits + 1;
        if (out_bits == 8) begin
            out_bits = 0;
            if (qh != qt) begin out_sr = q[qh % 8192]; qh = qh + 1; end else out_sr = 8'hFF;
            #8 miso = out_sr[7];
            out_sr = {out_sr[6:0], 1'b1};
        end else begin
            #8 miso = out_sr[7];
            out_sr = {out_sr[6:0], 1'b1};
        end
    end
    always @(posedge cs_n) miso = 1'b1;
endmodule
