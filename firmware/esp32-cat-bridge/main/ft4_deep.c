// FT4 from an FPGA channel's samples: see ft4_deep.h.
//
// The slot is resampled once to 4 kHz (a symbol 192 samples, whole) with its 0 Hz moved to audio
// 1604.17 Hz, a bin of the waterfall's grid (10.42 Hz, half a tone): the waterfall's 384-point FFTs
// then land on ft8_lib's bins exactly, and the deep pass downsamples by 12 to 333.3 Hz (16 samples a
// symbol, the tones on a 16-point DFT's bins 0-3).
#include "ft4_deep.h"
#include "ft8_deep.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

#include <fft/kiss_fft.h>
#ifndef FT8D_PC
#include "esp_attr.h"                      // EXT_RAM_BSS_ATTR: the scratch in PSRAM (internal RAM is Wi-Fi's)
#endif
#ifndef EXT_RAM_BSS_ATTR
#define EXT_RAM_BSS_ATTR
#endif
#include <ft8/constants.h>
#include <ft8/crc.h>
#include <ft8/encode.h>

#define FS4        4000                    // the slot resampled
#define N4         30000                   // 7.5 s of it
#define SPS        192                     // samples a symbol
#define BAUD       (1.0f / FT4_SYMBOL_PERIOD)
#define F0_BIN     154                     // x4's 0 Hz in half tones: audio 1604.17 Hz
#define F0_AUDIO   (F0_BIN * BAUD / 2)
#define WF_NFFT    384                     // the waterfall's FFT (two symbols: half-tone bins)
#define WF_HOP     96                      // half a symbol
#define WF_BLOCKS  156                     // monitor_init's: (int)(7.5 / 0.048)
#define WF_MIN_BIN 9                       // (int)(200 * 0.048)
#define WF_BINS    136                     // (int)(3000 * 0.048) + 1 - 9
#define WF_MEDIAN  60
#define DS         12                      // 4000 -> 333.3 Hz
#define FSD        (FS4 / (float)DS)
#define ND         (N4 / DS)               // 2500
#define SPSD       16
#define NN         103                     // the symbols between the ramps: 4 Costas groups and 87 data
#define RS_TAPS    241                     // 3.2 -> 4 kHz: up 5, down 4, the filter at 16 kHz
#define T_LO       (-10)                   // the candidates' starts, in symbols (-0.5 .. +1.4 s)
#define T_HI       30
#define MAX_RES    64

int64_t (*ft4d_now_us)(void);
void (*ft4d_yield)(void);
void (*ft4d_on_cand)(int pass, float hz, float dt, int score, int sync_ok, int got);
#define NOW() (ft4d_now_us ? ft4d_now_us() : 0)
#define YIELD() (ft4d_yield ? ft4d_yield() : (void)0)

const ft4d_cfg_t FT4D_DEFAULT = {
    .max_cands = 120, .min_score = 10, .quick_cands = 20, .ldpc_iters = 25,
    .deep = true, .passes = 2, .deep_cands = 25, .deep_min_score = 5,
    .osd_depth = 2, .osd_cands = 25, .osd_max_dist = 60.0f, .ap_cq = true, .min_sync = 9, .budget_ms = 0,
};

// N4's FFT in two steps (N1 x N2): a 30000-point plan's twiddles alone are 240 KB
#define N1         120
#define N2         250
#define TW_LO      128                     // its twiddles e^(-j 2 pi e / N4), e = hi * TW_LO + lo
#define TW_HI      ((N4 + TW_LO - 1) / TW_LO)

static bool s_ready;
EXT_RAM_BSS_ATTR static float s_rs[RS_TAPS];   // the resampler's taps
static kiss_fft_cpx *s_rot;                // e^(-j 2 pi m / 960): the 4.17 Hz move, a period of 960
static kiss_fft_cfg s_cfg_wf, s_cfg_n1, s_cfg_n2, s_cfg_nd;
static kiss_fft_cpx *s_tw;                 // TW_LO + TW_HI: the two-step FFT's twiddles, low then high
static kiss_fft_cpx *s_x4;                 // the slot at 4 kHz (N4)
static kiss_fft_cpx *s_X;                  // its spectrum (N4); before it the input (ft4d_input) and the levels
static kiss_fft_cpx *s_Y, *s_y;            // a candidate's band and its samples (ND)
EXT_RAM_BSS_ATTR static float s_hann[WF_NFFT];
static float *s_wdown;                     // the band's taper by output bin (ND)
#define s_lv ((int16_t *)s_X)              // the waterfall's levels before the median is set (in s_X, free then)
static uint32_t *s_hist;                   // their histogram (4096)
#define TRIG_N 4096
static float *s_sin;                       // TRIG_N + 1 + TRIG_N / 4: sin, and cos as sin shifted

static double bessel_i0(double x) {
    double s = 1, t = 1;
    for (int k = 1; k < 30; k++) { t *= (x / (2 * k)) * (x / (2 * k)); s += t; }
    return s;
}

static void *s_lent[2];                    // ft4d_set_scratch's: s_x4 and s_X, not ours to free

size_t ft4d_scratch_bytes(void) { return sizeof(kiss_fft_cpx) * N4; }
void ft4d_set_scratch(void *a, void *b, size_t bytes) {
    if (s_ready || !a || !b || bytes < ft4d_scratch_bytes()) return;
    s_lent[0] = a;
    s_lent[1] = b;
}

static bool init(void) {
    if (s_ready) return true;
    _Static_assert(sizeof(int16_t) * WF_BLOCKS * 2 * 2 * WF_BINS <= sizeof(kiss_fft_cpx) * N4, "the levels fit in s_X");
    _Static_assert(sizeof(float) * 2 * FT4D_N <= sizeof(kiss_fft_cpx) * N4, "the input fits in s_X");
    s_rot = malloc(sizeof(kiss_fft_cpx) * 960);
    s_tw = malloc(sizeof(kiss_fft_cpx) * (TW_LO + TW_HI));
    s_x4 = s_lent[0] ? s_lent[0] : malloc(sizeof(kiss_fft_cpx) * N4);
    s_X = s_lent[1] ? s_lent[1] : malloc(sizeof(kiss_fft_cpx) * N4);
    s_Y = malloc(sizeof(kiss_fft_cpx) * ND);
    s_y = malloc(sizeof(kiss_fft_cpx) * ND);
    s_wdown = malloc(sizeof(float) * ND);
    s_hist = malloc(sizeof(uint32_t) * 4096);
    s_sin = malloc(sizeof(float) * (TRIG_N + 1 + TRIG_N / 4));
    s_cfg_wf = kiss_fft_alloc(WF_NFFT, 0, NULL, NULL);
    s_cfg_n1 = kiss_fft_alloc(N1, 0, NULL, NULL);
    s_cfg_n2 = kiss_fft_alloc(N2, 0, NULL, NULL);
    s_cfg_nd = kiss_fft_alloc(ND, 1, NULL, NULL);
    if (!s_rot || !s_tw || !s_x4 || !s_X || !s_Y || !s_y || !s_wdown || !s_hist || !s_sin || !s_cfg_wf || !s_cfg_n1 || !s_cfg_n2 ||
        !s_cfg_nd) {
        ft4d_release();
        return false;
    }
    for (int i = 0; i < TW_LO; i++) { s_tw[i].r = (float)cos(-2 * M_PI * i / N4); s_tw[i].i = (float)sin(-2 * M_PI * i / N4); }
    for (int i = 0; i < TW_HI; i++) {
        s_tw[TW_LO + i].r = (float)cos(-2 * M_PI * i * TW_LO / N4);
        s_tw[TW_LO + i].i = (float)sin(-2 * M_PI * i * TW_LO / N4);
    }
    // the resampler: a Kaiser-windowed sinc at 16 kHz, cut at 1600 Hz (the channel passes +-1450 Hz,
    // the 3.2 kHz images start at 1750)
    const double fc = 1600.0 / 16000.0, beta = 8.0;
    double sum = 0;
    for (int k = 0; k < RS_TAPS; k++) {
        double m = k - (RS_TAPS - 1) / 2.0, r = m / ((RS_TAPS - 1) / 2.0);
        double sinc = m == 0 ? 2 * fc : sin(2 * M_PI * fc * m) / (M_PI * m);
        s_rs[k] = (float)(sinc * bessel_i0(beta * sqrt(1 - r * r)) / bessel_i0(beta));
        sum += s_rs[k];
    }
    for (int k = 0; k < RS_TAPS; k++) s_rs[k] = (float)(s_rs[k] / sum * 5);   // x 5: the zeros stuffed in
    for (int m = 0; m < 960; m++) { s_rot[m].r = (float)cos(-2 * M_PI * m / 960); s_rot[m].i = (float)sin(-2 * M_PI * m / 960); }
    for (int i = 0; i < WF_NFFT; i++) { float x = sinf((float)M_PI * i / WF_NFFT); s_hann[i] = x * x; }
    // the band around a signal's middle: flat to +-2 tones, a cosine taper to 0 at +-3 (62.5 Hz)
    const float df = FS4 / (float)N4;
    for (int j = 0; j < ND; j++) {
        float f = fabsf((j < ND / 2 ? j : j - ND) * df), a = 2 * BAUD, b = 3 * BAUD;
        s_wdown[j] = (f <= a ? 1.0f : f >= b ? 0.0f : 0.5f * (1 + cosf((float)M_PI * (f - a) / (b - a)))) / N4;   // (the FFTs' gain off)
    }
    for (int i = 0; i <= TRIG_N + TRIG_N / 4; i++) s_sin[i] = sinf(2 * (float)M_PI * i / TRIG_N);
    ft8d_ldpc_init();
    s_ready = true;
    return true;
}

void ft4d_release(void) {
    if (s_x4 != s_lent[0]) free(s_x4);
    if (s_X != s_lent[1]) free(s_X);
    free(s_rot); free(s_tw); free(s_Y); free(s_y); free(s_wdown); free(s_hist); free(s_sin);
    free(s_cfg_wf); free(s_cfg_n1); free(s_cfg_n2); free(s_cfg_nd);   // (kiss_fft_alloc: one block each)
    s_rot = s_tw = s_x4 = s_X = s_Y = s_y = NULL;
    s_wdown = s_sin = NULL;
    s_hist = NULL;
    s_cfg_wf = s_cfg_n1 = s_cfg_n2 = s_cfg_nd = NULL;
    s_ready = false;
}

bool ft4d_input(ft4d_iq_t *iq) {
    if (!init()) return false;
    iq->re = (float *)s_X;
    iq->im = iq->re + FT4D_N;
    iq->n = FT4D_N;
    return true;
}

// s_X = the FFT of s_x4 (forward, unscaled, as kiss_fft): N1-point FFTs down the columns of x4 as an
// N1 x N2 matrix (x[N2 n1 + n2]), the twiddles e^(-j 2 pi n2 k1 / N4), then N2-point FFTs along k1's
// columns in place (X[k1 + N1 k2])
static void fft_n4(void) {
    EXT_RAM_BSS_ATTR static kiss_fft_cpx a[N2], b[N2];
    for (int n2 = 0; n2 < N2; n2++) {
        for (int n1 = 0; n1 < N1; n1++) a[n1] = s_x4[N2 * n1 + n2];
        kiss_fft(s_cfg_n1, a, b);
        for (int k1 = 0; k1 < N1; k1++) {
            const int e = n2 * k1;
            const kiss_fft_cpx lo = s_tw[e % TW_LO], hi = s_tw[TW_LO + e / TW_LO];
            const float wr = lo.r * hi.r - lo.i * hi.i, wi = lo.r * hi.i + lo.i * hi.r;
            s_X[n2 * N1 + k1] = (kiss_fft_cpx){ b[k1].r * wr - b[k1].i * wi, b[k1].r * wi + b[k1].i * wr };
        }
    }
    for (int k1 = 0; k1 < N1; k1++) {
        for (int n2 = 0; n2 < N2; n2++) a[n2] = s_X[n2 * N1 + k1];
        kiss_fft(s_cfg_n2, a, b);
        for (int k2 = 0; k2 < N2; k2++) s_X[k1 + N1 * k2] = b[k2];
        if ((k1 & 31) == 31) YIELD();
    }
}

static inline void fast_sincos(float turns, float *sn, float *cs) {   // turns in [0, 1)
    float x = turns * TRIG_N;
    int i = (int)x;
    float f = x - i;
    *sn = s_sin[i] + f * (s_sin[i + 1] - s_sin[i]);
    *cs = s_sin[i + TRIG_N / 4] + f * (s_sin[i + TRIG_N / 4 + 1] - s_sin[i + TRIG_N / 4]);
}

// ── the slot at 4 kHz ──
// y[m] = 5 sum_k h[k] u[4m + 120 - k], u the input with 4 zeros after each sample (16 kHz): only the
// taps on input samples count, every 5th. Then moved 4.17 Hz down (its 0 Hz from audio 1600 to 1604.17).
static void resample(const ft4d_iq_t *iq) {
    const int c = (RS_TAPS - 1) / 2;
    for (int m = 0; m < N4; m++) {
        int p = 4 * m + c, r = p % 5;
        float ar = 0, ai = 0;
        for (int k = r, n = (p - r) / 5; k < RS_TAPS; k += 5, n--) {
            if (n < 0) break;
            if (n >= iq->n) continue;
            ar += s_rs[k] * iq->re[n];
            ai += s_rs[k] * iq->im[n];
        }
        const kiss_fft_cpx w = s_rot[m % 960];
        s_x4[m].r = ar * w.r - ai * w.i;
        s_x4[m].i = ar * w.i + ai * w.r;
        if ((m & 2047) == 2047) YIELD();
    }
}

// ── the waterfall ──
bool ft4d_wf_alloc(ftx_waterfall_t *wf) {
    memset(wf, 0, sizeof *wf);
    wf->max_blocks = WF_BLOCKS;
    wf->num_bins = WF_BINS;
    wf->time_osr = 2;
    wf->freq_osr = 2;
    wf->block_stride = 2 * 2 * WF_BINS;
    wf->protocol = FTX_PROTOCOL_FT4;
    wf->mag = malloc((size_t)WF_BLOCKS * wf->block_stride);
    return wf->mag != NULL;
}

void ft4d_wf_free(ftx_waterfall_t *wf) { free(wf->mag); wf->mag = NULL; }

// block j, half h: the 384 samples ending at (2j + h + 1) * 96, as monitor_process frames them (zeros
// before the slot); levels 20 log10 |X|^2 (0.5 dB steps), then shifted to put the median at 60
static int wf_build(ftx_waterfall_t *wf) {
    EXT_RAM_BSS_ATTR static kiss_fft_cpx in[WF_NFFT], out[WF_NFFT];
    int o = 0;
    for (int j = 0; j < WF_BLOCKS; j++)
        for (int h = 0; h < 2; h++) {
            if (!h && (j & 15) == 15) YIELD();
            const int end = (2 * j + h + 1) * WF_HOP, start = end - WF_NFFT;
            for (int i = 0; i < WF_NFFT; i++) {
                int n = start + i;
                if (n < 0 || n >= N4) { in[i].r = in[i].i = 0; continue; }
                in[i].r = s_x4[n].r * s_hann[i];
                in[i].i = s_x4[n].i * s_hann[i];
            }
            kiss_fft(s_cfg_wf, in, out);
            for (int fs = 0; fs < 2; fs++)
                for (int b = 0; b < WF_BINS; b++) {
                    int k = 2 * (WF_MIN_BIN + b) + fs - F0_BIN;
                    const kiss_fft_cpx x = out[(k + WF_NFFT) % WF_NFFT];
                    float p = x.r * x.r + x.i * x.i;
                    s_lv[o++] = (int16_t)lroundf(6.0206f * log2f(p + 1e-20f));
                }
        }
    memset(s_hist, 0, sizeof(uint32_t) * 4096);
    for (int i = 0; i < o; i++) { int v = s_lv[i] + 2048; s_hist[v < 0 ? 0 : v > 4095 ? 4095 : v]++; }
    int med = 0;
    for (uint32_t acc = 0; med < 4095 && acc + s_hist[med] < (uint32_t)o / 2; med++) acc += s_hist[med];
    const int shift = WF_MEDIAN - (med - 2048);
    for (int i = 0; i < o; i++) { int v = s_lv[i] + shift; wf->mag[i] = (uint8_t)(v < 0 ? 0 : v > 255 ? 255 : v); }
    wf->num_blocks = WF_BLOCKS;
    return WF_MEDIAN;
}

int ft4d_wf_fill(ftx_waterfall_t *wf, const ft4d_iq_t *iq) {
    if (!init()) return -1;
    resample(iq);
    return wf_build(wf);
}

// ── candidates: ft8_lib's FT4 sync score (decode.c), over a wider range of starts ──
static int sync_score(const ftx_waterfall_t *wf, const ftx_candidate_t *c) {
    int score = 0, num = 0;
    const uint8_t *mag = wf->mag + (((c->time_offset * wf->time_osr + c->time_sub) * wf->freq_osr + c->freq_sub) * wf->num_bins + c->freq_offset);
    for (int m = 0; m < FT4_NUM_SYNC; m++)
        for (int k = 0; k < FT4_LENGTH_SYNC; k++) {
            int block = 1 + FT4_SYNC_OFFSET * m + k, abs_b = c->time_offset + block;
            if (abs_b < 0) continue;
            if (abs_b >= wf->num_blocks) break;
            const uint8_t *p = mag + block * wf->block_stride;
            int sm = kFT4_Costas_pattern[m][k];
            if (sm > 0) { score += p[sm] - p[sm - 1]; num++; }
            if (sm < 3) { score += p[sm] - p[sm + 1]; num++; }
            if (k > 0 && abs_b > 0) { score += p[sm] - p[sm - wf->block_stride]; num++; }
            if (k + 1 < FT4_LENGTH_SYNC && abs_b + 1 < wf->num_blocks) { score += p[sm] - p[sm + wf->block_stride]; num++; }
        }
    return num ? score / num : 0;
}

// the Costas tones that are the loudest of their symbol's four cells (of 16): a sharper test than the
// score for a weak signal (noise has about 4)
static int wf_matches(const ftx_waterfall_t *wf, const ftx_candidate_t *c) {
    const uint8_t *mag = wf->mag + (((c->time_offset * wf->time_osr + c->time_sub) * wf->freq_osr + c->freq_sub) * wf->num_bins + c->freq_offset);
    int n = 0;
    for (int m = 0; m < FT4_NUM_SYNC; m++)
        for (int k = 0; k < FT4_LENGTH_SYNC; k++) {
            int block = 1 + FT4_SYNC_OFFSET * m + k, abs_b = c->time_offset + block;
            if (abs_b < 0 || abs_b >= wf->num_blocks) continue;
            const uint8_t *p = mag + block * wf->block_stride;
            int sm = kFT4_Costas_pattern[m][k], best = 0;
            for (int t = 1; t < 4; t++) if (p[t] > p[best]) best = t;
            n += best == sm;
        }
    return n;
}

// the best `max` with a score of min_score or more, best first
static int find_cands(const ftx_waterfall_t *wf, int max, int min_score, ftx_candidate_t *out) {
    int n = 0;
    ftx_candidate_t c;
    for (c.time_sub = 0; c.time_sub < 2; c.time_sub++)
        for (c.freq_sub = 0; c.freq_sub < 2; c.freq_sub++)
            for (c.time_offset = T_LO; c.time_offset < T_HI; c.time_offset++, YIELD())
                for (c.freq_offset = 0; c.freq_offset + 3 < wf->num_bins; c.freq_offset++) {
                    c.score = (int16_t)sync_score(wf, &c);
                    if (c.score < min_score || (n == max && c.score <= out[n - 1].score)) continue;
                    int at = n < max ? n++ : max - 1;
                    while (at > 0 && out[at - 1].score < c.score) { out[at] = out[at - 1]; at--; }
                    out[at] = c;
                }
    return n;
}

static float cand_hz(const ftx_candidate_t *c) { return (WF_MIN_BIN + c->freq_offset + c->freq_sub / 2.0f) * BAUD; }
// the start of the ramp symbol: a waterfall row's FFT is centred half a symbol before its time
static float cand_dt(const ftx_candidate_t *c) { return (c->time_offset + c->time_sub / 2.0f) * FT4_SYMBOL_PERIOD - FT4_SYMBOL_PERIOD; }

// the waterfall place nearest a start and a tone 0
static ftx_candidate_t place_of(float hz, float dt) {
    ftx_candidate_t c = { 0 };
    int t = (int)lroundf((dt + FT4_SYMBOL_PERIOD) / FT4_SYMBOL_PERIOD * 2), f = (int)lroundf((hz / BAUD - WF_MIN_BIN) * 2);
    c.time_offset = (int16_t)(t >= 0 ? t / 2 : -((-t + 1) / 2));
    c.time_sub = (uint8_t)(t - 2 * c.time_offset);
    c.freq_offset = (int16_t)(f / 2);
    c.freq_sub = (uint8_t)(f - 2 * c.freq_offset);
    return c;
}

// SNR (dB in 2500 Hz) from the waterfall: the decoded tones' cells against the noise (the median cell
// is ln 2 of an exponential's mean), the top fifth of the cells left out (a burst on the signal); the
// cells' noise bandwidth is the Hann's 1.5 bins (15.6 Hz); calibrated against jt9 -5 on 163 slots of 40 m
static int cmp_u8(const void *a, const void *b) { return *(const uint8_t *)a - *(const uint8_t *)b; }
static int snr_of(const ftx_waterfall_t *wf, const ftx_candidate_t *c, const ftx_message_t *m) {
    uint8_t tones[FT4_NN], v[NN];
    ft4_encode(m->payload, tones);
    int k = 0;
    for (int s = 1; s <= NN; s++) {
        int block = c->time_offset + s, bin = c->freq_offset + tones[s];
        if (block < 0 || block >= wf->num_blocks || bin < 0 || bin >= wf->num_bins) continue;
        v[k++] = wf->mag[block * wf->block_stride + c->time_sub * wf->freq_osr * wf->num_bins + c->freq_sub * wf->num_bins + bin];
    }
    if (k < 10) return -30;
    qsort(v, k, 1, cmp_u8);
    const int keep = k - k / 5;
    float sum = 0;
    for (int i = 0; i < keep; i++) sum += powf(10.0f, (v[i] - WF_MEDIAN) / 20.0f);
    float sn = sum / keep * 0.6931f - 1;
    float snr = 10 * log10f(sn > 1e-3f ? sn : 1e-3f) - 20.9f;
    return snr < -30 ? -30 : snr > 40 ? 40 : (int)lroundf(snr);
}

static void unscramble(ftx_message_t *m) { for (int i = 0; i < 10; i++) m->payload[i] ^= kFT4_XOR_sequence[i]; }
static bool same_payload(const ftx_message_t *a, const ftx_message_t *b) { return !memcmp(a->payload, b->payload, 10); }

// ── the deep pass: one candidate ──
// the band of tone 0 at f0 (audio), from the slot's spectrum: s_y at 333.3 Hz with tone 0 at 0 Hz
static void downsample(float f0) {
    const float df = FS4 / (float)N4;
    const float fb = f0 + 1.5f * BAUD - F0_AUDIO;     // the signal's middle in x4
    const int kc = (int)lroundf(fb / df);
    const float resid = fb - kc * df;
    for (int j = 0; j < ND; j++) {
        int jj = j < ND / 2 ? j : j - ND, src = ((kc + jj) % N4 + N4) % N4;
        s_Y[j].r = s_X[src].r * s_wdown[j];
        s_Y[j].i = s_X[src].i * s_wdown[j];
    }
    kiss_fft(s_cfg_nd, s_Y, s_y);
    // tone 0 sits at resid - 1.5 tones: to 0 Hz
    const float step = -(resid - 1.5f * BAUD) / FSD;  // turns a sample
    float ph = 0;
    for (int n = 0; n < ND; n++) {
        float sn, cs;
        fast_sincos(ph, &sn, &cs);
        float r = s_y[n].r, i = s_y[n].i;
        s_y[n].r = r * cs - i * sn;
        s_y[n].i = r * sn + i * cs;
        ph += step;
        ph -= floorf(ph);
    }
}

// the DFTs' twiddles for a frequency offset dfo (Hz): tone k at k + dfo / BAUD bins, and each symbol's
// own turn (its start's phase at dfo), so that the offset needs no pass over the samples
EXT_RAM_BSS_ATTR static kiss_fft_cpx s_twd[4][SPSD], s_symrot[FT4_NN + 1];
static void twiddles(float dfo) {
    const float u = dfo / BAUD;
    for (int k = 0; k < 4; k++)
        for (int n = 0; n < SPSD; n++) {
            float t = -(k + u) * n / SPSD;
            t -= floorf(t);
            fast_sincos(t, &s_twd[k][n].i, &s_twd[k][n].r);
        }
    for (int s = 0; s <= FT4_NN; s++) {
        float t = -u * s;                          // dfo over s symbols, in turns
        t -= floorf(t);
        fast_sincos(t, &s_symrot[s].i, &s_symrot[s].r);
    }
}

// symbol s's DFT (s 0 the ramp) at tone k, the frame starting at sample i, at the offset twiddles() set
static inline kiss_fft_cpx sym_dft(int i, int s, int k) {
    float zr = 0, zi = 0;
    const int n0 = i + s * SPSD;
    const kiss_fft_cpx *w = s_twd[k];
    if (n0 >= 0 && n0 + SPSD <= ND)
        for (int n = 0; n < SPSD; n++) {
            const kiss_fft_cpx x = s_y[n0 + n];
            zr += x.r * w[n].r - x.i * w[n].i;
            zi += x.r * w[n].i + x.i * w[n].r;
        }
    else
        for (int n = 0; n < SPSD; n++) {
            int at = n0 + n;
            if (at < 0 || at >= ND) continue;
            const kiss_fft_cpx x = s_y[at];
            zr += x.r * w[n].r - x.i * w[n].i;
            zi += x.r * w[n].i + x.i * w[n].r;
        }
    const kiss_fft_cpx r = s_symrot[s];
    return (kiss_fft_cpx){ zr * r.r - zi * r.i, zr * r.i + zi * r.r };
}

// the Costas groups, each summed coherently (a tone's whole cycles a symbol keep the phase)
static float sync_at(int i) {
    float s = 0;
    for (int g = 0; g < 4; g++) {
        float zr = 0, zi = 0;
        for (int k = 0; k < 4; k++) {
            kiss_fft_cpx z = sym_dft(i, 1 + FT4_SYNC_OFFSET * g + k, kFT4_Costas_pattern[g][k]);
            zr += z.r; zi += z.i;
        }
        s += sqrtf(zr * zr + zi * zi);
    }
    return s;
}

static const uint8_t GRAY[4] = { 0, 1, 3, 2 };

// WSJT-X's three bit metrics (get_ft4_bitmetrics.f90): 1, 2 and 4 symbols summed coherently
static void bit_metrics(kiss_fft_cpx (*cs)[4], float (*bm)[2 * NN]) {
    EXT_RAM_BSS_ATTR static float s2[256];
    for (int q = 0; q < 3; q++) {
        const int nsym = q == 0 ? 1 : q == 1 ? 2 : 4, nt = 1 << (2 * nsym), ibmax = 2 * nsym - 1;
        for (int ks = 0; ks + nsym <= NN; ks += nsym) {
            for (int i = 0; i < nt; i++) {
                float r = 0, im = 0;
                for (int j = 0; j < nsym; j++) {
                    int t = GRAY[(i >> (2 * (nsym - 1 - j))) & 3];
                    r += cs[ks + j][t].r;
                    im += cs[ks + j][t].i;
                }
                s2[i] = r * r + im * im;
            }
            for (int ib = 0; ib <= ibmax; ib++) {
                int bit = ibmax - ib;
                float m1 = -1, m0 = -1;
                for (int i = 0; i < nt; i++) {
                    if ((i >> bit) & 1) { if (s2[i] > m1) m1 = s2[i]; }
                    else if (s2[i] > m0) m0 = s2[i];
                }
                bm[q][2 * ks + ib] = sqrtf(m1) - sqrtf(m0);
            }
        }
    }
    // the symbols the longer sums do not reach (the last Costas group's, outside the data): as the shorter
    for (int b = 2 * 102; b < 2 * NN; b++) bm[1][b] = bm[0][b];
    for (int b = 2 * 100; b < 2 * 102; b++) bm[2][b] = bm[1][b];
    for (int b = 2 * 102; b < 2 * NN; b++) bm[2][b] = bm[0][b];
}

// the data bits' metrics (symbols 5-33, 38-66, 71-99 of the frame: cs 4-32, 37-65, 70-98)
static void llr_of(const float *bm, float *llr) {
    memcpy(llr, bm + 8, 58 * sizeof(float));
    memcpy(llr + 58, bm + 74, 58 * sizeof(float));
    memcpy(llr + 116, bm + 140, 58 * sizeof(float));
    ft8d_llr_normalize(llr);
}

// a-priori "CQ ...": c28 = 2, r1 = 0, i3 = 1, through FT4's scrambling (the codeword's bits are the
// message's XOR the sequence)
static void apply_ap_cq(float *llr) {
    float big = 0;
    for (int i = 0; i < FTX_LDPC_N; i++) if (fabsf(llr[i]) > big) big = fabsf(llr[i]);
    big *= 1.1f;
    for (int i = 0; i < 77; i++) {
        if (i >= 29 && i < 74) continue;
        int m = i == 26 || i == 76;
        int r = (kFT4_XOR_sequence[i / 8] >> (7 - i % 8)) & 1;
        llr[i] = (m ^ r) ? big : -big;
    }
}

typedef struct { float sync; int sync_ok; float hz, dt; } demod_t;

// one candidate: tone 0 near f0, starting near t0. 1 decoded (how in *how), 0 not
static int demod_one(const ft4d_cfg_t *cfg, float f0, float t0, bool allow_osd, ftx_message_t *msg, uint8_t *how, float *dist,
                     demod_t *d) {
    EXT_RAM_BSS_ATTR static kiss_fft_cpx cs[NN][4];
    EXT_RAM_BSS_ATTR static float bm[3][2 * NN], llr[3][FTX_LDPC_N];
    d->sync_ok = 0;
    downsample(f0);
    // time and frequency: every other sample (6 ms) of +-78 ms by 2 Hz over +-8, then the neighbours
    const int i0 = (int)lroundf(t0 * FSD);
    float best = -1, bf = 0;
    int bi = i0;
    for (float dfo = -8; dfo <= 8.01f; dfo += 2) {
        twiddles(dfo);
        for (int i = i0 - 26; i <= i0 + 26; i += 2) {
            float s = sync_at(i);
            if (s > best) { best = s; bi = i; bf = dfo; }
        }
    }
    const int ci = bi;
    const float cf = bf;
    for (float dfo = cf - 1.5f; dfo <= cf + 1.51f; dfo += 0.5f) {
        twiddles(dfo);
        for (int i = ci - 1; i <= ci + 1; i++) {
            float s = sync_at(i);
            if (s > best) { best = s; bi = i; bf = dfo; }
        }
    }
    twiddles(bf);
    for (int s = 0; s < NN; s++)
        for (int k = 0; k < 4; k++) cs[s][k] = sym_dft(bi, s + 1, k);
    int ok = 0;
    for (int g = 0; g < 4; g++)
        for (int k = 0; k < 4; k++) {
            const kiss_fft_cpx *c = cs[FT4_SYNC_OFFSET * g + k];
            int arg = 0;
            float pm = -1;
            for (int t = 0; t < 4; t++) { float p = c[t].r * c[t].r + c[t].i * c[t].i; if (p > pm) { pm = p; arg = t; } }
            ok += arg == kFT4_Costas_pattern[g][k];
        }
    d->sync = best; d->sync_ok = ok; d->hz = f0 + bf; d->dt = bi / FSD;
    if (ok < cfg->min_sync - 1) return 0;          // no sync there: 117 slots of 40 m decoded nothing under 9 of 16
    bit_metrics(cs, bm);
    for (int q = 0; q < 3; q++) llr_of(bm[q], llr[q]);
    static const int ORDER[3] = { 0, 2, 1 };
    for (int q = 0; q < 3; q++)
        if (ft8d_ldpc_bp(llr[ORDER[q]], cfg->ldpc_iters, msg)) { *how = FT4D_BP; *dist = 0; return 1; }
    if (!allow_osd || ok < cfg->min_sync) return 0;
    if (cfg->ap_cq) {
        float ap[FTX_LDPC_N];
        memcpy(ap, llr[0], sizeof ap);
        apply_ap_cq(ap);
        if (ft8d_ldpc_bp(ap, cfg->ldpc_iters, msg)) { *how = FT4D_AP; *dist = 0; return 1; }
    }
    if (cfg->osd_depth > 0) {
        float bd = cfg->osd_max_dist;
        bool any = false;
        for (int q = 0; q < 3; q++) {
            ftx_message_t mm;
            float dd;
            YIELD();
            if (ft8d_ldpc_osd(llr[ORDER[q]], cfg->osd_depth, bd, &mm, &dd)) { *msg = mm; *dist = dd; bd = dd; any = true; }
        }
        if (any) { *how = FT4D_OSD; return 1; }
    }
    return 0;
}

// ── subtraction ──
#define GFSK_K 5.336446f   // pi * sqrt(2 / ln 2)
#define SUB_HALF 400       // the amplitude's moving average: +-0.1 s
#define SUB_RING 1024
typedef struct { const uint8_t *tones; const float *pulse; int j, sj, rem; float base, peak, ph; } osc_t;
EXT_RAM_BSS_ATTR static float s_pulse[3 * SPS];
static void osc_start(osc_t *o, const uint8_t *tones, float base) {
    *o = (osc_t){ .tones = tones, .pulse = s_pulse, .j = SPS, .sj = 1, .rem = 0, .base = base, .peak = 1.0f / SPS, .ph = 0 };
}
// the frame's 105 symbols (the ramps the first and last tones again), the GFSK pulse 3 symbols long
static inline void osc_next(osc_t *o, float *re, float *im) {
    fast_sincos(o->ph, im, re);
    float d = o->base;
    for (int s = o->sj - 2; s <= o->sj; s++) {
        if (s < -1 || s > FT4_NN) continue;
        int t = o->tones[s < 0 ? 0 : s >= FT4_NN ? FT4_NN - 1 : s];
        if (t) d += o->peak * t * o->pulse[o->j - s * SPS];
    }
    o->ph += d;
    o->ph -= floorf(o->ph);
    o->j++;
    if (++o->rem == SPS) { o->rem = 0; o->sj++; }
}
// the ramps' amplitude: up over the first symbol, down over the last
static inline float ramp(int k) {
    const int nw = FT4_NN * SPS;
    if (k < SPS) return 0.5f * (1 - cosf((float)M_PI * k / SPS));
    if (k >= nw - SPS) return 0.5f * (1 - cosf((float)M_PI * (nw - 1 - k) / SPS));
    return 1;
}

static void subtract(const ftx_message_t *msg, float hz, float dt) {
    uint8_t tones[FT4_NN];
    ft4_encode(msg->payload, tones);
    tones[0] = tones[1];
    tones[FT4_NN - 1] = tones[FT4_NN - 2];
    static bool pulsed;
    if (!pulsed) {
        for (int i = 0; i < 3 * SPS; i++) {
            float t = i / (float)SPS - 1.5f;
            s_pulse[i] = (erff(GFSK_K * 1.0f * (t + 0.5f)) - erff(GFSK_K * 1.0f * (t - 0.5f))) / 2;
        }
        pulsed = true;
    }
    EXT_RAM_BSS_ATTR static float ring[SUB_RING][4];                  // x conj(r), and r
    const int nw = FT4_NN * SPS;
    const float base = (hz - F0_AUDIO) / FS4;
    osc_t o;
    // the start to the sample: +-12 samples (3 ms) in steps of 2
    enum { NOFF = 13 };
    int n0 = (int)lroundf(dt * FS4), best_off = 0;
    float cr[NOFF] = { 0 }, ci[NOFF] = { 0 };
    osc_start(&o, tones, base);
    for (int k = 0; k < nw; k++) {
        float r, q;
        osc_next(&o, &r, &q);
        if (k & 3) continue;
        for (int i = 0; i < NOFF; i++) {
            int n = n0 + 2 * i - 12 + k;
            if (n < 0 || n >= N4) continue;
            cr[i] += s_x4[n].r * r + s_x4[n].i * q;
            ci[i] += s_x4[n].i * r - s_x4[n].r * q;
        }
    }
    float best = -1;
    for (int i = 0; i < NOFF; i++) {
        float p = cr[i] * cr[i] + ci[i] * ci[i];
        if (p > best) { best = p; best_off = 2 * i - 12; }
    }
    n0 += best_off;
    osc_start(&o, tones, base);
    float sr = 0, si = 0;
    int cnt = 0;
    for (int k = -SUB_HALF; k < nw + SUB_HALF; k++) {
        int kin = k + SUB_HALF, kout = k - SUB_HALF - 1;
        if (kin < nw) {
            float *e = ring[kin & (SUB_RING - 1)];
            osc_next(&o, &e[2], &e[3]);
            float a = ramp(kin);
            e[2] *= a; e[3] *= a;
            int n = n0 + kin;
            if (n >= 0 && n < N4) {
                e[0] = s_x4[n].r * e[2] + s_x4[n].i * e[3];
                e[1] = s_x4[n].i * e[2] - s_x4[n].r * e[3];
            } else e[0] = e[1] = 0;
            sr += e[0]; si += e[1];
            cnt++;
        }
        if (kout >= 0 && kout < nw) {
            const float *e = ring[kout & (SUB_RING - 1)];
            sr -= e[0]; si -= e[1];
            cnt--;
        }
        if (k >= 0 && k < nw && cnt > 0) {
            const float inv = 1.0f / cnt, ar = sr * inv, ai = si * inv, *e = ring[k & (SUB_RING - 1)];
            int n = n0 + k;
            if (n >= 0 && n < N4) {
                s_x4[n].r -= ar * e[2] - ai * e[3];
                s_x4[n].i -= ar * e[3] + ai * e[2];
            }
        }
    }
}

// ── the slot ──
static bool near_one(const ft4d_result_t *res, int n, float hz, float dt) {
    for (int i = 0; i < n; i++) if (fabsf(res[i].hz - hz) < 0.6f * BAUD && fabsf(res[i].dt - dt) < 2.5f * FT4_SYMBOL_PERIOD) return true;
    return false;
}

int ft4d_decode(const ft4d_iq_t *iq, ftx_waterfall_t *wf, const ft4d_cfg_t *cfg, ft4d_result_t *out, int max_out,
                ft4d_stats_t *st, void (*quick)(const ft4d_result_t *res, int n, void *arg), void *arg) {
    memset(st, 0, sizeof *st);
    if (!init() || !wf->mag) return 0;
    if (max_out > MAX_RES) max_out = MAX_RES;
    EXT_RAM_BSS_ATTR static ftx_candidate_t cands[200];
    const int max_c = cfg->max_cands < 200 ? cfg->max_cands : 200;
    int64_t t0 = NOW();
    resample(iq);
    wf_build(wf);
    st->ms_wf = (NOW() - t0) / 1000.0f;
    // ft8_lib's quick decode
    t0 = NOW();
    int nc = find_cands(wf, max_c, cfg->min_score, cands), n = 0;
    st->cands = nc;
    for (int i = 0; i < nc && i < cfg->quick_cands && n < max_out; i++) {
        if ((i & 7) == 0) YIELD();
        ftx_message_t msg;
        ftx_decode_status_t ds;
        if (!ftx_decode_candidate(wf, &cands[i], cfg->ldpc_iters, &msg, &ds)) continue;
        bool dup = false;
        for (int k = 0; k < n && !dup; k++) dup = same_payload(&out[k].msg, &msg);
        if (dup) continue;
        ft4d_result_t *r = &out[n++];
        *r = (ft4d_result_t){ .msg = msg, .hz = cand_hz(&cands[i]), .dt = cand_dt(&cands[i]), .how = FT4D_QUICK, .score = cands[i].score };
        r->snr = (int8_t)snr_of(wf, &cands[i], &msg);
    }
    st->quick = n;
    st->ms_quick = (NOW() - t0) / 1000.0f;
    if (quick) quick(out, n, arg);
    if (!cfg->deep) return n;
    // the deep pass: the quick decodes' places first (their start and frequency to the sample, for the
    // subtraction), then the search's other candidates; passes after subtracting what each decoded
    t0 = NOW();
    const int64_t until = cfg->budget_ms > 0 && ft4d_now_us ? t0 + (int64_t)cfg->budget_ms * 1000 : 0;
    const int nq = n;
    bool sub[MAX_RES] = { false }, exact[MAX_RES] = { false };   // subtracted; its place known to the sample
    fft_n4();
    for (int pass = 0; pass < cfg->passes; pass++) {
        if (pass && until && NOW() > t0 + (int64_t)cfg->budget_ms * 600) break;
        st->passes++;
        int nfirst = n, osd_left = cfg->osd_cands;
        EXT_RAM_BSS_ATTR static struct { float hz, dt; int16_t score; int res; } list[200];
        int nl = 0;
        if (pass == 0)
            for (int i = 0; i < nq; i++) list[nl++] = (typeof(list[0])){ out[i].hz, out[i].dt, out[i].score, i };
        int nd = find_cands(wf, 200, cfg->deep_min_score, cands);
        EXT_RAM_BSS_ATTR static uint8_t wm[200];
        for (int i = 0; i < nd; i++) wm[i] = (uint8_t)wf_matches(wf, &cands[i]);
        for (int i = 1; i < nd; i++) {               // by the Costas tones right, then the score (stable)
            ftx_candidate_t c = cands[i];
            uint8_t m = wm[i];
            int k = i;
            while (k > 0 && wm[k - 1] < m) { cands[k] = cands[k - 1]; wm[k] = wm[k - 1]; k--; }
            cands[k] = c; wm[k] = m;
        }
        for (int i = 0; i < nd && nl < 200; i++) {
            float hz = cand_hz(&cands[i]), dt = cand_dt(&cands[i]);
            if (near_one(out, n, hz, dt)) continue;
            bool close = false;                     // a better candidate on the same signal already listed
            for (int k = 0; k < nl && !close; k++) close = fabsf(list[k].hz - hz) < 0.6f * BAUD && fabsf(list[k].dt - dt) < 1.25f * FT4_SYMBOL_PERIOD;   // (inside the search's +-78 ms)
            if (close) continue;
            list[nl++] = (typeof(list[0])){ hz, dt, cands[i].score, -1 };
            if (nl >= (pass == 0 ? nq : 0) + cfg->deep_cands) break;
        }
        for (int i = 0; i < nl && n < max_out; i++) {
            if (until && NOW() > until) { st->cut += nl - i; break; }
            YIELD();
            st->tried++;
            ftx_message_t msg;
            uint8_t how;
            float dist;
            demod_t d;
            bool allow = list[i].res < 0 && osd_left > 0;
            int got = demod_one(cfg, list[i].hz, list[i].dt, allow, &msg, &how, &dist, &d);
            st->sync_tried[d.sync_ok]++;
            if (ft4d_on_cand) ft4d_on_cand(pass, list[i].hz, list[i].dt, list[i].score, d.sync_ok, got);
            if (!got) continue;
            st->sync_dec[d.sync_ok]++;
            if (how == FT4D_OSD || how == FT4D_AP) osd_left--;
            unscramble(&msg);
            int at = -1;
            for (int k = 0; k < n && at < 0; k++) if (same_payload(&out[k].msg, &msg)) at = k;
            if (at >= 0) {                          // known (a quick decode): its place now to the sample
                if (at < nq && !sub[at]) { out[at].hz = d.hz; out[at].dt = d.dt; exact[at] = true; }
                continue;
            }
            exact[n] = true;
            ft4d_result_t *r = &out[n++];
            *r = (ft4d_result_t){ .msg = msg, .hz = d.hz, .dt = d.dt, .how = how, .pass = (uint8_t)pass, .score = list[i].score, .dist = dist };
            ftx_candidate_t pl = place_of(d.hz, d.dt);
            r->snr = (int8_t)snr_of(wf, &pl, &msg);
            if (how == FT4D_BP) st->bp++;
            else if (how == FT4D_OSD) st->osd++;
            else st->ap++;
        }
        if (pass + 1 >= cfg->passes || n < 4) break;   // another pass only on a busy slot (signals over signals)
        bool any = false;
        for (int k = 0; k < n; k++)
            if (!sub[k] && exact[k]) { subtract(&out[k].msg, out[k].hz, out[k].dt); sub[k] = true; any = true; }
        if (!any || (n == nfirst && pass > 0)) break;
        wf_build(wf);
        fft_n4();
    }
    st->ms_deep = (NOW() - t0) / 1000.0f;
    return n;
}

int ft4d_probe(const ft4d_iq_t *iq, const ft4d_cfg_t *cfg, float hz, float dt, ft4d_result_t *res, int *sync_ok, float *hz_out, float *dt_out) {
    if (!init()) return -1;
    resample(iq);
    fft_n4();
    ftx_message_t msg;
    uint8_t how = 0;
    float dist = 0;
    demod_t d;
    int got = demod_one(cfg, hz, dt, true, &msg, &how, &dist, &d);
    *sync_ok = d.sync_ok; *hz_out = d.hz; *dt_out = d.dt;
    if (ft4d_on_cand) {                            // the waterfall's sync scores around the place found
        static ftx_waterfall_t wf;
        if (!wf.mag && !ft4d_wf_alloc(&wf)) return -1;
        wf_build(&wf);
        ftx_candidate_t c0 = place_of(d.hz, d.dt);
        for (int dtb = -2; dtb <= 2; dtb++) {
            ftx_candidate_t c = c0;
            int t = 2 * c.time_offset + c.time_sub + dtb;
            c.time_offset = (int16_t)(t >= 0 ? t / 2 : -((-t + 1) / 2)); c.time_sub = (uint8_t)(t - 2 * c.time_offset);
            ft4d_on_cand(-1, cand_hz(&c), cand_dt(&c), sync_score(&wf, &c), 0, 0);
        }
    }
    if (got) { unscramble(&msg); *res = (ft4d_result_t){ .msg = msg, .hz = d.hz, .dt = d.dt, .how = how, .dist = dist }; }
    return got;
}
