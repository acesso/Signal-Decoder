// A deeper FT8 decoder on ft8_lib's waterfall: what stock ft8_lib
// (ftx_find_candidates + ftx_decode_candidate) leaves behind, recovered by
//
//   - LLRs from amplitudes, not decibels (ft8_lib's max-of-dB metric
//     flattens a strong tone against the noise around it)
//   - ordered-statistics decoding (OSD) when belief propagation fails
//   - an a-priori pass for CQ messages (29 + 3 of the 77 bits known)
//   - several passes, each decoded signal masked out of the waterfall
//     before the next candidate search
//
// Shared by the bridge's FT8 receiver (ft8_rx.c) and the PC model
// (firmware/fpga-bridge-v3/model/ft8_wfdec.c), which measures it against
// WSJT-X on the same FPGA rows.
#pragma once
#include <stdbool.h>
#include <stdint.h>

#include <ft8/decode.h>
#include <ft8/message.h>

/** An expected message (WSJT-X's "a7"): what a station heard 30 s before
 *  is likely to send next, near the same frequency and start. */
typedef struct {
    ftx_message_t msg;
    float hz, dt;      // the station's tone 0 (audio Hz) and start (s from the window start) 30 s before
} ft8d_hint_t;

typedef struct {
    int max_cands;     // candidates per pass
    int min_score;     // sync score floor
    int ldpc_iters;
    int passes;        // 1: no masking
    int osd_depth;     // 0 off, 1, 2
    int osd_cands;     // OSD on at most this many failed candidates a pass (the best by sync)
    float osd_max_dist;// accept an OSD codeword only this close (sum of |LLR| disagreeing)
    bool ap_cq;        // an a-priori "CQ ..." try on failed candidates
    bool amp_llr;      // LLRs from amplitudes
    bool sync8;        // candidates from power ratios (WSJT-X's sync8), not ft8_lib's dB differences
    float sync_min;    // its floor (the ratio over the band's 40th percentile)
    // the samples' decoder: what it tries on a candidate (cost control)
    uint8_t bp_metrics;  // bit m: belief propagation on metric m (a, b, c, d)
    uint8_t osd_metrics; // bit m: OSD on metric m
    uint8_t ap_metrics;  // bit m: the a-priori CQ try on metric m
    int osd_pairs;       // order 2 among this many least reliable basis bits
    float sync_q_min;    // OSD and AP only for candidates whose Costas tones hold this share of the power
    uint8_t osd_src;     // OSD on: bit 0 the metric's LLRs, bits 1-2 BP's sums over iterations 0-1, 0-2 (WSJT-X's)
    int min_score_extra; // later passes also search down to this floor (0: no): elsewhere than the subtracted signals,
                         // the new candidates (the budget cuts them first: the order is by score)
    const ft8d_hint_t *hints;  // the samples' decoder: expected messages (ft8d_hints_from), tried where BP fails
    int n_hints;
    float hint_corr;           // a hint is taken when the LLRs agree with its codeword this well (-1..1)
    float hint_margin;         // and better by this than the next message's
    const ftx_candidate_t *cands0;   // pass 0's candidates when the caller has them (the same search on the same waterfall)
    int n_cands0;
    int iq_passes;       // the samples' decoder: passes, each after subtracting what the last decoded
    int budget_ms;       // the samples' decoder: stop taking candidates after this long (0: no limit, or no clock);
                         // a later pass starts only within 60% of it
    bool dm_hw;          // the first pass's candidates on ft8d_dm_hw (the caller has found the window there)
} ft8d_cfg_t;

extern const ft8d_cfg_t FT8D_DEFAULT;

/** Called often during a decode (between candidates, inside OSD): on the
 *  bridge it lets the other tasks on the core run. NULL: nothing. */
extern void (*ft8d_yield)(void);
/** A second worker for ft8d_decode_iq: spawn starts fn(arg) on the other
 *  core and returns, join waits for it. Both NULL: one worker. */
extern void (*ft8d_spawn)(void (*fn)(void *), void *arg);
extern void (*ft8d_join)(void);
/** A microsecond clock for the stage timings in ft8d_stats_t (NULL: none). */
extern int64_t (*ft8d_now_us)(void);
// BP as the FPGA's engine does it (integers, the LLRs in this many bits, scale steps a unit); 0:
// in floats. For the PC model's comparisons; the S3 sends the engine its LLRs the same way.
extern int ft8d_bpq_bits;
extern float ft8d_bpq_scale;
extern void *ft8d_bpq_dump;
extern int ft8d_bpq_iters;
// BP elsewhere (the FPGA's engine, fpga_ldpc.c): lq the LLRs as bp_fixed's (6 bits, 3 steps a unit);
// 0 a codeword in plain, 1 none, -1 not done (BP here instead). NULL: here.
// OSD as an FPGA engine would do it (integers; a model for comparisons): 0 in floats
extern int ft8d_osdq_bits;
extern float ft8d_osdq_scale;
extern void *ft8d_osdq_dump;
// The downsampling to 200 Hz (a model of the FPGA's demodulator, the PC's --ds): 0 one FFT of the
// window and a 3,000-point inverse a candidate; 1 mixed to the band's middle and one FIR decimating by
// 16 (ft8d_ds_taps1 taps); 2 the same and a sharp FIR at 200 Hz (ft8d_ds_taps2), the FFT's taper.
// 3: mode 2 in integers, the FPGA's arithmetic (ft8d_ds_gain: bits of gain after the first stage).
extern int ft8d_ds_mode, ft8d_ds_taps1, ft8d_ds_taps2, ft8d_ds_gain;
extern void *ft8d_dm_dump;     // a FILE *: mode 3's vectors for sim/tb_demod.v (the window, then each call's)
extern int ft8d_dm_dump_n;     // calls to dump
extern float ft8d_ds_cut1;
extern int (*ft8d_bp_hw)(const int8_t *lq, int max_iters, bool early, uint8_t *plain);
// OSD elsewhere (the FPGA's engine): v and ref (or NULL) as osd_decode_q's, a byte a bit ({hard,
// reliability 0-63}); 1 with the winner (cw, 22 bytes) and its distance (best, in 1/3 LLR units),
// 0 no full basis, -1 not done (OSD here instead). NULL: here.
extern int (*ft8d_osd_hw)(const uint8_t *v, const uint8_t *ref, int depth, int pairs, int *best, uint8_t *cw);
// The demodulator elsewhere (the FPGA's, bridge v3 design 0.29): one candidate's downsampling, fine
// sync and symbol DFTs from the window's samples as they came (the first pass), mode 3's integers.
// in: the mixer's phase step a sample, its phase at the first sample stage 1 takes, the first 200 Hz
// sample (ys); out: the best start's Costas power and all 8 tones' there (best, tot), the start (bi,
// from ys) and the fine step (bd, 0-10), the 79 x 8 DFTs {zr, zi}. 0 done, < 0 not (the candidate
// is lost). Used when cfg.dm_hw is set.
typedef struct { uint32_t step, ph0; int ys; } ft8d_dm_in_t;
typedef struct { int64_t best, tot; int bi, bd; int32_t z[79][8][2]; } ft8d_dm_out_t;
extern int (*ft8d_dm_hw)(const ft8d_dm_in_t *in, ft8d_dm_out_t *out);
int ft8d_dm_emulate(const ft8d_dm_in_t *in, ft8d_dm_out_t *out);   // the PC model's (FT8D_PC)

typedef enum { FT8D_BP = 0, FT8D_OSD = 1, FT8D_AP = 2, FT8D_HINT = 3 } ft8d_how_t;

typedef struct {
    ftx_message_t msg;
    ftx_candidate_t cand;
    uint8_t pass;
    uint8_t how;       // ft8d_how_t
    float dist;        // OSD distance (0 for BP)
    float hz, dt;      // the samples' decoder: tone 0 (audio Hz) and the start (s from the window start)
    uint8_t metric;    // which metric decoded it (0 a, 1 b, 2 c, 3 d)
    int8_t snr;        // ft8d_decode_iq: dB in 2500 Hz, read before the signal is subtracted
} ft8d_result_t;

typedef struct {
    int cands, bp, osd, ap, hint, passes_run, tried, osd_runs, gated, cut;   // cut: candidates left for the budget
    float ms_fft, ms_ds, ms_sync, ms_bp, ms_osd;   // with ft8d_now_us set
    float ms_find, ms_rebuild, ms_sub;
} ft8d_stats_t;

/** The window's channel samples, for ft8d_decode_iq: complex, fs 3200 Hz,
 *  n of them (15 s: 48000), sample 0 at the window start, 0 Hz the audio
 *  frequency f_mid_hz (1600) of the waterfall's dial. */
typedef struct {
    float *re, *im;
    int n;
    float fs_hz, f_mid_hz;
} ft8d_iq_t;

/** As ft8d_decode, but each candidate is demodulated from the samples
 *  (which it changes when cfg->iq_passes > 1: decoded signals are
 *  subtracted, and the waterfall is recomputed from what is left)
 *  (WSJT-X's way: downsampled to 200 Hz, fine time and frequency sync,
 *  symbol-exact DFTs, coherent 1-3 symbol metrics). */
int ft8d_decode_iq(ftx_waterfall_t *wf, const ft8d_iq_t *iq, const ft8d_cfg_t *cfg, ft8d_result_t *out, int max_out, ft8d_stats_t *stats);

/** SNR of a decode (dB in 2500 Hz, calibrated against jt9) from the waterfall
 *  it was found in: c its place, median the waterfall's median cell. */
int ft8d_snr(const ftx_waterfall_t *wf, const ftx_candidate_t *c, const ftx_message_t *m, int median);

/** The messages a station sends after `text` (decoded at hz, dt), as hints:
 *  "A B X" -> "A B" with RRR, RR73, 73, each report (+-30, R or not), X
 *  again, and "CQ B X" when X is a grid; "CQ ..." -> the same again. Only
 *  standard calls (no hashes). Returns the hints written (at most max). */
int ft8d_hints_from(const char *text, float hz, float dt, ft8d_hint_t *out, int max);

/** Decodes the waterfall (which it changes: decoded signals are masked).
 *  Returns the messages found (at most max_out), duplicates removed. */
int ft8d_decode(ftx_waterfall_t *wf, const ft8d_cfg_t *cfg, ft8d_result_t *out, int max_out, ft8d_stats_t *stats);

/** Debug: demodulates at a given tone-0 frequency (audio Hz) and start
 *  (s from the window start, searched +-125 ms, +-2.5 Hz). */
bool ft8d_probe_iq(const ft8d_iq_t *iq, const ft8d_cfg_t *cfg, float hz, float t0, ft8d_result_t *res);

/** The error correction for the other decoders on the same (174,91) code (ft4_deep.c): callable from
 *  another task while this one decodes. ft8d_ldpc_init once first (its tables). LLRs positive for a 1,
 *  normalized as here (ft8d_llr_normalize). A message whose CRC holds, its payload as decoded (FT4's
 *  still scrambled): belief propagation (on the FPGA's engine when it is in use), or OSD (order depth,
 *  a codeword within max_dist, the sum of the |LLR| it disagrees with). */
void ft8d_ldpc_init(void);
void ft8d_llr_normalize(float *llr);
bool ft8d_ldpc_bp(const float *llr, int iters, ftx_message_t *msg);
bool ft8d_ldpc_osd(const float *llr, int depth, float max_dist, ftx_message_t *msg, float *dist);

/** Candidates the way WSJT-X's sync8 finds them, on ft8_lib's waterfall:
 *  per frequency, the best time by Costas power over the other tones,
 *  normalized by the band's 40th percentile; best first. */
int ft8d_find_candidates(const ftx_waterfall_t *wf, int max, float sync_min, ftx_candidate_t *out);
