// The monitor's common-mode canceller (design 0.26), for the full-span spectrum (mon_fft).
//
// Interference made inside the radio after its mixer (the uSDX's 7812.5 Hz processing rate, supply
// noise) lands on I and Q alike: in the complex spectrum each such line has a mirror at -f that is
// locked to it, X(-k) = w conj X(k) with |w| ~ 1, where a station through a working I/Q front end has
// no such partner. Per bin pair the canceller learns w as an angle (the median of arg(X(k) X(-k))) and
// splits X(k) into S = (X(k) + w conj X(-k)) / 2, which holds the locked part, and D = (X(k) - w conj
// X(-k)) / 2, which cannot; S + D = X(k). It learns delta, the median of log|S| - log|D|, and where S
// dominates scales it by (|D|/|S|)^2 (D likewise where D dominates): X'(k) = g S + D. A station puts
// equal power in S and D (delta ~ 0) and passes; a line made after the mixer drops to the noise
// around it. Prototype on recorded I/Q (2026-12-08): the 7812.5 Hz line 22 dB over its floor -> 0.5 dB,
// the floor 12-40 kHz out -15 dB, FT8 decodes unchanged.
//
// One bin at a time: start with X(k), X(-k) and the block exponent, done with its level ~131 clocks
// later (the spectrum takes ~5.4 ms of its 21.3 ms). One magnitude-and-log unit serves |S|, |D| and the
// output, and the gain's shifts go a bit a clock: the chip is nearly full. All shifts and adds: a CORDIC (14 iterations of
// two clocks) finds arg X(k), arg X(-k), then turns conj X(-k) by w. The pair's state (angle in 512ths of
// a turn, delta in the levels' 0.376 dB units, both stepped by one toward each new value: medians)
// sits in a 2048 x 18 RAM; the bins 0 (0 Hz) and 2048 (the band's edge) pass straight.
`timescale 1ns/1ps
`default_nettype none
module mon_cmc #(
    parameter integer DZ = 3                   // |delta| up to this passes unscaled (stations' own imbalance)
) (
    input  wire               clk,
    input  wire               rst,
    input  wire               start,
    input  wire [11:0]        k,
    input  wire signed [17:0] xpr, xpi,         // X(k)
    input  wire signed [17:0] xmr, xmi,         // X(-k)
    input  wire [4:0]         bexp,
    output reg                done,
    output reg  [7:0]         level
);
    // ── the pairs' state: {theta (9), delta (9, signed)} ──
    reg  [17:0] stt [0:2047];                   // zero at configuration (the BSRAM's default)
`ifdef SIM
    integer n;
    initial for (n = 0; n < 2048; n = n + 1) stt[n] = 18'd0;
`endif
    reg  [10:0] sa;
    reg  [17:0] sq, swd;
    reg         swe;
    always @(posedge clk) begin
        sq <= stt[sa];
        if (swe) stt[sa] <= swd;
    end

    // atan(2^-i) in 65536ths of a turn
    function [15:0] atan_t(input [3:0] i);
        case (i)
            4'd0: atan_t = 16'd8192;  4'd1: atan_t = 16'd4836;  4'd2: atan_t = 16'd2555;  4'd3: atan_t = 16'd1297;
            4'd4: atan_t = 16'd651;   4'd5: atan_t = 16'd326;   4'd6: atan_t = 16'd163;   4'd7: atan_t = 16'd81;
            4'd8: atan_t = 16'd41;    4'd9: atan_t = 16'd20;    4'd10: atan_t = 16'd10;   4'd11: atan_t = 16'd5;
            4'd12: atan_t = 16'd3;    default: atan_t = 16'd1;
        endcase
    endfunction
    // 256 x 2^(-f/8), f = 1..7
    function [7:0] frac_t(input [2:0] f);
        case (f)
            3'd1: frac_t = 8'd235; 3'd2: frac_t = 8'd215; 3'd3: frac_t = 8'd197; 3'd4: frac_t = 8'd181;
            3'd5: frac_t = 8'd166; 3'd6: frac_t = 8'd152; default: frac_t = 8'd140;
        endcase
    endfunction
    // 16 log2(m): the leading one's place and 4 bits after it
    function [8:0] log16(input [23:0] m);
        integer p, i;
        reg [23:0] t;
        begin
            p = 0;
            for (i = 0; i < 24; i = i + 1) if (m[i]) p = i;
            t = m << (23 - p);
            log16 = (m == 24'd0) ? 9'd0 : {p[4:0], t[22:19]};
        end
    endfunction
    function [22:0] absv(input signed [22:0] v);
        absv = v[22] ? -v : v;
    endfunction

    localparam [4:0] S_IDLE = 5'd0, S_RD = 5'd1, S_RD2 = 5'd2, S_VM = 5'd4, S_RT = 5'd5,
                     S_K = 5'd6, S_SD = 5'd7, S_AB = 5'd8, S_MX = 5'd9, S_UP = 5'd11,
                     S_G0 = 5'd12, S_G1 = 5'd13, S_GM = 5'd14, S_Y = 5'd15, S_YA = 5'd16, S_YM = 5'd17,
                     S_OUT = 5'd19, S_CI = 5'd20;
    reg [4:0]  st, ret;                         // ret: where the CORDIC returns
    reg        bypass;
    reg signed [17:0] pr, pi, mr, mi;
    reg [4:0]  bx;
    reg [8:0]  th;                              // the pair's angle
    reg signed [8:0] dl;                        // the pair's delta
    reg [15:0] php, phm;

    // the CORDIC: vectoring (cm 0: drive y to 0, z the angle) or rotation (cm 1: turn by z)
    reg signed [22:0] cx, cy, sx, sy;
    reg [15:0] cz, at;
    reg [3:0]  ci;
    reg        cm, cph;
    wire       c_up = cm ? !cz[15] : cy[22];    // rotation: z >= 0; vectoring: y < 0

    reg signed [22:0] rr, ri, s2r, s2i, d2r, d2i;
    // one magnitude-and-log unit for |S|, |D| and |Y| (0.26: shared, the chip is nearly full)
    reg signed [22:0] ur, ui;
    reg [22:0] a1, a2, mg;
    reg [8:0]  lg, ls;
    reg [4:0]  mret;
    reg signed [22:0] gr, gi;                   // the scaled part
    reg [4:0]  sh;
    reg [7:0]  fc;
    reg [2:0]  fb;
    reg signed [22:0] acr, aci;

    wire signed [9:0] dli = $signed({1'b0, ls}) - $signed({1'b0, lg});   // this bin's log|S| - log|D|
    wire [15:0] dth = (php + phm) - {th, 7'd0};                         // its angle against the pair's
    wire [8:0]  adl = dl[8] ? -dl : dl;
    wire [8:0]  ex = adl - DZ;                                          // the scaling, past the dead zone
    wire [10:0] lsum = {2'b0, lg} + {2'b0, bx, 4'd0};
    wire [10:0] lv16 = lsum - 11'd16;

    always @(posedge clk) begin
        done <= 1'b0; swe <= 1'b0;
        if (rst) st <= S_IDLE;
        else case (st)
            S_IDLE: if (start) begin
                pr <= xpr; pi <= xpi; mr <= xmr; mi <= xmi; bx <= bexp;
                bypass <= (k[10:0] == 11'd0);           // 0 and 2048 are their own mirrors
                sa <= k[11] ? (11'd0 - k[10:0]) : k[10:0];
                st <= S_RD;
            end
            S_RD: st <= S_RD2;                          // the RAM's read
            S_RD2: begin
                th <= sq[17:9]; dl <= sq[8:0];
                if (bypass) begin ur <= {{4{pr[17]}}, pr, 1'b0}; ui <= {{4{pi[17]}}, pi, 1'b0}; mret <= S_OUT; st <= S_AB; end
                else begin                              // vector X(k)
                    cm <= 1'b0; ci <= 4'd0; cph <= 1'b0; ret <= S_VM;
                    if (pr[17]) begin cx <= -pr; cy <= -pi; cz <= 16'd32768; end
                    else begin cx <= pr; cy <= pi; cz <= 16'd0; end
                    st <= S_CI;
                end
            end
            S_CI: begin                                 // one CORDIC iteration: shift, then add
                cph <= ~cph;
                if (!cph) begin sx <= cx >>> ci; sy <= cy >>> ci; at <= atan_t(ci); end
                else begin
                    if (c_up) begin cx <= cx - sy; cy <= cy + sx; cz <= cz - at; end
                    else begin cx <= cx + sy; cy <= cy - sx; cz <= cz + at; end
                    ci <= ci + 4'd1;
                    if (ci == 4'd13) st <= ret;
                end
            end
            S_VM: begin                                 // arg X(k) in cz; vector X(-k)
                php <= cz;
                cm <= 1'b0; ci <= 4'd0; cph <= 1'b0; ret <= S_RT;
                if (mr[17]) begin cx <= -mr; cy <= -mi; cz <= 16'd32768; end
                else begin cx <= mr; cy <= mi; cz <= 16'd0; end
                st <= S_CI;
            end
            S_RT: begin                                 // arg X(-k) in cz; turn conj X(-k) by the pair's angle
                phm <= cz;
                cm <= 1'b1; ci <= 4'd0; cph <= 1'b0; ret <= S_K;
                if (th[8] ^ th[7]) begin cx <= -mr; cy <= mi; cz <= {th, 7'd0} - 16'd32768; end   // a quarter turn or more
                else begin cx <= mr; cy <= -mi; cz <= {th, 7'd0}; end
                st <= S_CI;
            end
            S_K: begin                                  // the CORDIC's gain out: x 0.60742 (1/K = 0.60725)
                rr <= (cx >>> 1) + (cx >>> 4) + (cx >>> 5) + (cx >>> 6) - (cx >>> 9);
                ri <= (cy >>> 1) + (cy >>> 4) + (cy >>> 5) + (cy >>> 6) - (cy >>> 9);
                st <= S_SD;
            end
            S_SD: begin                                 // 2S and 2D; |2S| first
                s2r <= pr + rr; s2i <= pi + ri; d2r <= pr - rr; d2i <= pi - ri;
                ur <= pr + rr; ui <= pi + ri; mret <= S_MX;
                st <= S_AB;
            end
            // the magnitude unit: |.| ~ max + 3/8 min, then 16 log2, back to mret
            S_AB: begin a1 <= absv(ur); a2 <= absv(ui); st <= S_YA; end
            S_YA: begin mg <= ((a1 > a2) ? a1 : a2) + (((a1 > a2) ? a2 : a1) >> 2) + (((a1 > a2) ? a2 : a1) >> 3); st <= S_YM; end
            S_YM: begin lg <= log16({1'b0, mg}); st <= mret; end
            S_MX: begin ls <= lg; ur <= d2r; ui <= d2i; mret <= S_UP; st <= S_AB; end   // |2D| next
            S_UP: begin                                 // the pair's state one step toward this bin's
                swe <= 1'b1;
                swd[17:9] <= ($signed(dth) > 16'sd64) ? th + 9'd1 : ($signed(dth) < -16'sd64) ? th - 9'd1 : th;
                swd[8:0]  <= ($signed(dli) > $signed({dl[8], dl})) ? ((dl == 9'sd255) ? dl : dl + 9'sd1)
                           : ($signed(dli) < $signed({dl[8], dl})) ? ((dl == -9'sd256) ? dl : dl - 9'sd1) : dl;
                // which part is scaled (by the delta learnt so far): 2^-(|delta| - DZ)/8
                if (!dl[8]) begin gr <= s2r; gi <= s2i; end else begin gr <= d2r; gi <= d2i; end
                sh <= (ex[8:3] > 6'd24) ? 5'd24 : ex[7:3];
                fc <= frac_t(ex[2:0]);
                st <= (adl <= DZ) ? S_Y : S_G0;
            end
            S_G0: begin                                 // the whole octaves, a bit a clock
                if (sh != 5'd0) begin gr <= gr >>> 1; gi <= gi >>> 1; sh <= sh - 5'd1; end
                else begin fb <= 3'd0; acr <= 23'sd0; aci <= 23'sd0; st <= (ex[2:0] == 3'd0) ? S_Y : S_GM; end
            end
            S_GM: begin                                 // x fc / 256: from fc's lowest bit, add and halve
                acr <= (acr + (fc[fb] ? gr : 23'sd0)) >>> 1;
                aci <= (aci + (fc[fb] ? gi : 23'sd0)) >>> 1;
                fb <= fb + 3'd1;
                if (fb == 3'd7) st <= S_G1;
            end
            S_G1: begin gr <= acr; gi <= aci; st <= S_Y; end
            S_Y: begin                                  // Y = 2X' = g (the scaled part) + the other
                if (adl <= DZ) begin ur <= s2r + d2r; ui <= s2i + d2i; end
                else if (!dl[8]) begin ur <= gr + d2r; ui <= gi + d2i; end
                else begin ur <= gr + s2r; ui <= gi + s2i; end
                mret <= S_OUT; st <= S_AB;
            end
            S_OUT: begin                                // Y is 2X': 16 log2 |X'| = log16(|Y|) - 16, then the
                level <= (lsum < 11'd16) ? 8'd0 : (lv16 > 11'd511) ? 8'd255 : lv16[8:1];   // block exponent, as mon_fft's levels
                done <= 1'b1; st <= S_IDLE;
            end
            default: st <= S_IDLE;
        endcase
    end
endmodule
`default_nettype wire
