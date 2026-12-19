// FT4 from an FPGA channel's samples (the ft8 design's 3 kHz channels, 3.2 kHz complex, 0 Hz the
// audio 1600 Hz of the channel's dial): ft8_lib's spectrogram of a 7.5 s slot built from them, its
// quick decode, then a deeper pass on the samples themselves, WSJT-X's way (ft4_decode.f90):
//
//   - each candidate downsampled to 333.3 Hz (16 samples a symbol) from one FFT of the slot,
//   - time and frequency found on the four 4 x 4 Costas groups, coherently per group,
//   - the 103 symbols' tones by 16-point DFTs, bit metrics from 1, 2 and 4 symbols summed coherently,
//   - belief propagation on each metric, then ordered statistics (OSD) and an a-priori CQ try,
//   - passes, each after subtracting what the last decoded (and its spectrogram rebuilt).
//
// The error correction is the FT8 deep decoder's (ft8_deep.h: the same (174,91) code). Shared by the
// bridge's FT4 receiver (ft4_rx.c) and the PC model (firmware/fpga-bridge-v3/model/ft4_dec.c).
// One caller at a time: the scratch is static. Its buffers (~0.7 MB, PSRAM on the bridge) are taken
// on first use and given back by ft4d_release, but for the two biggest when ft4d_set_scratch lent them.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include <ft8/decode.h>
#include <ft8/message.h>

#define FT4D_FS   3200            // the channel's rate
#define FT4D_N    24000           // a slot's samples (7.5 s)
#define FT4D_MID  1600.0f         // the channel's 0 Hz in audio

/** Lends the decoder its two biggest buffers (each at least ft4d_scratch_bytes(), kept by the caller
 *  and not freed by ft4d_release): the bridge's, shared with the FT8 deep pass. Without it they are
 *  allocated with the rest. Before the first ft4d_input. */
void ft4d_set_scratch(void *a, void *b, size_t bytes);
size_t ft4d_scratch_bytes(void);

/** A slot's channel samples: sample 0 at the slot's start. */
typedef struct {
    float *re, *im;
    int n;                        // FT4D_N
} ft4d_iq_t;

typedef struct {
    int max_cands;                // ft8_lib's candidate search: at most this many
    int min_score;                // its floor
    int quick_cands;              // the quick decode: the best this many
    int ldpc_iters;
    bool deep;                    // the deep pass after the quick decode
    int passes;                   // the deep pass's (each after subtracting the last's)
    int deep_cands;               // candidates a pass, best first
    int deep_min_score;           // the deep pass's search floor (lower than the quick one's)
    int osd_depth;                // 0 off, 1, 2
    int osd_cands;                // OSD on at most this many candidates a pass (the best by sync)
    float osd_max_dist;           // an OSD codeword only this close
    bool ap_cq;                   // the a-priori CQ try
    int min_sync;                 // OSD and AP only where this many of the 16 Costas tones are right, BP from one fewer
    int budget_ms;                // stop taking candidates after this long (0: no limit, or no clock)
} ft4d_cfg_t;

extern const ft4d_cfg_t FT4D_DEFAULT;

typedef enum { FT4D_QUICK = 0, FT4D_BP = 1, FT4D_OSD = 2, FT4D_AP = 3 } ft4d_how_t;

typedef struct {
    ftx_message_t msg;            // the payload unscrambled (as ftx_message_decode takes it)
    float hz;                     // tone 0, audio Hz
    float dt;                     // the start, s from the slot's start (WSJT-X's DT is this less 0.5)
    int8_t snr;                   // dB in 2500 Hz
    uint8_t how;                  // ft4d_how_t
    uint8_t pass;
    int16_t score;                // the candidate's sync score (ft8_lib's)
    float dist;                   // OSD's distance (0 otherwise)
} ft4d_result_t;

typedef struct {
    int cands, quick, bp, osd, ap, passes, tried, cut;
    float ms_wf, ms_quick, ms_deep;   // with ft4d_now_us set
    uint16_t sync_tried[17], sync_dec[17];   // the deep pass's candidates by their Costas tones right (of 16), and those decoded
} ft4d_stats_t;

/** A microsecond clock for the budget and the timings (NULL: none). */
extern int64_t (*ft4d_now_us)(void);
/** Called between candidates and inside OSD (the bridge: other tasks run). NULL: nothing. */
extern void (*ft4d_yield)(void);
/** Debug: each deep-pass candidate (its place as listed, sync score, Costas tones right, decoded). */
extern void (*ft4d_on_cand)(int pass, float hz, float dt, int score, int sync_ok, int got);

/** Frees the decoder's buffers (taken again on the next call). */
void ft4d_release(void);
/** iq set to the decoder's own input buffer (FT4D_N samples; valid until ft4d_release): filled there,
 *  a slot needs no buffer of its own. false without memory. */
bool ft4d_input(ft4d_iq_t *iq);

/** ft8_lib's FT4 waterfall, as monitor_init lays it out (200-3000 Hz, time_osr 2, freq_osr 2). */
bool ft4d_wf_alloc(ftx_waterfall_t *wf);
void ft4d_wf_free(ftx_waterfall_t *wf);
/** wf from the samples: resampled to 4 kHz, 384-point FFTs every 24 ms, Hann; levels in 0.5 dB
 *  steps with the median cell at 60. Returns the median (60), or -1 without memory. */
int ft4d_wf_fill(ftx_waterfall_t *wf, const ft4d_iq_t *iq);

/** The slot's messages, best first, duplicates removed: ft8_lib's quick decode on wf (filled here
 *  from iq), handed to quick (if set) as soon as it is done, then with cfg->deep the deep pass
 *  (which changes iq: decoded signals are subtracted). Returns the messages (at most max_out). */
int ft4d_decode(const ft4d_iq_t *iq, ftx_waterfall_t *wf, const ft4d_cfg_t *cfg, ft4d_result_t *out, int max_out,
                ft4d_stats_t *st, void (*quick)(const ft4d_result_t *res, int n, void *arg), void *arg);

/** Debug: demodulates at a tone 0 (audio Hz) and a start (s), searched +-78 ms and +-8 Hz: 1 decoded
 *  (*res), 0 not; the Costas tones right and the place found either way. */
int ft4d_probe(const ft4d_iq_t *iq, const ft4d_cfg_t *cfg, float hz, float dt, ft4d_result_t *res, int *sync_ok, float *hz_out, float *dt_out);
