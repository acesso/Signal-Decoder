// The station display (PMOD3): a 240 x 320 ST7789 module (FH1's), write-only
// SPI, in one of two orientations.
//
// Portrait (land 0), 240 x 320: three areas, top to bottom
//   text rows 0 .. top_rows-1          fixed
//   the waterfall                      the panel's hardware scroll area: each
//                                      new wf_core row is one 240-pixel line
//                                      (its bins 8..247), the newest at the
//                                      top, flowing down
//   text rows 40-bot_rows .. 39        fixed
//
// Landscape (land 1), 320 x 240: text rows 0..29 across the whole width,
// except beside the waterfall band (rows top_rows .. 29-bot_rows), where
// they cover x 0..63 only. The waterfall fills x 64..319 (all 256 bins, one
// pixel each) and sweeps down the band: each new row overwrites the oldest,
// with a white marker line just below it. The panel cannot scroll along
// its short side, so there is no scrolling in landscape.
//
// The panel keeps its own picture, so there is no frame buffer: the
// waterfall costs one line per row, and the text plane is redrawn row by
// row in the background, between waterfall lines (the whole screen as text
// takes ~110 ms at 13.5 MHz), so a change to the text shows within one pass.
// Changing the orientation resets and clears the panel.
//
// The text plane: rows of 8 pixels, cells of 6 pixels. Cell (row, col) is
// word row * S + col of the text memory, S = 48 in portrait (40 cells
// across) and 64 in landscape (53): {fg[3:0], bg[3:0], char[7:0]}, colours
// from a 16-colour palette. Word row * S + S - 1 is the row's attributes:
// bit 0 double size (12 x 16 pixel cells; the row shows the top half),
// bit 1 the bottom half of a double row (put the same text in it). With
// wf_off, every row is text.
// Characters 32..126 come from a 5 x 7 font (the S3 LCD's); 128..255 are
// glyphs the S3 defines, 6 x 8 pixels with no gap (rules, ticks, markers):
// glyph g is words 0x800 + g * 4 + 0..2 of the write port, each word two
// pixel columns (high byte the left one), bit 0 of a column its top pixel.
//
// SPI mode 0, MSB first, SCLK = clk / (2 * HP << slow); DC low for commands; CS low for each byte only
// (held low across a whole program, one stray clock edge on long wires shifted every byte after it).
`timescale 1ns/1ps
`default_nettype none
module tft_view #(
    parameter integer CLK_HZ = 108_000_000,
    parameter integer HP = 4                   // 13.5 MHz at 108 MHz (27 MHz left the panel white on the PMOD wires)
) (
    input  wire        clk,
    input  wire        rst,
    input  wire        enable,                 // 0: backlight off, nothing drawn
    input  wire        flip,                   // portrait: mirror left-right; landscape: turn 180 degrees
    input  wire [2:0]  slow,                   // SCLK halved this many times (0..5)
    input  wire        land,                   // landscape
    input  wire        wf_off,                 // text only, no waterfall
    input  wire        reinit,                 // one clock: reset and init again
    input  wire [5:0]  top_rows,
    input  wire [5:0]  bot_rows,
    input  wire        row_ready,
    output reg  [7:0]  row_addr,
    input  wire [7:0]  row_idx,                // 1 clock after row_addr
    // the text memory's and the glyphs' write port
    input  wire        twe,
    input  wire [11:0] twa,
    input  wire [15:0] twd,
    output reg         lcd_sclk,
    output reg         lcd_mosi,
    output reg         lcd_dc,
    output reg         lcd_cs_n,
    output reg         lcd_rst_n,
    output reg         lcd_bl,
    output reg  [7:0]  lines                   // waterfall lines drawn (wraps)
);
    // ── byte engine: CS low for each byte, then high for a gap ──
    reg       bgo, bdc, bbusy, bdone, bgap;
    reg [7:0] btx, bsh;
    reg [2:0] bbit;
    reg [7:0] bcnt;
    wire [2:0] slow_c = (slow > 3'd5) ? 3'd5 : slow;
    wire [7:0] hp_end = (HP[7:0] << slow_c) - 8'd1;
    always @(posedge clk) begin
        bdone <= 1'b0;
        if (rst) begin
            bbusy <= 1'b0; bgap <= 1'b0; lcd_sclk <= 1'b0; lcd_mosi <= 1'b0; lcd_dc <= 1'b0; lcd_cs_n <= 1'b1;
            bcnt <= 8'd0; bbit <= 3'd0; bsh <= 8'd0;
        end else if (!bbusy) begin
            if (bgo) begin
                bbusy <= 1'b1; bgap <= 1'b0; bsh <= btx; lcd_dc <= bdc; lcd_mosi <= btx[7]; lcd_cs_n <= 1'b0;
                bbit <= 3'd0; bcnt <= 8'd0;
            end
        end else if (bcnt == hp_end) begin
            bcnt <= 8'd0;
            if (bgap) begin bbusy <= 1'b0; bgap <= 1'b0; bdone <= 1'b1; end
            else if (!lcd_sclk) lcd_sclk <= 1'b1;   // the panel samples on the rising edge
            else begin
                lcd_sclk <= 1'b0;
                if (bbit == 3'd7) bgap <= 1'b1;
                else begin bbit <= bbit + 3'd1; bsh <= {bsh[6:0], 1'b0}; lcd_mosi <= bsh[6]; end
            end
        end else begin
            bcnt <= bcnt + 8'd1;
            if (bgap && bcnt == 8'd1) lcd_cs_n <= 1'b1;   // two clocks after the last falling edge
        end
    end

    // ── memories ──
    reg  [7:0]  idx_r;
    wire [15:0] pal_q;
    wf_pal_rom u_pal (.clk(clk), .a(idx_r), .q(pal_q));

    reg  [15:0] tmem [0:2047];
    reg  [10:0] tra;
    reg  [15:0] trd;
    always @(posedge clk) begin
        if (twe && !twa[11]) tmem[twa[10:0]] <= twd;
        trd <= tmem[tra];
    end
    reg  [15:0] gmem [0:511];                  // the S3's glyphs
    reg  [8:0]  ga;
    reg  [15:0] gq;
    always @(posedge clk) begin
        if (twe && twa[11:9] == 3'b100) gmem[twa[8:0]] <= twd;
        gq <= gmem[ga];
    end
    // each text row's two colours of its own (0.12): palette codes 14 and 15 in that row; the S3
    // writes them at 0xA00 + row * 2 + (0: code 14, 1: code 15), RGB565 (the S3's callsign colours)
    (* syn_ramstyle = "distributed_ram" *) reg [15:0] rcol_a [0:63];   // LUT RAM: block RAM is scarce
    (* syn_ramstyle = "distributed_ram" *) reg [15:0] rcol_b [0:63];
    reg  [15:0] rc_a, rc_b;                    // the current text row's
    always @(posedge clk)
        if (twe && twa[11:9] == 3'b101) begin
            if (twa[0]) rcol_b[twa[6:1]] <= twd; else rcol_a[twa[6:1]] <= twd;
        end
    reg  [8:0]  fa;
    wire [7:0]  fq;
    tft_font_rom u_font (.clk(clk), .a(fa), .q(fq));

    // a cell's colour: codes 14 and 15 are the row's own (rc_a, rc_b), the rest the fixed palette
    function [15:0] ccol(input [3:0] c);
        ccol = (c == 4'd14) ? rc_a : (c == 4'd15) ? rc_b : colour16(c);
    endfunction
    function [15:0] colour16(input [3:0] c);
        case (c)
            4'd0:  colour16 = 16'h0000;   // black
            4'd1:  colour16 = 16'hFFFF;   // white
            4'd2:  colour16 = 16'h8410;   // grey
            4'd3:  colour16 = 16'h31A6;   // dark grey
            4'd4:  colour16 = 16'hF800;   // red
            4'd5:  colour16 = 16'h07E0;   // green
            4'd6:  colour16 = 16'h001F;   // blue
            4'd7:  colour16 = 16'hFFE0;   // yellow
            4'd8:  colour16 = 16'h07FF;   // cyan
            4'd9:  colour16 = 16'hF81F;   // magenta
            4'd10: colour16 = 16'hFD20;   // orange
            4'd11: colour16 = 16'h0010;   // navy
            4'd12: colour16 = 16'h0320;   // dark green
            4'd13: colour16 = 16'h8000;   // dark red
            4'd14: colour16 = 16'h5D1C;   // sky
            default: colour16 = 16'h780F; // purple
        endcase
    endfunction

    // ── layout ──
    reg  [5:0] l_top, l_bot;
    reg        l_off, l_land;
    wire [5:0] nrows = land ? 6'd30 : 6'd40;   // of the requested orientation
    wire [5:0] in_bot = (top_rows + bot_rows > nrows - 6'd1) ? nrows - 6'd1 - top_rows : bot_rows;
    reg  [5:0] in_bot_r;
    reg        lay_chg, land_chg;              // registered: timing
    always @(posedge clk) begin
        in_bot_r <= in_bot;
        lay_chg <= (l_top != top_rows) || (l_bot != in_bot_r) || (l_off != wf_off);
        land_chg <= land != l_land;
    end
    wire [5:0] rows_n = l_land ? 6'd30 : 6'd40;
    wire [8:0] scr_h = l_land ? 9'd240 : 9'd320;
    // the waterfall band: tfa .. wf_last; registered (timing): they follow l_* a clock later,
    // and nothing reads them sooner than that (M_LAY waits a clock before the layout program)
    reg  [8:0] tfa, bfa, vsa, wf_last;
    always @(posedge clk) begin
        tfa     <= l_off ? 9'd0 : {l_top, 3'd0};
        bfa     <= l_off ? 9'd0 : {l_bot, 3'd0};
        vsa     <= scr_h - (l_off ? 9'd0 : {l_top, 3'd0}) - (l_off ? 9'd0 : {l_bot, 3'd0});
        wf_last <= scr_h - (l_off ? 9'd0 : {l_bot, 3'd0}) - 9'd1;
    end
    // the scroll areas (portrait only; landscape: none)
    wire [8:0] p_tfa = l_land ? 9'd0 : tfa;
    wire [8:0] p_vsa = l_land ? 9'd320 : vsa;
    wire [8:0] p_bfa = l_land ? 9'd0 : bfa;
    reg  [8:0] line;                           // the waterfall's newest panel line
    wire [8:0] p_ssa = l_land ? 9'd0 : line;
    reg  [8:0] xa, xb, ya, yb;                 // the window the next program writes

    // ── programs: {op, value}; op 0 command, 1 data, 2 delay (ms), 3 special ──
    localparam [1:0] OP_CMD = 2'd0, OP_DAT = 2'd1, OP_DLY = 2'd2, OP_SP = 2'd3;
    localparam [7:0] SP_END = 8'd0, SP_FILL = 8'd1, SP_MADCTL = 8'd2,
                     SP_SSH = 8'd3, SP_SSL = 8'd4, SP_PIXWF = 8'd5, SP_PIXTX = 8'd6,
                     SP_TFAH = 8'd7, SP_TFAL = 8'd8, SP_VSAH = 8'd9, SP_VSAL = 8'd10, SP_BFAH = 8'd11, SP_BFAL = 8'd12,
                     SP_XAH = 8'd13, SP_XAL = 8'd14, SP_XBH = 8'd15, SP_XBL = 8'd16,
                     SP_YAH = 8'd17, SP_YAL = 8'd18, SP_YBH = 8'd19, SP_YBL = 8'd20,
                     SP_GOTO_LAYOUT = 8'd21, SP_LAND_ONLY = 8'd22, SP_PIXCUR = 8'd23;
    localparam [6:0] PC_INIT = 7'd0, PC_WIN = 7'd30, PC_LAYOUT = 7'd50;
    function [9:0] prog(input [6:0] pc);
        case (pc)
            7'd0:  prog = {OP_CMD, 8'h01};       // software reset
            7'd1:  prog = {OP_DLY, 8'd150};
            7'd2:  prog = {OP_CMD, 8'h11};       // sleep out
            7'd3:  prog = {OP_DLY, 8'd120};
            7'd4:  prog = {OP_CMD, 8'h3A};       // 16-bit colour
            7'd5:  prog = {OP_DAT, 8'h55};
            7'd6:  prog = {OP_CMD, 8'h36};       // MADCTL
            7'd7:  prog = {OP_SP,  SP_MADCTL};
            7'd8:  prog = {OP_CMD, 8'h20};       // no inversion (this module shows true colours without it)
            7'd9:  prog = {OP_CMD, 8'h13};       // normal display mode
            7'd10: prog = {OP_CMD, 8'h2A};       // the whole screen
            7'd11: prog = {OP_SP,  SP_XAH};
            7'd12: prog = {OP_SP,  SP_XAL};
            7'd13: prog = {OP_SP,  SP_XBH};
            7'd14: prog = {OP_SP,  SP_XBL};
            7'd15: prog = {OP_CMD, 8'h2B};
            7'd16: prog = {OP_SP,  SP_YAH};
            7'd17: prog = {OP_SP,  SP_YAL};
            7'd18: prog = {OP_SP,  SP_YBH};
            7'd19: prog = {OP_SP,  SP_YBL};
            7'd20: prog = {OP_CMD, 8'h2C};       // all black
            7'd21: prog = {OP_SP,  SP_FILL};
            7'd22: prog = {OP_CMD, 8'h29};       // display on
            7'd23: prog = {OP_DLY, 8'd20};
            7'd24: prog = {OP_SP,  SP_GOTO_LAYOUT};
            // a window (xa..xb, ya..yb), then write: the text rows and the waterfall's lines
            7'd30: prog = {OP_CMD, 8'h2A};
            7'd31: prog = {OP_SP,  SP_XAH};
            7'd32: prog = {OP_SP,  SP_XAL};
            7'd33: prog = {OP_SP,  SP_XBH};
            7'd34: prog = {OP_SP,  SP_XBL};
            7'd35: prog = {OP_CMD, 8'h2B};
            7'd36: prog = {OP_SP,  SP_YAH};
            7'd37: prog = {OP_SP,  SP_YAL};
            7'd38: prog = {OP_SP,  SP_YBH};
            7'd39: prog = {OP_SP,  SP_YBL};
            7'd40: prog = {OP_CMD, 8'h2C};
            7'd41: prog = {OP_SP,  SP_PIXTX};    // replaced by the job's own pixel step (see M_FETCH)
            // portrait: the scroll areas, and the scroll start at the waterfall's top
            7'd50: prog = {OP_CMD, 8'h33};
            7'd51: prog = {OP_SP,  SP_TFAH};
            7'd52: prog = {OP_SP,  SP_TFAL};
            7'd53: prog = {OP_SP,  SP_VSAH};
            7'd54: prog = {OP_SP,  SP_VSAL};
            7'd55: prog = {OP_SP,  SP_BFAH};
            7'd56: prog = {OP_SP,  SP_BFAL};
            7'd57: prog = {OP_CMD, 8'h37};
            7'd58: prog = {OP_SP,  SP_SSH};
            7'd59: prog = {OP_SP,  SP_SSL};
            // then that window cleared for the new layout (portrait: the band's old lines would show)
            7'd60: prog = {OP_SP,  SP_LAND_ONLY};   // the window: landscape the screen, portrait the band
            7'd61: prog = {OP_CMD, 8'h2A};
            7'd62: prog = {OP_SP,  SP_XAH};
            7'd63: prog = {OP_SP,  SP_XAL};
            7'd64: prog = {OP_SP,  SP_XBH};
            7'd65: prog = {OP_SP,  SP_XBL};
            7'd66: prog = {OP_CMD, 8'h2B};
            7'd67: prog = {OP_SP,  SP_YAH};
            7'd68: prog = {OP_SP,  SP_YAL};
            7'd69: prog = {OP_SP,  SP_YBH};
            7'd70: prog = {OP_SP,  SP_YBL};
            7'd71: prog = {OP_CMD, 8'h2C};
            7'd72: prog = {OP_SP,  SP_FILL};
            // after a waterfall line: portrait, the scroll start; landscape, the marker line
            7'd85: prog = {OP_CMD, 8'h37};
            7'd86: prog = {OP_SP,  SP_SSH};
            7'd87: prog = {OP_SP,  SP_SSL};
            7'd90: prog = {OP_CMD, 8'h2B};
            7'd91: prog = {OP_SP,  SP_YAH};
            7'd92: prog = {OP_SP,  SP_YAL};
            7'd93: prog = {OP_SP,  SP_YBH};
            7'd94: prog = {OP_SP,  SP_YBL};
            7'd95: prog = {OP_CMD, 8'h2C};
            7'd96: prog = {OP_SP,  SP_PIXCUR};
            default: prog = {OP_SP, SP_END};
        endcase
    endfunction
    localparam [6:0] PC_SSA = 7'd85, PC_MARK = 7'd90;

    localparam integer MS = CLK_HZ / 1000;
    localparam [4:0] M_RST = 5'd0, M_RSTW = 5'd1, M_FETCH = 5'd2, M_SEND = 5'd3, M_WAIT = 5'd4, M_DLY = 5'd5,
                     M_FILL = 5'd6, M_IDLE = 5'd7,
                     M_WA = 5'd8, M_WB = 5'd9, M_WC = 5'd10, M_WD = 5'd11,                  // waterfall pixel
                     M_TATTR = 5'd12, M_TATTR2 = 5'd13, M_LAY = 5'd14,                  // text row set-up
                     M_TA = 5'd15, M_TB = 5'd16, M_TC = 5'd17, M_TD = 5'd18, M_TE = 5'd19, // text pixel
                     M_PH = 5'd20, M_PHW = 5'd21, M_PLW = 5'd22, M_TF = 5'd23, M_CUR = 5'd24,
                     M_SEL = 5'd25, M_SETTLE = 5'd26, M_PRE = 5'd27, M_TG = 5'd28;                                    // job choice
    localparam [1:0] J_TX = 2'd0, J_WF = 2'd1;
    reg [4:0]  mst, pix_back;
    reg [1:0]  job;
    reg [6:0]  pc;
    reg [31:0] dcnt;
    reg [7:0]  dms;
    reg [17:0] fill_n, fill_last;
    reg        pend, ready;
    reg [15:0] colour;
    reg [15:0] c_fg, c_bg;                     // the cell's colours, ahead of its pixel (timing)
    reg        fg_r;                           // the pixel is ink, registered (timing, 0.18)
    reg [5:0]  trow;                           // the next text row to look at
    reg [10:0] rbase;                          // the row * 48 (portrait) or * 64 (landscape)
    reg        dbl, lower;
    reg [2:0]  gy;                             // pixel line within the text row
    reg [8:0]  px;                             // pixel within the line
    reg [5:0]  cx;                             // text cell
    reg [3:0]  sub;                            // pixel within the cell (0..5, or 0..11 doubled)
    reg [15:0] tcell;
    reg [7:0]  ra_last;                        // the waterfall row's last bin
    // the program word, registered (timing, 0.17: the ROM and its decode in one clock missed 108 MHz):
    // each jump to M_FETCH goes through M_PRE, a clock for op to follow pc
    reg  [9:0] op;
    always @(posedge clk) op <= prog(pc);
    wire       in_band = !l_off && ({trow, 3'd0} >= tfa) && ({trow, 3'd0} <= wf_last);
    wire       tx_row_shown = l_land || l_off || !in_band;
    wire [2:0] gcol = dbl ? sub[3:1] : sub[2:0];          // glyph column, 5 = the gap
    wire [2:0] gline = dbl ? {lower, gy[2:1]} : gy;       // glyph line, 7 blank in the font
    wire [7:0] ch = tcell[7:0];
    wire       user = ch[7];
    wire       printable = (ch >= 8'd32) && (ch < 8'd127);
    wire [8:0] glyph = {1'b0, ch - 8'd32} * 9'd5 + {6'd0, gcol};
    wire [7:0] gbyte = gcol[0] ? gq[7:0] : gq[15:8];
    wire       fg_on = user ? gbyte[gline] : (printable && gcol < 3'd5 && gline != 3'd7 && fq[gline]);
    wire [8:0] next_line = (line >= wf_last || line < tfa) ? tfa : line + 9'd1;   // landscape sweep

    // The next job's values, registered every clock (timing): M_IDLE comes at
    // least two clocks after the last change to trow or line (M_SETTLE).
    reg        s_tx, s_side, d_wf, d_lay, d_tx;
    reg [8:0]  s_pline, s_lline;
    reg [10:0] s_rbase;
    always @(posedge clk) begin
        s_tx    <= tx_row_shown;
        s_side  <= l_land && in_band;          // a landscape row beside the waterfall: x 0..63
        s_pline <= (line <= tfa) ? wf_last : line - 9'd1;
        s_lline <= next_line;
        s_rbase <= l_land ? {trow[4:0], 6'd0} : ({trow, 5'd0} + {1'b0, trow, 4'd0});
    end

    always @(posedge clk) begin
        bgo <= 1'b0;
        if (row_ready) pend <= 1'b1;
        if (rst || reinit || (mst == M_IDLE && land_chg)) begin
            mst <= M_RST; pc <= PC_INIT; pend <= 1'b0; ready <= 1'b0; trow <= 6'd0;
            lcd_rst_n <= 1'b0; lcd_bl <= 1'b0; dcnt <= 32'd0; dms <= 8'd20; row_addr <= 8'd0;
            l_top <= top_rows; l_bot <= in_bot_r; l_off <= wf_off; l_land <= land; lines <= 8'd0;
            xa <= 9'd0; ya <= 9'd0; xb <= land ? 9'd319 : 9'd239; yb <= land ? 9'd239 : 9'd319;
            fill_last <= 18'd153599; job <= J_TX;
        end else case (mst)
            // hardware reset: low 20 ms, then 120 ms
            M_RST: if (dcnt == MS - 1) begin
                dcnt <= 32'd0;
                if (dms == 8'd1) begin lcd_rst_n <= 1'b1; dms <= 8'd120; mst <= M_RSTW; end
                else dms <= dms - 8'd1;
            end else dcnt <= dcnt + 32'd1;
            M_RSTW: if (dcnt == MS - 1) begin
                dcnt <= 32'd0;
                if (dms == 8'd1) mst <= M_PRE;
                else dms <= dms - 8'd1;
            end else dcnt <= dcnt + 32'd1;
            M_PRE: mst <= M_FETCH;
            M_FETCH: begin
                case (op[9:8])
                    OP_CMD, OP_DAT: begin btx <= op[7:0]; bdc <= (op[9:8] == OP_DAT); mst <= M_SEND; end
                    OP_DLY: begin dms <= op[7:0]; dcnt <= 32'd0; mst <= M_DLY; end
                    default: begin
                        bdc <= 1'b1;
                        mst <= M_SEND;
                        case (op[7:0])
                            SP_MADCTL: btx <= l_land ? (flip ? 8'hA0 : 8'h60) : (flip ? 8'h40 : 8'h00);
                            SP_SSH:    btx <= {7'd0, p_ssa[8]};
                            SP_SSL:    btx <= p_ssa[7:0];
                            SP_TFAH:   btx <= {7'd0, p_tfa[8]};
                            SP_TFAL:   btx <= p_tfa[7:0];
                            SP_VSAH:   btx <= {7'd0, p_vsa[8]};
                            SP_VSAL:   btx <= p_vsa[7:0];
                            SP_BFAH:   btx <= {7'd0, p_bfa[8]};
                            SP_BFAL:   btx <= p_bfa[7:0];
                            SP_XAH:    btx <= {7'd0, xa[8]};
                            SP_XAL:    btx <= xa[7:0];
                            SP_XBH:    btx <= {7'd0, xb[8]};
                            SP_XBL:    btx <= xb[7:0];
                            SP_YAH:    btx <= {7'd0, ya[8]};
                            SP_YAL:    btx <= ya[7:0];
                            SP_YBH:    btx <= {7'd0, yb[8]};
                            SP_YBL:    btx <= yb[7:0];
                            SP_FILL: begin fill_n <= 18'd0; btx <= 8'h00; bgo <= 1'b1; mst <= M_FILL; end
                            SP_PIXTX: begin
                                if (job == J_WF) begin row_addr <= l_land ? 8'd0 : 8'd8; mst <= M_WA; end
                                else begin tra <= rbase + (l_land ? 11'd63 : 11'd47); mst <= M_TATTR; end
                            end
                            SP_LAND_ONLY: begin            // landscape: the screen cleared; portrait: the band
                                if (!l_land) begin
                                    xa <= 9'd0; xb <= 9'd239; ya <= tfa; yb <= wf_last;
                                    fill_last <= {wf_last - tfa + 9'd1, 9'd0} - {4'd0, wf_last - tfa + 9'd1, 5'd0} - 18'd1;   // x 480 bytes - 1
                                end
                                pc <= pc + 7'd1; mst <= M_PRE;
                            end
                            SP_PIXCUR: begin px <= 9'd0; colour <= 16'hFFFF; pix_back <= M_CUR; mst <= M_PH; end
                            SP_GOTO_LAYOUT: begin
                                line <= l_land ? wf_last : tfa;
                                xa <= 9'd0; ya <= 9'd0; xb <= l_land ? 9'd319 : 9'd239; yb <= l_land ? 9'd239 : 9'd319;
                                fill_last <= 18'd153599;
                                pc <= PC_LAYOUT; mst <= M_PRE;
                            end
                            default: begin                    // end of a program
                                ready <= 1'b1;
                                mst <= M_IDLE;
                            end
                        endcase
                    end
                endcase
            end
            M_SEND: begin bgo <= 1'b1; mst <= M_WAIT; end
            M_WAIT: if (bdone) begin pc <= pc + 7'd1; mst <= M_PRE; end
            M_DLY: if (dcnt == MS - 1) begin
                dcnt <= 32'd0;
                if (dms <= 8'd1) begin pc <= pc + 7'd1; mst <= M_PRE; end
                else dms <= dms - 8'd1;
            end else dcnt <= dcnt + 32'd1;
            // the window, two zero bytes a pixel
            M_FILL: if (bdone) begin
                if (fill_n == fill_last) begin pc <= pc + 7'd1; mst <= M_PRE; end
                else begin fill_n <= fill_n + 18'd1; bgo <= 1'b1; end
            end
            // ── waterfall pixels: the row buffer, then the colour map ──
            M_WA: mst <= M_WB;
            M_WB: begin idx_r <= row_idx; mst <= M_WC; end
            M_WC: mst <= M_WD;
            M_WD: begin colour <= pal_q; pix_back <= M_WA; mst <= M_PH; end
            // ── text: the row's attributes, then each pixel ──
            M_TATTR:  mst <= M_TATTR2;
            M_TATTR2: begin dbl <= trd[0] | trd[1]; lower <= trd[1]; rc_a <= rcol_a[ya[8:3]]; rc_b <= rcol_b[ya[8:3]]; gy <= 3'd0; px <= 9'd0; cx <= 6'd0; sub <= 4'd0; mst <= M_TA; end
            M_TA: begin tra <= rbase + {5'd0, cx}; mst <= M_TB; end
            M_TB: mst <= M_TC;
            M_TC: begin tcell <= trd; mst <= M_TD; end
            M_TD: begin fa <= glyph; ga <= {tcell[6:0], gcol[2:1]}; mst <= M_TF; end
            M_TF: begin c_fg <= ccol(tcell[15:12]); c_bg <= ccol(tcell[11:8]); mst <= M_TE; end   // the ROMs answer
            M_TE: begin fg_r <= fg_on; mst <= M_TG; end
            M_TG: begin
                colour <= fg_r ? c_fg : c_bg;
                pix_back <= M_TA;
                mst <= M_PH;
            end
            M_LAY: begin pc <= PC_INIT + 7'd24; mst <= M_PRE; end   // SP_GOTO_LAYOUT
            M_CUR: mst <= M_PH;
            // ── send one pixel, then step the source ──
            M_PH:  begin btx <= colour[15:8]; bdc <= 1'b1; bgo <= 1'b1; mst <= M_PHW; end
            M_PHW: if (bdone) begin btx <= colour[7:0]; bgo <= 1'b1; mst <= M_PLW; end
            M_PLW: if (bdone) begin
                if (pix_back == M_WA) begin
                    if (row_addr == ra_last) begin
                        lines <= lines + 8'd1;
                        pc <= l_land ? PC_MARK : PC_SSA; mst <= M_PRE;
                        if (l_land) begin ya <= s_lline; yb <= s_lline; end   // the marker below
                    end else begin row_addr <= row_addr + 8'd1; mst <= M_WA; end
                end else if (pix_back == M_CUR) begin
                    if (px == 9'd255) begin pc <= pc + 7'd1; mst <= M_PRE; end
                    else begin px <= px + 9'd1; mst <= M_PH; end
                end else begin
                    // the next text pixel
                    if (px == xb) begin
                        px <= 9'd0; cx <= 6'd0; sub <= 4'd0;
                        if (gy == 3'd7) begin pc <= pc + 7'd1; mst <= M_PRE; end
                        else begin gy <= gy + 3'd1; mst <= M_TA; end
                    end else begin
                        px <= px + 9'd1;
                        if (sub == (dbl ? 4'd11 : 4'd5)) begin sub <= 4'd0; cx <= cx + 6'd1; mst <= M_TA; end
                        else begin sub <= sub + 4'd1; mst <= M_TD; end   // same cell
                    end
                end
            end
            // ── between jobs: a waterfall line first, else a layout change, else the next text row ──
            M_IDLE: begin
                lcd_bl <= enable;
                d_wf <= pend && !l_off; d_lay <= lay_chg; d_tx <= s_tx;
                if (!enable) pend <= 1'b0;
                else mst <= M_SEL;
            end
            M_SEL: begin
                if (d_wf) begin
                    pend <= 1'b0;
                    job <= J_WF;
                    if (l_land) begin
                        line <= s_lline;
                        xa <= 9'd64; xb <= 9'd319; ya <= s_lline; yb <= s_lline; ra_last <= 8'd255;
                    end else begin
                        line <= s_pline; ya <= s_pline; yb <= s_pline;
                        xa <= 9'd0; xb <= 9'd239; ra_last <= 8'd247;
                    end
                    pc <= PC_WIN; mst <= M_PRE;
                end else if (d_lay) begin
                    l_top <= top_rows; l_bot <= in_bot_r; l_off <= wf_off; pend <= 1'b0;
                    mst <= M_LAY;                  // one clock for tfa to follow, then the layout
                end else begin
                    if (d_tx) begin
                        job <= J_TX;
                        rbase <= s_rbase;
                        xa <= 9'd0; xb <= s_side ? 9'd63 : (l_land ? 9'd319 : 9'd239);
                        ya <= {trow, 3'd0}; yb <= {trow, 3'b111};
                        pc <= PC_WIN; mst <= M_PRE;
                    end else mst <= M_SETTLE;
                    trow <= (trow >= rows_n - 6'd1) ? 6'd0 : trow + 6'd1;
                end
            end
            M_SETTLE: mst <= M_IDLE;
            default: mst <= M_IDLE;
        endcase
    end
endmodule
`default_nettype wire
