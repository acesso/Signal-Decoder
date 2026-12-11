// The core board's DDR3 (128 MB, 16-bit): Gowin's DDR3 memory interface IP
// (rtl/ip/ddr3_memory_interface.v: the controller and PHY as Sipeed
// generated them for the Tang Primer 20K, DDR3-800 at 1:4) and its own PLL:
// 27 MHz x (FBDIV_SEL + 1 = 59) / (IDIV_SEL + 1 = 4) = 398.25 MHz memory
// clock; the user side runs on clk_out, a quarter of it (99.56 MHz).
// In simulation (`SIM`) a behavioural stand-in answers on the user side
// (enough for the bench's logic, not the memory's timing).
`timescale 1ns/1ps
`default_nettype none
module ddr_if (
    input  wire         clk27,
    input  wire         rst_n,
    output wire         clk_out,        // the user clock
    output wire         calib,          // init_calib_complete
    output wire         pll_lock,
    input  wire         cmd_en,
    input  wire [2:0]   cmd,
    input  wire [27:0]  addr,
    output wire         cmd_ready,
    input  wire [127:0] wr_data,
    input  wire         wr_data_en,
    input  wire         wr_data_end,
    output wire         wr_data_rdy,
    output wire [127:0] rd_data,
    output wire         rd_data_valid,
    input  wire [5:0]   burst_number,
    // the memory
    output wire [13:0]  ddr_addr,
    output wire [2:0]   ddr_bank,
    output wire         ddr_cs,
    output wire         ddr_ras,
    output wire         ddr_cas,
    output wire         ddr_we,
    output wire         ddr_ck,
    output wire         ddr_ck_n,
    output wire         ddr_cke,
    output wire         ddr_odt,
    output wire         ddr_reset_n,
    output wire [1:0]   ddr_dm,
    inout  wire [15:0]  ddr_dq,
    inout  wire [1:0]   ddr_dqs,
    inout  wire [1:0]   ddr_dqs_n
);
`ifdef SIM
    assign clk_out = clk27;
    assign pll_lock = 1'b1;
    assign calib = rst_n;
    assign cmd_ready = 1'b1;
    assign wr_data_rdy = 1'b1;
    assign {ddr_addr, ddr_bank, ddr_cs, ddr_ras, ddr_cas, ddr_we, ddr_ck, ddr_ck_n, ddr_cke, ddr_odt, ddr_reset_n, ddr_dm} = 0;
    reg [127:0] mem [0:8191];           // keyed by {bank, row[2:0], column / 8}
    reg [127:0] wq [0:63];              // write beats waiting for their command
    reg [5:0]   wq_n;
    integer i;
    always @(posedge clk_out) if (wr_data_en) begin wq[wq_n] <= wr_data; wq_n <= wq_n + 6'd1; end
    // reads: a queue of beats, out after 12 clocks
    reg [12:0] rq_key [0:511];          // the memory key of each beat to come
    reg [31:0] rq_t [0:511];
    reg [8:0]  rq_w, rq_r;
    reg [31:0] now;
    reg        v;
    reg [127:0] d;
    initial begin wq_n = 0; rq_w = 0; rq_r = 0; now = 0; v = 0; end
    always @(posedge clk_out) begin
        now <= now + 1;
        v <= 1'b0;
        if (cmd_en && cmd == 3'd0) begin
            for (i = 0; i <= burst_number; i = i + 1) mem[{addr[26:24], addr[12:3]} + i] = wq[i];
            wq_n <= wr_data_en ? 6'd1 : 6'd0;
            if (wr_data_en) wq[0] <= wr_data;
        end
        if (cmd_en && cmd == 3'd1)
            for (i = 0; i <= burst_number; i = i + 1) begin
                rq_key[rq_w + i] = {addr[26:24], addr[12:3]} + i; rq_t[rq_w + i] = now + 12 + i;
            end
        if (cmd_en && cmd == 3'd1) rq_w <= rq_w + burst_number + 9'd1;
        if (rq_r != rq_w && rq_t[rq_r] <= now) begin
            v <= 1'b1; d <= mem[rq_key[rq_r]]; rq_r <= rq_r + 9'd1;
        end
    end
    assign rd_data_valid = v;
    assign rd_data = d;
`else
    wire memory_clk;
    rPLL #(
        .FCLKIN("27"),
        .DEVICE("GW2A-18C"),
        .IDIV_SEL(3),
        .FBDIV_SEL(58),
        .ODIV_SEL(2),
        .DYN_IDIV_SEL("false"), .DYN_FBDIV_SEL("false"), .DYN_ODIV_SEL("false"),
        .PSDA_SEL("0000"), .DYN_DA_EN("true"), .DUTYDA_SEL("1000"),
        .CLKOUT_FT_DIR(1'b1), .CLKOUTP_FT_DIR(1'b1), .CLKOUT_DLY_STEP(0), .CLKOUTP_DLY_STEP(0),
        .CLKFB_SEL("internal"),
        .CLKOUT_BYPASS("false"), .CLKOUTP_BYPASS("false"), .CLKOUTD_BYPASS("false"),
        .DYN_SDIV_SEL(2), .CLKOUTD_SRC("CLKOUT"), .CLKOUTD3_SRC("CLKOUT")
    ) u_pll (
        .CLKIN(clk27), .CLKFB(1'b0), .RESET(!rst_n), .RESET_P(1'b0),
        .FBDSEL(6'd0), .IDSEL(6'd0), .ODSEL(6'd0),
        .PSDA(4'd0), .DUTYDA(4'd0), .FDLY(4'd0),
        .CLKOUT(memory_clk), .LOCK(pll_lock),
        .CLKOUTP(), .CLKOUTD(), .CLKOUTD3()
    );
    assign ddr_cs = 1'b0;              // one rank: selected for good (as Sipeed's design)
    DDR3_Memory_Interface_Top u_ddr3 (
        .clk(clk27), .memory_clk(memory_clk), .pll_lock(pll_lock), .rst_n(rst_n),
        .app_burst_number(burst_number),
        .cmd_ready(cmd_ready), .cmd(cmd), .cmd_en(cmd_en), .addr(addr),
        .wr_data_rdy(wr_data_rdy), .wr_data(wr_data), .wr_data_en(wr_data_en), .wr_data_end(wr_data_end),
        .wr_data_mask(16'h0000),
        .rd_data(rd_data), .rd_data_valid(rd_data_valid), .rd_data_end(),
        .sr_req(1'b0), .ref_req(1'b0), .sr_ack(), .ref_ack(),
        .init_calib_complete(calib), .clk_out(clk_out), .burst(1'b1), .ddr_rst(),
        .O_ddr_addr(ddr_addr), .O_ddr_ba(ddr_bank), .O_ddr_cs_n(), .O_ddr_ras_n(ddr_ras),
        .O_ddr_cas_n(ddr_cas), .O_ddr_we_n(ddr_we), .O_ddr_clk(ddr_ck), .O_ddr_clk_n(ddr_ck_n),
        .O_ddr_cke(ddr_cke), .O_ddr_odt(ddr_odt), .O_ddr_reset_n(ddr_reset_n), .O_ddr_dqm(ddr_dm),
        .IO_ddr_dq(ddr_dq), .IO_ddr_dqs(ddr_dqs), .IO_ddr_dqs_n(ddr_dqs_n)
    );
`endif
endmodule
`default_nettype wire
