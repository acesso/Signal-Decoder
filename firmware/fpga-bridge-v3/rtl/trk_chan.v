// Tracking channels (design 0.18): NS slots, each a narrow channel of the
// span for the S3 to follow one signal (doc/plans/bridge-v3/PLAN.md,
// "Monitoring and channels on demand", step 3).
//
//   mix   I/Q (the top 18 bits) times e^(-j phase), phase += nco per input
//         frame: the slot's offset nco * 96 kHz / 2^32 to 0 Hz
//   CIC   3 stages, / 8, 16 or 32 (dec 0..2; 3 is / 32 too): 12, 6 or 3 kHz
//         complex; its droop and aliasing leave the middle half clean
//   out   16-bit I and Q (I in the low half), four samples a 128-bit beat,
//         a tone's level as at the input times the slot's gain (0.19: 0, 12,
//         24 or 36 dB; a quiet band's noise is under 1 LSB at 3 kHz without
//         it), rounded (0.19; floors left -0.625 LSB of DC); each full beat goes to the slot's
//         ring in the DDR3: one beat register for all slots, a toggle, and
//         iq_ring's acknowledgement back (a slot whose beat finds it busy
//         waits, a microsecond or so; a frame arriving meanwhile is held)
//
// One datapath serves the slots in turn, and within a slot I then Q (~25
// clocks a slot per input frame of 1125 at 108 MHz / 96 kHz): one complex
// multiplier (4 DSP), the sine table in logic (block RAM is all used). The
// CIC's state is kept per slot and channel ({slot, I/Q}: 8 entries) in LUT
// memory, copied to working registers and back: the chip's routing ran out
// with every slot's I and Q state side by side. A slot's ring: 65536 beats
// (262144 samples: 21.8 s at 12 kHz) from SLOT_BASE + slot * 65536; head is
// the slot's samples made (the beat of sample s: base + (s / 4) mod 65536).
// Changing a slot's nco or dec restarts nothing: the S3 reads on from head.
`timescale 1ns/1ps
`default_nettype none
module trk_chan #(
    parameter integer NS = 4,
    parameter [21:0]  SLOT_BASE = 22'h2C0000     // after the I/Q ring's 2,880,000 beats
) (
    input  wire              clk,
    input  wire              rst,
    input  wire              in_valid,
    input  wire [23:0]       in_i,
    input  wire [23:0]       in_q,
    input  wire [NS-1:0]     en,
    input  wire [2*NS-1:0]   dec,              // slot k: dec[2k+1:2k]
    input  wire [2*NS-1:0]   gain,             // slot k: gain[2k+1:2k], 12 dB steps (0.19)
    input  wire [32*NS-1:0]  nco,              // slot k: nco[32k+31:32k]
    output reg               beat_tog,         // a beat to write: toggles, data and address held
    output reg  [127:0]      beat_data,
    output reg  [21:0]       beat_addr,
    input  wire              beat_ack,         // (the DDR3's clock) toggles as each beat is written
    output reg  [32*NS-1:0]  head
);
    localparam integer W = 34;                  // the CIC: 19 bits in, gain up to 32^3
    localparam [4:0] S_IDLE = 5'd0, S_LD = 5'd1, S_PH = 5'd2, S_R1 = 5'd3, S_R2 = 5'd4, S_MUL = 5'd5, S_SUM = 5'd6,
                     S_LDC = 5'd7, S_I1 = 5'd8, S_I2 = 5'd9, S_I3 = 5'd10, S_C1 = 5'd11, S_C2 = 5'd12, S_C3 = 5'd13,
                     S_SAT = 5'd14, S_WBC = 5'd15, S_OUT = 5'd16, S_WB = 5'd17, S_NEXT = 5'd18,
                     S_RND = 5'd19, S_C4 = 5'd20, S_C5 = 5'd21;
    reg [4:0] st;
    reg [1:0] k;                                // the slot being served
    reg       c;                                // its channel: 0 I, 1 Q
    reg signed [17:0] xi, xq;                   // this frame
    reg signed [17:0] nx_i, nx_q;               // a frame that came while the slots were busy
    reg        nx_pend;
    reg [2:0]  ack_s;
    always @(posedge clk) ack_s <= {ack_s[1:0], beat_ack};
    wire       busy = beat_tog != ack_s[2];     // the last beat not written yet

    // the state, in LUT memory (no reset: a CIC's state from anywhere is a transient only, the combs
    // cancel what its integrators make of it; head, reset, in flip-flops, gives the sample within a
    // beat, head[1:0], and the beat, head[17:2])
    reg [31:0] phase [0:NS-1] /* synthesis syn_ramstyle = "distributed_ram" */;
    reg [5:0]  cnt [0:NS-1] /* synthesis syn_ramstyle = "distributed_ram" */;   // input frames toward the next output
    reg [95:0] pack [0:NS-1] /* synthesis syn_ramstyle = "distributed_ram" */;
    reg signed [W-1:0] i1 [0:2*NS-1] /* synthesis syn_ramstyle = "distributed_ram" */;   // {slot, channel}
    reg signed [W-1:0] i2 [0:2*NS-1] /* synthesis syn_ramstyle = "distributed_ram" */;
    reg signed [W-1:0] i3 [0:2*NS-1] /* synthesis syn_ramstyle = "distributed_ram" */;
    reg signed [W-1:0] d1 [0:2*NS-1] /* synthesis syn_ramstyle = "distributed_ram" */;
    reg signed [W-1:0] d2 [0:2*NS-1] /* synthesis syn_ramstyle = "distributed_ram" */;
    reg signed [W-1:0] d3 [0:2*NS-1] /* synthesis syn_ramstyle = "distributed_ram" */;
`ifdef SIM
    // the simulator's RAM starts unknown, and an unknown in an integrator stays: zeros (the board
    // starts from anywhere, see above)
    integer j;
    initial for (j = 0; j < 2 * NS; j = j + 1) begin
        i1[j] = 0; i2[j] = 0; i3[j] = 0; d1[j] = 0; d2[j] = 0; d3[j] = 0;
        if (j < NS) begin phase[j] = 0; cnt[j] = 0; pack[j] = 0; end
    end
`endif

    // the working copy: the slot's, then its channel's
    reg        w_en, w_out;                     // w_out: this frame makes an output sample
    reg [1:0]  w_dec;
    reg [4:0]  w_sh;                            // the output's shift: 3 log2 D + 2 less twice the gain
    reg signed [W-1:0] w_rnd;                   // half its LSB (rounding)
    reg signed [33:0] ms_i, ms_q;               // the mixer's sums, before rounding
    reg [31:0] w_ph, w_nco, w_head;
    reg [5:0]  w_cnt, w_max;
    reg [95:0] w_pack;
    reg signed [W-1:0] a1, a2, a3, e1, e2, e3, cc, oc;
    reg [15:0] si, sq;

    // the sine table: cos(a) = sin(a + 128)
    reg  [8:0] pa;
    wire signed [15:0] sn, cs;
    trk_sin_rom u_sin (.clk(clk), .a(pa), .q(sn));
    trk_sin_rom u_cos (.clk(clk), .a(pa + 9'd128), .q(cs));

    reg signed [33:0] p1, p2, p3, p4;           // 18 x 16
    reg signed [18:0] mi, mq;                   // the mixer's output, 19 bits
    wire [2:0] kc = {k, c};

    always @(posedge clk) begin
        if (rst) begin
            st <= S_IDLE; k <= 2'd0; c <= 1'b0; beat_tog <= 1'b0; head <= {32*NS{1'b0}}; nx_pend <= 1'b0;
        end else begin
          if (in_valid && st != S_IDLE) begin nx_i <= in_i[23:6]; nx_q <= in_q[23:6]; nx_pend <= 1'b1; end
          case (st)
            S_IDLE: if (in_valid) begin
                xi <= in_i[23:6]; xq <= in_q[23:6]; k <= 2'd0; st <= S_LD;
            end else if (nx_pend) begin
                xi <= nx_i; xq <= nx_q; nx_pend <= 1'b0; k <= 2'd0; st <= S_LD;
            end
            S_LD: begin                         // the slot's state into the working registers
                w_en <= en[k]; w_dec <= dec[2*k +: 2];
                w_sh <= (dec[2*k +: 2] == 2'd0 ? 5'd11 : dec[2*k +: 2] == 2'd1 ? 5'd14 : 5'd17) - {2'd0, gain[2*k +: 2], 1'b0}; w_ph <= phase[k]; w_nco <= nco[32*k +: 32];
                w_head <= head[32*k +: 32]; w_cnt <= cnt[k]; w_pack <= pack[k];
                st <= S_PH;
            end
            S_PH: if (!w_en) st <= S_NEXT;
                  else begin
                      pa <= w_ph[31:23];
                      w_ph <= w_ph + w_nco;
                      w_max <= w_dec == 2'd0 ? 6'd7 : w_dec == 2'd1 ? 6'd15 : 6'd31;
                      st <= S_R1;
                  end
            S_R1: begin                         // the table: two clocks
                w_rnd <= {{(W-1){1'b0}}, 1'b1} <<< (w_sh - 5'd1);
                if (w_cnt > w_max) w_cnt <= 6'd0;   // from anywhere (a start, a smaller dec)
                st <= S_R2;
            end
            S_R2: st <= S_MUL;
            S_MUL: begin
                p1 <= xi * cs; p2 <= xq * sn; p3 <= xq * cs; p4 <= xi * sn;
                w_out <= w_cnt == w_max;
                w_cnt <= w_cnt == w_max ? 6'd0 : w_cnt + 6'd1;
                st <= S_SUM;
            end
            S_SUM: begin                        // (xi + j xq)(cos - j sin)
                ms_i <= p1 + p2;
                ms_q <= p3 - p4;
                st <= S_RND;
            end
            S_RND: begin                        // / 2^15, rounded
                mi <= (ms_i + 34'sd16384) >>> 15;
                mq <= (ms_q + 34'sd16384) >>> 15;
                c <= 1'b0;
                st <= S_LDC;
            end
            S_LDC: begin                        // the channel's CIC state
                a1 <= i1[kc]; a2 <= i2[kc]; a3 <= i3[kc]; e1 <= d1[kc]; e2 <= d2[kc]; e3 <= d3[kc];
                st <= S_I1;
            end
            S_I1: begin a1 <= a1 + (c ? mq : mi); st <= S_I2; end
            S_I2: begin a2 <= a2 + a1; st <= S_I3; end
            S_I3: begin a3 <= a3 + a2; st <= w_out ? S_C1 : S_WBC; end
            S_C1: begin cc <= a3 - e1; e1 <= a3; st <= S_C2; end
            S_C2: begin cc <= cc - e2; e2 <= cc; st <= S_C3; end
            S_C3: begin cc <= cc - e3; e3 <= cc; st <= S_C4; end
            S_C4: begin cc <= cc + w_rnd; st <= S_C5; end
            S_C5: begin
                // the output: the comb's result / 2^(3 log2 D + 2 - 2 gain), rounded, 16 bits: a tone's
                // level as at the input times the gain (a complex full scale, |I + jQ| over 1, saturates)
                oc <= cc >>> w_sh;
                st <= S_SAT;
            end
            S_SAT: begin
                if (c) sq <= (oc > 32767) ? 16'h7FFF : (oc < -32768) ? 16'h8000 : oc[15:0];
                else   si <= (oc > 32767) ? 16'h7FFF : (oc < -32768) ? 16'h8000 : oc[15:0];
                st <= S_WBC;
            end
            S_WBC: begin                        // the channel's state back; then Q, or the slot's output
                i1[kc] <= a1; i2[kc] <= a2; i3[kc] <= a3; d1[kc] <= e1; d2[kc] <= e2; d3[kc] <= e3;
                if (!c) begin c <= 1'b1; st <= S_LDC; end
                else st <= w_out ? S_OUT : S_WB;
            end
            S_OUT: if (w_head[1:0] != 2'd3) begin   // sample w_head: its place in the beat, w_head[1:0]
                w_pack[32*w_head[1:0] +: 32] <= {sq, si};
                w_head <= w_head + 32'd1;
                st <= S_WB;
            end else if (!busy) begin           // a full beat: out to the DDR3, beat w_head[17:2]
                beat_data <= {sq, si, w_pack};
                beat_addr <= SLOT_BASE + {k, w_head[17:2]};
                beat_tog <= ~beat_tog;
                w_head <= w_head + 32'd1;
                st <= S_WB;
            end
            S_WB: begin                         // the slot's working registers back
                phase[k] <= w_ph; cnt[k] <= w_cnt; pack[k] <= w_pack;
                head[32*k +: 32] <= w_head;
                st <= S_NEXT;
            end
            S_NEXT: if (k == NS - 1) st <= S_IDLE; else begin k <= k + 2'd1; st <= S_LD; end
            default: st <= S_IDLE;
          endcase
        end
    end
endmodule
`default_nettype wire
