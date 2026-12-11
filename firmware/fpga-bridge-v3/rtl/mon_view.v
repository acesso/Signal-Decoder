// The station display's waterfall rows from the full-span monitor (design
// 0.13; replaces wf_core and keeps its interface and registers): each new
// spectrum (mon_fft, 4096 bins of 23.4 Hz, written in the DDR3's clock into
// the RAM here) is read at the system clock, cut to 256 pixels around the
// centre (WF_NCO) at the zoom (WF_ZOOM: 96 kHz / 2^zoom across; up to 6 kHz
// a pixel takes the strongest of its 16 / 2^zoom bins, beyond that a bin
// spans 2 or 4 pixels), averaged over 2^avg spectra (46.9 spectra a second),
// and coloured as wf_core did: idx = (L - floor) * gain / 16, L in 0.376 dB
// units, the floor the rows' mean - 3 dB followed slowly (auto) or WF_FLOOR.
//
// The S3 reads the spectrum too (0.14: MON_PTR, port 3): a pointer, set or
// stepped one byte at a time, and the level there, fetched in the RAM's idle
// clocks (the row maker waits a clock at most). The byte is ready 3 clocks
// after the pointer moves. Spectra arrive every 21.3 ms: a read of all 4096
// can straddle two of them.
`timescale 1ns/1ps
`default_nettype none
module mon_view (
    input  wire        clk,            // the system clock
    input  wire        rst,
    // the spectrum, from the DDR3's clock
    input  wire        wclk,
    input  wire        s_we,
    input  wire [11:0] s_addr,
    input  wire [7:0]  s_level,
    input  wire        frame_tog,
    // wf_core's interface
    input  wire [31:0] nco_inc,
    input  wire [2:0]  zoom,
    input  wire [2:0]  avg_log,
    input  wire        manual_floor,
    input  wire [15:0] floor_l,
    input  wire [7:0]  gain_q4,
    output reg         row_ready,
    output reg  [15:0] floor_est,
    output reg  [7:0]  rows,
    input  wire [7:0]  row_addr,
    output reg  [7:0]  row_idx,
    // the S3's reads (port 3)
    input  wire        ptr_we,
    input  wire [11:0] ptr_val,
    input  wire        ptr_next,
    output reg  [11:0] ptr,
    output reg  [7:0]  port_byte
);
    // the spectrum: written in the DDR3's clock, read here
    reg [7:0] spec [0:4095];
    always @(posedge wclk) if (s_we) spec[s_addr] <= s_level;
    reg [11:0] sa;
    reg [7:0]  sq;
    always @(posedge clk) sq <= spec[sa];

    // the port: a fetch for each new pointer, then sq two clocks later
    reg p_pend, p1, p2;
    always @(posedge clk) begin
        if (rst) ptr <= 12'd0;
        else if (ptr_we) ptr <= ptr_val;
        else if (ptr_next) ptr <= ptr + 12'd1;
        p2 <= p1;
        if (p2) port_byte <= sq;
    end

    (* syn_ramstyle = "distributed_ram" *) reg [15:0] acc [0:255];     // the sum of the row so far
    (* syn_ramstyle = "distributed_ram" *) reg [7:0]  rowbuf [0:255];
    reg       rbwe;
    reg [7:0] rbwa, rbwd;
    always @(posedge clk) begin
        if (rbwe) rowbuf[rbwa] <= rbwd;
        row_idx <= rowbuf[row_addr];
    end

    reg [2:0] ft_s;
    always @(posedge clk) ft_s <= {ft_s[1:0], frame_tog};
    wire new_frame = ft_s[2] ^ ft_s[1];

    // per spectrum, registered (timing): the zoom, the first bin and the bins a pixel (zoom <= 4: 16 >> zoom;
    // 5, 6: a bin for 2, 4 pixels)
    reg  [2:0]  z;
    reg  [4:0]  g;
    reg  [11:0] first, base;
    wire [2:0]  zin = (zoom == 3'd7) ? 3'd6 : zoom;
    wire [11:0] cb = nco_inc[31:20] + 12'd2048;                // the centre's address (frequency order)

    localparam [3:0] S_IDLE = 4'd0, S_PX = 4'd1, S_RD = 4'd2, S_W1 = 4'd3, S_W2 = 4'd4, S_ACC = 4'd5,
                     S_ROW = 4'd6, S_R1 = 4'd7, S_R2 = 4'd8, S_R3 = 4'd9, S_END = 4'd10, S_ACC2 = 4'd11, S_R4 = 4'd12;
    reg [15:0] acc_old;
    reg [3:0]  st;
    reg [7:0]  px;
    reg [4:0]  j;
    reg [7:0]  mx;
    reg [6:0]  nspec;                // spectra summed into acc so far
    reg [15:0] accq;
    reg [17:0] rsum;
    reg        have_floor;
    reg [8:0]  lv;                   // a pixel's level, 0.376 dB units
    reg signed [18:0] ldiff;
    reg signed [27:0] lprod;
    reg signed [23:0] lp_lo, lp_hi;     // the product in two halves of the gain (timing, 0.18: the DSPs are taken)
    wire signed [18:0] fl_eff = manual_floor ? $signed({3'd0, floor_l}) : ($signed({3'd0, floor_est}) - 19'sd8);
    wire [15:0] navg = rsum[17:8];
    wire signed [17:0] fdiff = $signed({2'b0, navg}) - $signed({2'b0, floor_est});
    wire [15:0] fstep = {{2{fdiff[17]}}, fdiff[15:2]};

    always @(posedge clk) begin
        row_ready <= 1'b0; rbwe <= 1'b0;
        // the port's fetch takes the RAM's address now (the row maker's S_RD waits for it)
        p1 <= 1'b0;
        if (ptr_we || ptr_next) p_pend <= 1'b1;
        else if (p_pend) begin sa <= ptr; p_pend <= 1'b0; p1 <= 1'b1; end
        if (rst) begin
            st <= S_IDLE; rows <= 8'd0; floor_est <= 16'd0; have_floor <= 1'b0; nspec <= 7'd0;
        end else case (st)
            S_IDLE: if (new_frame) begin
                px <= 8'd0; st <= S_PX; z <= zin;
                g <= (zin <= 3'd4) ? (5'd16 >> zin) : 5'd1;
                first <= (zin <= 3'd4) ? cb - ({7'd0, 5'd16 >> zin} << 7) : cb - (12'd128 >> (zin - 3'd4));
            end
            // a pixel: the strongest of its bins, added to its sum
            S_PX: begin
                j <= 5'd0; mx <= 8'd0; st <= S_RD;
                base <= (z <= 3'd4) ? first + ({4'd0, px} << (3'd4 - z)) : first + ({4'd0, px} >> (z - 3'd4));
            end
            S_RD: if (!p_pend || ptr_we || ptr_next) begin sa <= base + {7'd0, j}; st <= S_W1; end
            S_W1: st <= S_W2;
            S_W2: begin
                if (sq > mx) mx <= sq;
                if (j + 5'd1 < g) begin j <= j + 5'd1; st <= S_RD; end
                else st <= S_ACC;
            end
            S_ACC: begin acc_old <= (nspec == 7'd0) ? 16'd0 : acc[px]; st <= S_ACC2; end   // read, then add (timing)
            S_ACC2: begin
                acc[px] <= acc_old + {8'd0, mx};
                if (px == 8'd255) begin
                    if (nspec + 7'd1 >= (7'd1 << avg_log)) begin nspec <= 7'd0; px <= 8'd0; rsum <= 18'd0; st <= S_ROW; end
                    else begin nspec <= nspec + 7'd1; st <= S_IDLE; end
                end else begin px <= px + 8'd1; st <= S_PX; end
            end
            // the row: each pixel's mean, coloured
            S_ROW: begin accq <= acc[px]; st <= S_R1; end
            S_R1: begin lv <= {(accq >> avg_log), 1'b0}; st <= S_R2; end                 // 0.75 -> 0.376 dB units
            S_R2: begin ldiff <= $signed({10'd0, lv}) - fl_eff; rsum <= rsum + {9'd0, lv}; st <= S_R3; end
            S_R3: begin
                lp_lo <= ldiff * $signed({1'b0, gain_q4[3:0]});
                lp_hi <= ldiff * $signed({1'b0, gain_q4[7:4]});
                st <= S_R4;
            end
            S_R4: begin lprod <= {{4{lp_lo[23]}}, lp_lo} + {lp_hi, 4'd0}; st <= S_END; end
            S_END: begin
                rbwe <= 1'b1; rbwa <= px;
                rbwd <= (lprod <= 0) ? 8'd0 : (lprod >= 28'sd4080) ? 8'd255 : lprod[11:4];
                if (px == 8'd255) begin
                    row_ready <= 1'b1; rows <= rows + 8'd1;
                    if (!have_floor) begin floor_est <= navg; have_floor <= 1'b1; end
                    else floor_est <= floor_est + fstep;
                    st <= S_IDLE;
                end else begin px <= px + 8'd1; st <= S_ROW; end
            end
            default: st <= S_IDLE;
        endcase
    end
endmodule
`default_nettype wire
