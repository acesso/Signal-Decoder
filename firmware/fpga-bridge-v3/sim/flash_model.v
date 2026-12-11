// A behavioural SPI NOR (mode 0) for tb_flash and tb_bridge: 06 WREN,
// 05 RDSR, 9F JEDEC ID (0B 40 16), 03 read, 02 page program (wraps in the
// page, needs WREN, ANDs into the array), D8 64 KB erase (needs WREN). Only
// the first 128 KB are kept (the address is masked). WIP stays set for a
// few microseconds after a program or an erase.
`timescale 1ns/1ps
module flash_model (input wire cs_n, input wire sclk, input wire mosi, output reg miso);
    reg [7:0] mem [0:131071];
    integer i;
    initial begin for (i = 0; i < 131072; i = i + 1) mem[i] = 8'hFF; miso = 1'b0; end
    reg [7:0] sh, cmd, out;
    integer nbit, nbyte;
    reg [23:0] a;
    reg wel, wip;
    initial begin wel = 0; wip = 0; end
    always @(negedge cs_n) begin nbit = 0; nbyte = 0; out = 8'h00; end
    always @(posedge cs_n) begin
        if (cmd == 8'h06 && nbyte == 1) wel = 1;
        if (cmd == 8'hD8 && nbyte == 4 && wel && !wip) begin
            for (i = 0; i < 65536; i = i + 1) mem[{a[16], i[15:0]} ] = 8'hFF;
            wel = 0; wip = 1; #20000 wip = 0;
        end
        if (cmd == 8'h02 && nbyte >= 5 && wel) begin wel = 0; wip = 1; #5000 wip = 0; end
    end
    always @(posedge sclk) if (!cs_n) begin
        sh = {sh[6:0], mosi};
        nbit = nbit + 1;
        if (nbit == 8) begin
            nbit = 0;
            if (nbyte == 0) cmd = sh;
            else if (nbyte <= 3) a = {a[15:0], sh};
            else if (cmd == 8'h02 && wel && !wip) begin
                mem[{a[16:8], a[7:0]}] = mem[{a[16:8], a[7:0]}] & sh;
                a[7:0] = a[7:0] + 8'd1;
            end
            nbyte = nbyte + 1;
            // what goes out during the next byte
            case (cmd)
                8'h05: out = {6'd0, wel, wip};
                8'h9F: out = (nbyte == 1) ? 8'h0B : (nbyte == 2) ? 8'h40 : 8'h16;
                8'h03: if (nbyte >= 4) begin out = mem[a[16:0]]; a = a + 24'd1; end else out = 8'h00;
                default: out = 8'h00;
            endcase
        end
    end
    always @(negedge sclk) if (!cs_n) begin
        miso = (nbit == 0) ? out[7] : out[7 - nbit];
    end
endmodule
