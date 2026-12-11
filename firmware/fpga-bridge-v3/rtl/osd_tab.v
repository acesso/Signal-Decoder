// One group of 8 bits of osd_eng's distances (bits 8j..8j+7 of a half row): its 16 reliabilities
// (half h, bit k at {h, k}) in LUT RAM, and a table in block RAM of the sum of those reliabilities
// for each of the group's 256 masks, both halves ({h, mask}: 512 x 9 bits). LAST: the half row's
// last group, 7 bits: its bit 7 weighs nothing.
`timescale 1ns/1ps
`default_nettype none
module osd_tab #(
    parameter integer LAST = 0
) (
    input  wire       clk,
    input  wire       rel_we,              // a reliability at {h, k}
    input  wire [3:0] rel_a,
    input  wire [5:0] rel_d,
    input  wire [3:0] rel_ra,              // read (asynchronous): {h, k}
    output wire [5:0] rel_q,
    input  wire       t_we,                // the table: a sum at {h, mask}
    input  wire [8:0] t_wa,
    input  wire [8:0] t_wd,
    input  wire [8:0] t_ra,                // read: back the next clock
    output reg  [8:0] t_q
);
    reg [5:0] rl [0:15] /* synthesis syn_ramstyle = "distributed_ram" */;
    always @(posedge clk) if (rel_we) rl[rel_a] <= rel_d;
    assign rel_q = (LAST != 0 && rel_ra[2:0] == 3'd7) ? 6'd0 : rl[rel_ra];
    reg [8:0] tab [0:511];
    always @(posedge clk) begin
        if (t_we) tab[t_wa] <= t_wd;
        t_q <= tab[t_ra];
    end
endmodule
`default_nettype wire
