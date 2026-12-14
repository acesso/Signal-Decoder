// A deeper FT8 decoder on ft8_lib's waterfall (ft8_deep.h).
#include "ft8_deep.h"

#include <math.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <ft8/constants.h>
#include <ft8/crc.h>
#include <ft8/encode.h>
#include <ft8/ldpc.h>

#ifdef ESP_PLATFORM
// On the bridge a plain malloc() is internal RAM only (sdkconfig.defaults), ~25 KB of it free; this
// decoder's buffers are large (coh_t alone ~33 KB, the FFT plans ~24 KB) and not time-critical:
// PSRAM first (internal only when PSRAM is out). Without it the deep pass found no memory and ran
// nothing (2026-12-07: 2,659 windows, no candidate tried).
#include "esp_heap_caps.h"
static void *deep_malloc(size_t n) {
    void *p = heap_caps_malloc(n, MALLOC_CAP_SPIRAM);
    return p ? p : malloc(n);
}
#define malloc(n) deep_malloc(n)
#endif

const ft8d_cfg_t FT8D_DEFAULT = {
    .max_cands = 140, .min_score = 10, .ldpc_iters = 25, .passes = 3,
    .osd_depth = 2, .osd_cands = 60, .osd_max_dist = 60.0f, .ap_cq = true, .amp_llr = true,
    .sync8 = false, .sync_min = 1.3f,
    .bp_metrics = 0x0D, .osd_metrics = 0x0F, .ap_metrics = 0x01, .osd_src = 2, .osd_pairs = 40, .sync_q_min = 0.3f, .iq_passes = 2, .budget_ms = 0, .min_score_extra = 8, .hint_corr = 0.6f, .hint_margin = 0.15f,
};

// ── candidates by power ratios ──
static float *s_pow;       // a waterfall byte as a power
typedef struct { float red; int t; } s8_t;
static int cmp_float(const void *a, const void *b) { float x = *(const float *)a, y = *(const float *)b; return x < y ? -1 : x > y; }

int ft8d_find_candidates(const ftx_waterfall_t *wf, int max, float sync_min, ftx_candidate_t *out) {
    if (!s_pow) {
        s_pow = malloc(256 * sizeof(float));
        if (!s_pow) return 0;
        for (int v = 0; v < 256; v++) s_pow[v] = powf(10.0f, (v - 240) * 0.05f);
    }
    const int nf = wf->freq_osr * wf->num_bins;          // fine frequencies (3.125 Hz)
    const int rows = wf->num_blocks * wf->time_osr, per = nf;
    const int fmax = nf - 2 * 7 * wf->freq_osr / 2 - 1;  // tone 7 still inside
    s8_t *best = malloc(sizeof(s8_t) * nf);
    float *srt = malloc(sizeof(float) * nf);
    if (!best || !srt) { free(best); free(srt); return 0; }
    for (int f = 0; f < nf; f++) { best[f].red = 0; best[f].t = 0; }
    // the power at fine frequency f (+ 2 k for tone k) in row r
#define P(r, f) s_pow[wf->mag[(size_t)(r) * per + ((f) % wf->freq_osr) * wf->num_bins + (f) / wf->freq_osr]]
    for (int f = 0; f <= fmax; f++) {
        for (int t = -20; t < 40; t++) {                  // the start row of symbol 0, as ft8_lib's time offsets -10..19
            float abc[3] = { 0, 0, 0 }, all[3] = { 0, 0, 0 };
            for (int m = 0; m < 3; m++)
                for (int k = 0; k < 7; k++) {
                    int r = t + 2 * (36 * m + k);
                    if (r < 0 || r >= rows) continue;
                    abc[m] += P(r, f + 2 * kFT8_Costas_pattern[k]);
                    for (int j = 0; j < 7; j++) all[m] += P(r, f + 2 * j);
                }
            float ta = abc[0] + abc[1] + abc[2], t0a = (all[0] + all[1] + all[2] - ta) / 6;
            float tb = abc[1] + abc[2], t0b = (all[1] + all[2] - tb) / 6;
            float sa = t0a > 0 ? ta / t0a : 0, sb = t0b > 0 ? tb / t0b : 0;
            float sy = sa > sb ? sa : sb;
            if (sy > best[f].red) { best[f].red = sy; best[f].t = t; }
        }
    }
#undef P
    for (int f = 0; f <= fmax; f++) srt[f] = best[f].red;
    qsort(srt, fmax + 1, sizeof(float), cmp_float);
    float base = srt[(int)(0.4f * fmax)];
    if (base <= 0) base = 1;
    int n = 0;
    // local maxima in frequency (+-2 fine bins), strongest first
    for (int f = 0; f <= fmax; f++) srt[f] = best[f].red / base;
    for (;;) {
        int bf = -1;
        float bv = sync_min;
        for (int f = 0; f <= fmax; f++) if (srt[f] >= bv) { bv = srt[f]; bf = f; }
        if (bf < 0 || n >= max) break;
        for (int f = bf - 2; f <= bf + 2; f++) if (f >= 0 && f <= fmax) srt[f] = 0;
        int t = best[bf].t;
        ftx_candidate_t *c = &out[n++];
        c->time_offset = (int16_t)((t >= 0 ? t : t - 1) / 2);
        c->time_sub = (uint8_t)(t - 2 * c->time_offset);
        c->freq_offset = (int16_t)(bf / 2);
        c->freq_sub = (uint8_t)(bf % 2);
        c->score = (int16_t)(bv * 10);
    }
    free(best);
    free(srt);
    return n;
}

void (*ft8d_yield)(void);
int64_t (*ft8d_now_us)(void);
#define NOW() (ft8d_now_us ? ft8d_now_us() : 0)
#define ACC(i, t) (c->ms[i] += (NOW() - (t)) / 1000.0f)
#define YIELD() do { if (ft8d_yield) ft8d_yield(); } while (0)

// ── likelihoods ──
static float *s_amp;       // a waterfall byte (0.5 dB steps, 0 = -120 dB) as an amplitude (allocated: internal RAM is scarce on the bridge)
static bool s_amp_ready;

static const uint8_t *cand_mag(const ftx_waterfall_t *wf, const ftx_candidate_t *c) {
    int off = c->time_offset;
    off = off * wf->time_osr + c->time_sub;
    off = off * wf->freq_osr + c->freq_sub;
    off = off * wf->num_bins + c->freq_offset;
    return wf->mag + off;
}

static inline float max4(float a, float b, float c, float d) {
    float x = a > b ? a : b, y = c > d ? c : d;
    return x > y ? x : y;
}

static void extract_llr(const ftx_waterfall_t *wf, const ftx_candidate_t *c, bool amp, float *llr) {
    const uint8_t *mag = cand_mag(wf, c);
    for (int k = 0; k < FT8_ND; k++) {
        int sym = k + (k < 29 ? 7 : 14);
        int block = c->time_offset + sym;
        float *l = llr + 3 * k;
        if (block < 0 || block >= wf->num_blocks) { l[0] = l[1] = l[2] = 0; continue; }
        const uint8_t *p = mag + sym * wf->block_stride;
        float s[8];
        for (int j = 0; j < 8; j++) {
            uint8_t v = p[kFT8_Gray_map[j]];
            s[j] = amp ? s_amp[v] : v * 0.5f;
        }
        l[0] = max4(s[4], s[5], s[6], s[7]) - max4(s[0], s[1], s[2], s[3]);
        l[1] = max4(s[2], s[3], s[6], s[7]) - max4(s[0], s[1], s[4], s[5]);
        l[2] = max4(s[1], s[3], s[5], s[7]) - max4(s[0], s[2], s[4], s[6]);
    }
    float sum = 0, sum2 = 0;
    for (int i = 0; i < FTX_LDPC_N; i++) { sum += llr[i]; sum2 += llr[i] * llr[i]; }
    float var = (sum2 - sum * sum / FTX_LDPC_N) / FTX_LDPC_N;
    float f = var > 0 ? sqrtf(24.0f / var) : 1.0f;
    for (int i = 0; i < FTX_LDPC_N; i++) llr[i] *= f;
}

// ── the message from 91 decoded bits, if the CRC holds ──
static bool bits_to_msg(const uint8_t *bits91, ftx_message_t *msg) {
    uint8_t a91[FTX_LDPC_K_BYTES] = { 0 };
    for (int i = 0; i < FTX_LDPC_K; i++)
        if (bits91[i]) a91[i / 8] |= 0x80 >> (i % 8);
    uint16_t crc_rx = ftx_extract_crc(a91);
    a91[9] &= 0xF8;
    a91[10] = 0;
    if (ftx_compute_crc(a91, 96 - 14) != crc_rx) return false;
    msg->hash = crc_rx;
    memcpy(msg->payload, a91, 10);
    return true;
}

// ── ordered-statistics decoding ──
typedef struct { uint64_t w[3]; } bits174_t;
static bits174_t *s_gen;               // the systematic generator: row i is message bit i's codeword (FTX_LDPC_K rows)
static bool s_gen_ready;

static inline int bit_at(const bits174_t *b, int c) { return (int)(b->w[c >> 6] >> (c & 63)) & 1; }
static inline void bit_set(bits174_t *b, int c) { b->w[c >> 6] |= 1ull << (c & 63); }
static inline void bits_xor(bits174_t *a, const bits174_t *b) { a->w[0] ^= b->w[0]; a->w[1] ^= b->w[1]; a->w[2] ^= b->w[2]; }

static bool gen_init(void) {
    if (!s_gen) s_gen = malloc(sizeof(bits174_t) * FTX_LDPC_K);
    if (!s_gen) return false;
    for (int i = 0; i < FTX_LDPC_K; i++) {
        memset(&s_gen[i], 0, sizeof(s_gen[i]));
        bit_set(&s_gen[i], i);
        for (int p = 0; p < FTX_LDPC_M; p++)
            if (kFTX_LDPC_generator[p][i / 8] & (0x80 >> (i % 8))) bit_set(&s_gen[i], FTX_LDPC_K + p);
    }
    s_gen_ready = true;
    return true;
}

// (in 32-bit words: a 64-bit count of trailing zeros is a library call on the ESP32-S3)
static float dist_of(const bits174_t *cw, const bits174_t *hard, const float *rel, float bound) {
    float d = 0;
    for (int k = 0; k < 6; k++) {
        uint32_t x = (uint32_t)((cw->w[k >> 1] ^ hard->w[k >> 1]) >> (32 * (k & 1)));
        while (x) {
            d += rel[k * 32 + __builtin_ctz(x)];
            x &= x - 1;
        }
        if (d >= bound) return d;    // farther than the best already: no need for the rest
    }
    return d;
}

// the order by reliability, most reliable first (ties by the bit's index): pairs, so that two callers
// at once (the two workers, the FT4 decoder) do not share a comparator's array
typedef struct { float r; int i; } rel_idx_t;
static int cmp_rel(const void *a, const void *b) {
    const rel_idx_t *x = a, *y = b;
    return x->r < y->r ? 1 : x->r > y->r ? -1 : x->i - y->i;
}

// a codeword's message, if its CRC holds
static bool cw_to_msg(const bits174_t *cw, ftx_message_t *msg) {
    uint8_t bits[FTX_LDPC_K];
    for (int b = 0; b < FTX_LDPC_K; b++) bits[b] = (uint8_t)bit_at(cw, b);
    return bits_to_msg(bits, msg);
}

static int s_osd_pairs = 60;   // order 2 among this many of the least reliable basis bits (cfg->osd_pairs)

// The nearest codeword to the LLRs whose CRC holds (WSJT-X's osd174_91,
// order 0-2), if it is within max_dist (the sum of |LLR| it disagrees with).
// ref: the LLRs the distance is measured on, when not llr (the order is llr's).
// ── OSD in integers, as an FPGA engine would do it (a model, the PC's --osdq): the reliabilities in
// bits-bit steps of 1/scale (saturated), a stable order from the most reliable (ties by the bit's
// index: a counting sort), integer distances (back to LLR units for the callers' thresholds) ──
int ft8d_osdq_bits = 0;                    // 0: osd_decode in floats
float ft8d_osdq_scale = 3.0f;
void *ft8d_osdq_dump;                      // a FILE * (the PC model): each call's vector for tb_osd
#ifdef FT8D_PC
static void osdq_dump(int depth, const int *rel, const bits174_t *hard, const int *rr, const bits174_t *h, int nb, int best, const bits174_t *cw) {
    FILE *f = ft8d_osdq_dump;
    fprintf(f, "%d %d %d", depth, s_osd_pairs, rr != NULL);
    for (int i = 0; i < FTX_LDPC_N; i++) fprintf(f, " %02x", bit_at(hard, i) << 6 | rel[i]);
    if (rr) for (int i = 0; i < FTX_LDPC_N; i++) fprintf(f, " %02x", bit_at(h, i) << 6 | rr[i]);
    fprintf(f, " %d %d", nb == FTX_LDPC_K, nb == FTX_LDPC_K ? best : 0);
    for (int b = 0; b < 22; b++) {
        unsigned x = 0;
        for (int i = 0; i < 8 && 8 * b + i < FTX_LDPC_N; i++) x |= (unsigned)(nb == FTX_LDPC_K && bit_at(cw, 8 * b + i)) << i;
        fprintf(f, " %02x", x);
    }
    fprintf(f, "\n");
}
#endif
static bool osd_decode_q(const float *llr, const float *ref, int depth, float max_dist, ftx_message_t *msg, float *dist_out, bits174_t *m) {
    const int Q = (1 << ft8d_osdq_bits) - 1;   // reliabilities are magnitudes: all the bits for them
    const float sc = ft8d_osdq_scale;
    int rel[FTX_LDPC_N], order[FTX_LDPC_N], no = 0;
    bits174_t hard = { { 0 } };
    for (int i = 0; i < FTX_LDPC_N; i++) {
        long v = lroundf(fabsf(llr[i]) * sc);
        rel[i] = v > Q ? Q : (int)v;
        if (llr[i] > 0) bit_set(&hard, i);
    }
    for (int r = Q; r >= 0; r--)
        for (int i = 0; i < FTX_LDPC_N; i++) if (rel[i] == r) order[no++] = i;
    memcpy(m, s_gen, sizeof(bits174_t) * FTX_LDPC_K);
    int basis[FTX_LDPC_K], nb = 0;
    for (int oi = 0; oi < FTX_LDPC_N && nb < FTX_LDPC_K; oi++) {
        int c = order[oi], piv = -1;
        for (int r = nb; r < FTX_LDPC_K; r++) if (bit_at(&m[r], c)) { piv = r; break; }
        if (piv < 0) continue;
        if (piv != nb) { bits174_t t = m[piv]; m[piv] = m[nb]; m[nb] = t; }
        for (int r = 0; r < FTX_LDPC_K; r++)
            if (r != nb && bit_at(&m[r], c)) bits_xor(&m[r], &m[nb]);
        basis[nb++] = c;
    }
    if (nb < FTX_LDPC_K) {
#ifdef FT8D_PC
        if (ft8d_osdq_dump) osdq_dump(depth, rel, &hard, NULL, NULL, nb, 0, NULL);
#endif
        return false;
    }
    bits174_t cw0 = { { 0 } };
    for (int k = 0; k < FTX_LDPC_K; k++) if (bit_at(&hard, basis[k])) bits_xor(&cw0, &m[k]);
    int best = 1 << 30;
    bits174_t best_cw = cw0;
#define DQ(cw, h, rl) ({ int d_ = 0; for (int i_ = 0; i_ < FTX_LDPC_N; i_++) if (bit_at(&(cw), i_) != bit_at(&(h), i_)) d_ += (rl)[i_]; d_; })
#define OSDQ_TRY(cw) do { int d_ = DQ(cw, hard, rel); if (d_ < best) { best = d_; best_cw = (cw); } } while (0)
    OSDQ_TRY(cw0);
    if (depth >= 1)
        for (int k = 0; k < FTX_LDPC_K; k++) { bits174_t cw = cw0; bits_xor(&cw, &m[k]); OSDQ_TRY(cw); }
    if (depth >= 2) {
        const int from = FTX_LDPC_K - s_osd_pairs;
        for (int a = from; a < FTX_LDPC_K; a++) {
            if ((a & 7) == 0) YIELD();
            bits174_t ca = cw0;
            bits_xor(&ca, &m[a]);
            for (int b = a + 1; b < FTX_LDPC_K; b++) { bits174_t cw = ca; bits_xor(&cw, &m[b]); OSDQ_TRY(cw); }
        }
    }
#undef OSDQ_TRY
    int rr[FTX_LDPC_N];
    bits174_t h = { { 0 } };
    bool has_ref = ref && ref != llr;
    if (has_ref) {
        for (int i = 0; i < FTX_LDPC_N; i++) {
            long v = lroundf(fabsf(ref[i]) * sc);
            rr[i] = v > Q ? Q : (int)v;
            if (ref[i] > 0) bit_set(&h, i);
        }
        best = DQ(best_cw, h, rr);
    }
#undef DQ
#ifdef FT8D_PC
    if (ft8d_osdq_dump) osdq_dump(depth, rel, &hard, has_ref ? rr : NULL, &h, nb, best, &best_cw);
#endif
    float bf = best / sc;
    if (bf > max_dist || !cw_to_msg(&best_cw, msg)) return false;
    *dist_out = bf;
    return true;
}

int (*ft8d_osd_hw)(const uint8_t *v, const uint8_t *ref, int depth, int pairs, int *best, uint8_t *cw);
static bool osd_decode(const float *llr, const float *ref, int depth, float max_dist, ftx_message_t *msg, float *dist_out, bits174_t *m) {
    if (!s_gen_ready && !gen_init()) return false;
    if (ft8d_osd_hw) {                         // the FPGA's engine: osd_decode_q's 6 bits at 3 steps a unit
        uint8_t v[FTX_LDPC_N], rv[FTX_LDPC_N], cw[22];
        bool has_ref = ref && ref != llr;
        for (int i = 0; i < FTX_LDPC_N; i++) {
            long q = lroundf(fabsf(llr[i]) * 3.0f);
            v[i] = (uint8_t)((llr[i] > 0) << 6 | (q > 63 ? 63 : q));
            if (has_ref) { q = lroundf(fabsf(ref[i]) * 3.0f); rv[i] = (uint8_t)((ref[i] > 0) << 6 | (q > 63 ? 63 : q)); }
        }
        int best = 0, r = ft8d_osd_hw(v, has_ref ? rv : NULL, depth, s_osd_pairs, &best, cw);
        if (r >= 0) {
            if (r == 0) return false;          // fewer than 91 independent columns
            bits174_t bc = { { 0 } };
            for (int i = 0; i < FTX_LDPC_N; i++) if ((cw[i >> 3] >> (i & 7)) & 1) bit_set(&bc, i);
            float bf = best / 3.0f;
            if (bf > max_dist || !cw_to_msg(&bc, msg)) return false;
            *dist_out = bf;
            return true;
        }
    }
    if (ft8d_osdq_bits) return osd_decode_q(llr, ref, depth, max_dist, msg, dist_out, m);
    float rel[192] = { 0 };
    bits174_t hard = { { 0 } };
    int order[FTX_LDPC_N];
    for (int i = 0; i < FTX_LDPC_N; i++) {
        rel[i] = fabsf(llr[i]);
        if (llr[i] > 0) bit_set(&hard, i);
        order[i] = i;
    }
    rel_idx_t ri[FTX_LDPC_N];
    for (int i = 0; i < FTX_LDPC_N; i++) ri[i] = (rel_idx_t){ rel[i], i };
    qsort(ri, FTX_LDPC_N, sizeof(ri[0]), cmp_rel);
    for (int i = 0; i < FTX_LDPC_N; i++) order[i] = ri[i].i;
    // Gaussian elimination, pivoting on the most reliable columns first
    memcpy(m, s_gen, sizeof(bits174_t) * FTX_LDPC_K);
    int basis[FTX_LDPC_K], nb = 0;
    for (int oi = 0; oi < FTX_LDPC_N && nb < FTX_LDPC_K; oi++) {
        int c = order[oi], piv = -1;
        for (int r = nb; r < FTX_LDPC_K; r++) if (bit_at(&m[r], c)) { piv = r; break; }
        if (piv < 0) continue;
        if (piv != nb) { bits174_t t = m[piv]; m[piv] = m[nb]; m[nb] = t; }
        for (int r = 0; r < FTX_LDPC_K; r++)
            if (r != nb && bit_at(&m[r], c)) bits_xor(&m[r], &m[nb]);
        basis[nb++] = c;
    }
    if (nb < FTX_LDPC_K) return false;
    bits174_t cw0 = { { 0 } };
    for (int k = 0; k < FTX_LDPC_K; k++) if (bit_at(&hard, basis[k])) bits_xor(&cw0, &m[k]);
    // the nearest codeword of all; its CRC is checked once (as WSJT-X)
    float best = 1e30f;
    bits174_t best_cw = cw0;
#define OSD_TRY(cw)                                                    \
    do {                                                               \
        float d_ = dist_of(&(cw), &hard, rel, best);                   \
        if (d_ < best) { best = d_; best_cw = (cw); }                  \
    } while (0)
    OSD_TRY(cw0);
    if (depth >= 1)
        for (int k = 0; k < FTX_LDPC_K; k++) {
            bits174_t cw = cw0;
            bits_xor(&cw, &m[k]);
            OSD_TRY(cw);
        }
    if (depth >= 2) {
        const int from = FTX_LDPC_K - s_osd_pairs;
        for (int a = from; a < FTX_LDPC_K; a++) {
            if ((a & 7) == 0) YIELD();
            bits174_t ca = cw0;
            bits_xor(&ca, &m[a]);
            for (int b = a + 1; b < FTX_LDPC_K; b++) {
                bits174_t cw = ca;
                bits_xor(&cw, &m[b]);
                OSD_TRY(cw);
            }
        }
    }
#undef OSD_TRY
    if (ref && ref != llr) {
        bits174_t h = { { 0 } };
        for (int i = 0; i < FTX_LDPC_N; i++) { rel[i] = fabsf(ref[i]); if (ref[i] > 0) bit_set(&h, i); }
        best = dist_of(&best_cw, &h, rel, 1e30f);
    }
    if (best > max_dist || !cw_to_msg(&best_cw, msg)) return false;
    *dist_out = best;
    return true;
}

// ── a-priori: "CQ <call> <grid>", c28 = 2, r1 = 0, i3 = 1 ──
static void apply_ap_cq(float *llr) {
    float big = 0;
    for (int i = 0; i < FTX_LDPC_N; i++) if (fabsf(llr[i]) > big) big = fabsf(llr[i]);
    big *= 1.1f;
    for (int i = 0; i < 29; i++) llr[i] = (i == 26) ? big : -big;
    llr[74] = -big; llr[75] = -big; llr[76] = big;
}

// ── expected messages (WSJT-X's a7) ──
static bool is_grid4(const char *t) {
    return strlen(t) == 4 && t[0] >= 'A' && t[0] <= 'R' && t[1] >= 'A' && t[1] <= 'R' && t[2] >= '0' && t[2] <= '9' && t[3] >= '0' && t[3] <= '9'
           && strcmp(t, "RR73");
}

static int hint_add(const char *text, float hz, float dt, ft8d_hint_t *out, int n, int max) {
    if (n >= max) return n;
    ftx_message_t m;
    if (ftx_message_encode(&m, NULL, text) != FTX_MESSAGE_RC_OK) return n;
    for (int i = 0; i < n; i++)
        if (!memcmp(out[i].msg.payload, m.payload, sizeof(m.payload)) && fabsf(out[i].hz - hz) < 1) return n;
    out[n] = (ft8d_hint_t){ .msg = m, .hz = hz, .dt = dt };
    return n + 1;
}

int ft8d_hints_from(const char *text, float hz, float dt, ft8d_hint_t *out, int max) {
    if (strchr(text, '<')) return 0;              // a hashed call: not to be encoded again
    char w[4][16];
    int nw = 0;
    for (const char *p = text; *p && nw < 4;) {
        while (*p == ' ') p++;
        if (!*p) break;
        int l = 0;
        while (p[l] && p[l] != ' ') l++;
        if (l >= 16) return 0;
        memcpy(w[nw], p, l); w[nw][l] = 0;
        nw++; p += l;
    }
    char t[64];
    int n = 0;
    if (nw >= 2 && !strcmp(w[0], "CQ")) return hint_add(text, hz, dt, out, n, max);   // calls again
    if (nw < 2 || nw > 3) return 0;
    const char *a = w[0], *b = w[1];
    n = hint_add(text, hz, dt, out, n, max);       // the same again (no answer)
    static const char *const tails[] = { "RRR", "RR73", "73" };
    for (int i = 0; i < 3; i++) { snprintf(t, sizeof(t), "%s %s %s", a, b, tails[i]); n = hint_add(t, hz, dt, out, n, max); }
    for (int r = -30; r <= 30; r++)
        for (int rr = 0; rr < 2; rr++) {
            snprintf(t, sizeof(t), "%s %s %s%c%02d", a, b, rr ? "R" : "", r < 0 ? '-' : '+', r < 0 ? -r : r);
            n = hint_add(t, hz, dt, out, n, max);
        }
    if (nw == 3 && is_grid4(w[2])) { snprintf(t, sizeof(t), "CQ %s %s", b, w[2]); n = hint_add(t, hz, dt, out, n, max); }
    return n;
}

static bits174_t *s_hint_cw;   // the hints' codewords (ft8d_decode_iq's cfg->hints)
static bool hints_prepare(const ft8d_cfg_t *cfg) {
    free(s_hint_cw);
    s_hint_cw = NULL;
    if (!cfg->hints || cfg->n_hints <= 0) return false;
    if (!s_gen_ready && !gen_init()) return false;
    s_hint_cw = malloc(sizeof(bits174_t) * cfg->n_hints);
    if (!s_hint_cw) return false;
    for (int h = 0; h < cfg->n_hints; h++) {
        uint8_t a91[FTX_LDPC_K_BYTES];
        ftx_add_crc(cfg->hints[h].msg.payload, a91);
        bits174_t cw = { { 0 } };
        for (int i = 0; i < FTX_LDPC_K; i++)
            if (a91[i / 8] & (0x80 >> (i % 8))) bits_xor(&cw, &s_gen[i]);
        s_hint_cw[h] = cw;
    }
    return true;
}

static bool hint_near(const ft8d_cfg_t *cfg, float hz, float dt) {
    for (int h = 0; h < cfg->n_hints; h++)
        if (fabsf(cfg->hints[h].hz - hz) <= 10.0f && fabsf(cfg->hints[h].dt - dt) <= 0.3f) return true;
    return false;
}

// The hint near (hz, dt) whose codeword the LLRs agree with best: their
// correlation, sum(llr * +-1) / sum(|llr|) (1: every bit), in *corr.
// The runner-up's (another message) in *corr2.
static int hint_best(const ft8d_cfg_t *cfg, const float *llr, float hz, float dt, float *corr, float *corr2) {
    float tot = 0;
    for (int i = 0; i < FTX_LDPC_N; i++) tot += fabsf(llr[i]);
    int best = -1;
    float bc = -2, bc2 = -2;
    for (int h = 0; h < cfg->n_hints; h++) {
        if (fabsf(cfg->hints[h].hz - hz) > 10.0f || fabsf(cfg->hints[h].dt - dt) > 0.3f) continue;
        float c = 0;
        for (int i = 0; i < FTX_LDPC_N; i++) c += bit_at(&s_hint_cw[h], i) ? llr[i] : -llr[i];
        if (best >= 0 && !memcmp(cfg->hints[h].msg.payload, cfg->hints[best].msg.payload, 10)) { if (c > bc) bc = c; continue; }
        if (c > bc) { bc2 = bc; bc = c; best = h; }
        else if (c > bc2) bc2 = c;
    }
    *corr = tot > 0 ? bc / tot : 0;
    *corr2 = tot > 0 ? bc2 / tot : 0;
    return best;
}

// ── masking a decoded signal out of the waterfall ──
static void row_noise(const ftx_waterfall_t *wf, uint8_t *noise) {
    const int rows = wf->num_blocks * wf->time_osr, per = wf->freq_osr * wf->num_bins;
    for (int r = 0; r < rows; r++) {
        const uint8_t *p = wf->mag + (size_t)r * per;
        uint16_t hist[256] = { 0 };
        for (int i = 0; i < per; i++) hist[p[i]]++;
        int acc = 0, v = 0;
        for (; v < 255; v++) if ((acc += hist[v]) >= per / 2) break;
        noise[r] = (uint8_t)v;
    }
}

static void mask_signal(ftx_waterfall_t *wf, const ft8d_result_t *res, const uint8_t *noise) {
    uint8_t tones[FT8_NN];
    ft8_encode(res->msg.payload, tones);
    const int rows = wf->num_blocks * wf->time_osr, per = wf->freq_osr * wf->num_bins;
    const ftx_candidate_t *c = &res->cand;
    for (int s = 0; s < FT8_NN; s++) {
        int r0 = (c->time_offset + s) * wf->time_osr + c->time_sub;
        int f0 = (c->freq_offset + tones[s]) * wf->freq_osr + c->freq_sub;
        for (int dr = -1; dr <= 1; dr++) {
            int r = r0 + dr;
            if (r < 0 || r >= rows) continue;
            uint8_t *p = wf->mag + (size_t)r * per;
            for (int df = -1; df <= 1; df++) {
                int f = f0 + df;
                if (f < 0 || f >= wf->freq_osr * wf->num_bins) continue;
                uint8_t *v = p + (f % wf->freq_osr) * wf->num_bins + f / wf->freq_osr;
                if (*v > noise[r]) *v = noise[r];
            }
        }
    }
}

static bool same_payload(const ftx_message_t *a, const ftx_message_t *b) { return !memcmp(a->payload, b->payload, 10); }

int ft8d_decode(ftx_waterfall_t *wf, const ft8d_cfg_t *cfg, ft8d_result_t *out, int max_out, ft8d_stats_t *stats) {
    if (!s_amp_ready) {
        s_amp = malloc(256 * sizeof(float));
        if (!s_amp) return 0;
        for (int v = 0; v < 256; v++) s_amp[v] = powf(10.0f, (v * 0.5f - 120.0f) / 20.0f) * 1e5f;
        s_amp_ready = true;
    }
    ft8d_stats_t st = { 0 };
    ftx_candidate_t *cands = malloc(sizeof(ftx_candidate_t) * cfg->max_cands);
    uint8_t *noise = malloc(wf->num_blocks * wf->time_osr);
    if (!cands || !noise) { free(cands); free(noise); return 0; }
    row_noise(wf, noise);
    int found = 0;
    float llr[FTX_LDPC_N], work[FTX_LDPC_N];
    for (int pass = 0; pass < cfg->passes && found < max_out; pass++) {
        st.passes_run++;
        int first_new = found;
        int nc = ftx_find_candidates(wf, cfg->max_cands, cands, cfg->min_score);
        st.cands += nc;
        int osd_left = cfg->osd_cands;
        for (int i = 0; i < nc && found < max_out; i++) {
            const ftx_candidate_t *c = &cands[i];
            // a candidate on top of a signal this pass already has: the same one
            bool near = false;
            for (int k = first_new; k < found && !near; k++) {
                int df = (c->freq_offset * 2 + c->freq_sub) - (out[k].cand.freq_offset * 2 + out[k].cand.freq_sub);
                int dt = (c->time_offset * 2 + c->time_sub) - (out[k].cand.time_offset * 2 + out[k].cand.time_sub);
                near = abs(df) <= 2 && abs(dt) <= 2;
            }
            if (near) continue;
            extract_llr(wf, c, cfg->amp_llr, llr);
            ftx_message_t msg;
            uint8_t plain[FTX_LDPC_N];
            int errors = 0;
            ft8d_how_t how = FT8D_BP;
            float dist = 0;
            memcpy(work, llr, sizeof(work));
            bp_decode(work, cfg->ldpc_iters, plain, &errors);
            bool ok = errors == 0 && bits_to_msg(plain, &msg);
            if (!ok && cfg->ap_cq) {
                memcpy(work, llr, sizeof(work));
                apply_ap_cq(work);
                bp_decode(work, cfg->ldpc_iters, plain, &errors);
                ok = errors == 0 && bits_to_msg(plain, &msg);
                if (ok) how = FT8D_AP;
            }
            if (!ok && cfg->osd_depth > 0 && osd_left > 0) {
                osd_left--;
                static bits174_t *wm;
                if (!wm) wm = malloc(sizeof(bits174_t) * FTX_LDPC_K);
                ok = wm && osd_decode(llr, NULL, cfg->osd_depth, cfg->osd_max_dist, &msg, &dist, wm);
                if (ok) how = FT8D_OSD;
            }
            if (!ok) continue;
            bool dup = false;
            for (int k = 0; k < found && !dup; k++) dup = same_payload(&out[k].msg, &msg);
            if (dup) continue;
            out[found] = (ft8d_result_t){ .msg = msg, .cand = *c, .pass = (uint8_t)pass, .how = (uint8_t)how, .dist = dist };
            found++;
            if (how == FT8D_BP) st.bp++;
            else if (how == FT8D_OSD) st.osd++;
            else st.ap++;
        }
        if (found == first_new) break;
        for (int k = first_new; k < found; k++) mask_signal(wf, &out[k], noise);
    }
    free(cands);
    free(noise);
    if (stats) *stats = st;
    return found;
}

// ═════ the samples' decoder ═════
#include <fft/kiss_fft.h>
// an FFT plan in this file's malloc (PSRAM on the bridge): kiss_fft's own allocates with a plain
// malloc in its file (internal RAM: a 3,000-point plan is ~24 KB)
static kiss_fft_cfg kfft_alloc(int n, int inverse) {
    size_t len = 0;
    kiss_fft_alloc(n, inverse, NULL, &len);
    void *mem = malloc(len);
    return mem ? kiss_fft_alloc(n, inverse, mem, &len) : NULL;
}

#define DS_N    3000     // 200 Hz over the 15 s window
#define DS_FS   200.0f
#define SPS     32       // samples a symbol at 200 Hz
#define NDF     11       // fine frequency steps: -2.5 .. +2.5 Hz
#define DT_SPAN 10       // fine time: +-50 ms around the waterfall's start (as good as +-125 on 40 windows)

typedef struct {
    int n;                       // the window's samples
    kiss_fft_cpx *X;             // their spectrum
    kiss_fft_cfg inv;            // DS_N points, inverse
    kiss_fft_cpx *Y, *y;         // DS_N
    float twr[NDF][8][SPS], twi[NDF][8][SPS];
    float bin_hz;                // X's bin
    float csr[FT8_NN][8], csi[FT8_NN][8], bm[4][FTX_LDPC_N];
    bits174_t osd_m[FTX_LDPC_K]; // OSD's working copy
    float ms[5];                 // fft, ds, sync, bp, osd
    int osd_runs;
    bool shared;                 // a second worker's: X and inv belong to the first
    const ft8d_iq_t *iq;         // the samples (ft8d_ds_mode)
    bool hw;                     // the demodulator elsewhere (ft8d_dm_hw): no X
    ft8d_dm_out_t *dmo;          // its results
} coh_t;

// The window's spectrum X, from two half-length FFTs (the even and the odd samples) combined in place:
// at 48,000 samples X is 384 KB, the half plan and the samples' copy 192 KB each. In one FFT the plan
// and the copy were 384 KB each: 1.15 MB of the bridge's PSRAM at once, more than its largest free
// block once the receiver's own buffers were in.
static bool spectrum(const ft8d_iq_t *iq, kiss_fft_cpx *X) {
    const int n = iq->n, h = n % 2 ? n : n / 2, step = h == n ? 1 : 2;
    kiss_fft_cfg fwd = kfft_alloc(h, 0);
    kiss_fft_cpx *in = malloc(sizeof(kiss_fft_cpx) * h);
    if (!fwd || !in) { free(fwd); free(in); return false; }
    for (int p = 0; p < step; p++) {
        for (int i = 0; i < h; i++) { in[i].r = iq->re[step * i + p]; in[i].i = iq->im[step * i + p]; }
        kiss_fft(fwd, in, X + p * h);
    }
    free(in);
    free(fwd);
    if (h < n)
        for (int k = 0; k < h; k++) {          // X[k] = E[k] + w^k O[k], X[k + n/2] = E[k] - w^k O[k]
            const float a = -2 * (float)M_PI * k / n, wr = cosf(a), wi = sinf(a);
            const kiss_fft_cpx e = X[k], o = X[k + h];
            const float tr = o.r * wr - o.i * wi, ti = o.r * wi + o.i * wr;
            X[k].r = e.r + tr; X[k].i = e.i + ti;
            X[k + h].r = e.r - tr; X[k + h].i = e.i - ti;
        }
    return true;
}

static bool ds_prepare(float per_bin);
static bool fx_tables(float fs);
static bool ds_filters(float fs);
static bool coh_init(coh_t *c, const ft8d_iq_t *iq, bool hw) {
    c->X = NULL; c->inv = NULL; c->Y = NULL; c->y = NULL; c->shared = false; c->hw = hw; c->dmo = NULL;
    if (hw) {                                    // (no spectrum and no tables: the candidates go elsewhere)
        memset(c->ms, 0, sizeof(c->ms)); c->osd_runs = 0;
        c->n = iq->n; c->iq = iq; c->bin_hz = iq->fs_hz / iq->n;
        return (c->dmo = malloc(sizeof(ft8d_dm_out_t))) != NULL;
    }
    // the time-domain paths' tables, before a second worker shares them
    if (ft8d_ds_mode == 3 ? !fx_tables(iq->fs_hz) : ft8d_ds_mode ? !ds_filters(iq->fs_hz) : false) return false;
    memset(c->ms, 0, sizeof(c->ms)); c->osd_runs = 0;
    c->n = iq->n;
    c->iq = iq;
    c->bin_hz = iq->fs_hz / iq->n;
    c->inv = kfft_alloc(DS_N, 1);
    c->Y = malloc(sizeof(kiss_fft_cpx) * DS_N);
    c->y = malloc(sizeof(kiss_fft_cpx) * DS_N);
    if (!c->inv || !c->Y || !c->y || !ds_prepare(c->bin_hz)) return false;
    if (!ft8d_ds_mode) {                     // (the time-domain paths read the samples, not X)
        c->X = malloc(sizeof(kiss_fft_cpx) * iq->n);
        int64_t t0 = NOW();
        if (!c->X || !spectrum(iq, c->X)) return false;
        ACC(0, t0);
    }
    for (int d = 0; d < NDF; d++)
        for (int k = 0; k < 8; k++)
            for (int t = 0; t < SPS; t++) {
                float ph = -2 * (float)M_PI * (k * 6.25f + (d - NDF / 2) * 0.5f) * t / DS_FS;
                c->twr[d][k][t] = cosf(ph);
                c->twi[d][k][t] = sinf(ph);
            }
    return true;
}

static void coh_free(coh_t *c) {
    if (!c) return;
    if (!c->shared) { free(c->X); free(c->inv); }
    free(c->Y); free(c->y); free(c->dmo);
}
// a second worker's: its own scratch, the first one's spectrum
static coh_t *coh_twin(const coh_t *a) {
    coh_t *c = malloc(sizeof(coh_t));
    if (!c) return NULL;
    *c = *a;
    c->shared = true;
    memset(c->ms, 0, sizeof(c->ms)); c->osd_runs = 0;
    c->Y = c->y = NULL; c->dmo = NULL;
    if (c->hw) c->dmo = malloc(sizeof(ft8d_dm_out_t));
    else { c->Y = malloc(sizeof(kiss_fft_cpx) * DS_N); c->y = malloc(sizeof(kiss_fft_cpx) * DS_N); }
    if (c->hw ? !c->dmo : !c->Y || !c->y) { coh_free(c); free(c); return NULL; }
    return c;
}
static coh_t *coh_new(const ft8d_iq_t *iq, bool hw) {
    coh_t *c = malloc(sizeof(coh_t));
    if (c && !coh_init(c, iq, hw)) { coh_free(c); free(c); c = NULL; }
    return c;
}
static void coh_delete(coh_t *c) { coh_free(c); free(c); }

// the band of a signal whose tone 0 is fb Hz (baseband), at 200 Hz: tone 0 at 0 Hz
static float *s_ds_w;      // the band's taper by output bin (the same for every candidate)
static float s_ds_w_bin;
static bool ds_prepare(float per_bin) {   // (one thread: coh_new)
    if (!s_ds_w || s_ds_w_bin != per_bin) {
        if (!s_ds_w) s_ds_w = malloc(sizeof(float) * DS_N);
        if (!s_ds_w) return false;
        for (int m = 0; m < DS_N; m++) {
            int mm = m < DS_N / 2 ? m : m - DS_N;
            float f = mm * per_bin, w;
            const float lo = -1.5f * 6.25f, hi = 8.5f * 6.25f, taper = 6.25f;
            if (f >= lo && f <= hi) w = 1;
            else if (f < lo && f > lo - taper) w = 0.5f + 0.5f * cosf((float)M_PI * (lo - f) / taper);
            else if (f > hi && f < hi + taper) w = 0.5f + 0.5f * cosf((float)M_PI * (f - hi) / taper);
            else w = 0;
            s_ds_w[m] = w;
        }
        s_ds_w_bin = per_bin;
    }
    return true;
}
// ── the downsampling in the time domain (ft8d_ds_mode): the FPGA's way, streaming the window ──
int ft8d_ds_mode = 0, ft8d_ds_taps1 = 64, ft8d_ds_taps2 = 65;   // (the FPGA's: 64 and 65 decode as 96 and 129 on 24 windows)
float ft8d_ds_cut1 = 100.0f;                      // stage 1's cutoff (Hz): the middle of 37.5 .. 162.5
int ft8d_ds_gain = 4;
void *ft8d_dm_dump;                               // a FILE * (the PC model): the demodulator bench's vectors
int ft8d_dm_dump_n;                               // calls left to dump
#ifdef FT8D_PC                                    // (models, on the PC only: their buffers are large)
#define DS_R 16                                   // 3200 Hz to 200
static float *s_h1, *s_h2;
static int s_h1_n, s_h2_n;
static double bessel_i0(double x) {
    double s = 1, t = 1;
    for (int k = 1; k < 60; k++) { t *= (x / (2 * k)) * (x / (2 * k)); s += t; if (t < s * 1e-17) break; }
    return s;
}
static bool ds_filters(float fs) {
    if (s_h1 && s_h1_n == ft8d_ds_taps1 && s_h2_n == ft8d_ds_taps2) return true;
    free(s_h1); free(s_h2);
    s_h1 = malloc(sizeof(float) * ft8d_ds_taps1);
    s_h2 = malloc(sizeof(float) * ft8d_ds_taps2);
    if (!s_h1 || !s_h2) return false;
    // stage 1: a Kaiser-windowed sinc (beta 6), unit gain at 0 Hz
    double sum = 0;
    for (int i = 0; i < ft8d_ds_taps1; i++) {
        double t = i - (ft8d_ds_taps1 - 1) / 2.0, x = 2 * ft8d_ds_cut1 / fs;
        double h = t == 0 ? x : sin(M_PI * x * t) / (M_PI * t);
        double r = 2 * t / (ft8d_ds_taps1 - 1);
        h *= bessel_i0(6 * sqrt(1 - r * r)) / bessel_i0(6);
        s_h1[i] = (float)h; sum += h;
    }
    for (int i = 0; i < ft8d_ds_taps1; i++) s_h1[i] /= (float)sum;
    // stage 2 at 200 Hz: the FFT's taper (flat to 31.25 Hz, raised cosine to 0 at 37.5), a raised-cosine kernel
    const double fm = 34.375, dl = 3.125;
    sum = 0;
    for (int i = 0; i < ft8d_ds_taps2; i++) {
        double t = (i - (ft8d_ds_taps2 - 1) / 2.0) / DS_FS, a = 2 * fm * t, b = 4 * dl * t;
        double h = (a == 0 ? 1 : sin(M_PI * a) / (M_PI * a)) * (fabs(fabs(b) - 1) < 1e-9 ? M_PI / 4 : cos(M_PI * b / 2) / (1 - b * b));
        double r = 2.0 * (i - (ft8d_ds_taps2 - 1) / 2.0) / (ft8d_ds_taps2 - 1);
        h *= bessel_i0(4 * sqrt(1 - r * r)) / bessel_i0(4);
        s_h2[i] = (float)h; sum += h;
    }
    for (int i = 0; i < ft8d_ds_taps2; i++) s_h2[i] /= (float)sum;
    s_h1_n = ft8d_ds_taps1; s_h2_n = ft8d_ds_taps2;
    return true;
}
static void coh_downsample_td(coh_t *c, float fb) {
    const ft8d_iq_t *iq = c->iq;
    if (!ds_filters(iq->fs_hz)) return;
    const double fc = fb + 3.5 * 6.25;            // the band's middle (tone 3.5)
    const int n1 = ft8d_ds_taps1, n2 = ft8d_ds_taps2;
    // stage 1: output m from the inputs ending at DS_R m + (n1 - 1) / 2 (zero phase)
    static __thread float zr[DS_N + 256], zi[DS_N + 256];
    for (int m = 0; m < DS_N; m++) {
        double ar = 0, ai = 0;
        int end = DS_R * m + n1 / 2;
        for (int k = 0; k < n1; k++) {
            int n = end - k;
            if (n < 0 || n >= iq->n) continue;
            double ph = -2 * M_PI * fc * n / iq->fs_hz, cr = cos(ph), ci = sin(ph);
            double xr = iq->re[n] * cr - iq->im[n] * ci, xi = iq->re[n] * ci + iq->im[n] * cr;
            ar += s_h1[k] * xr; ai += s_h1[k] * xi;
        }
        zr[m] = (float)ar; zi[m] = (float)ai;
    }
    for (int m = 0; m < DS_N; m++) {
        double ar, ai;
        if (ft8d_ds_mode >= 2) {
            ar = ai = 0;
            for (int k = 0; k < n2; k++) {
                int j = m + n2 / 2 - k;
                if (j < 0 || j >= DS_N) continue;
                ar += s_h2[k] * zr[j]; ai += s_h2[k] * zi[j];
            }
        } else { ar = zr[m]; ai = zi[m]; }
        // back to tone 0 at 0 Hz (the hardware turns its twiddles instead)
        double ph = 2 * M_PI * 3.5 * 6.25 * m / DS_FS;
        c->y[m].r = (float)(ar * cos(ph) - ai * sin(ph));
        c->y[m].i = (float)(ar * sin(ph) + ai * cos(ph));
    }
}

// ── the same in integers, as the FPGA's demodulator does it (ft8d_ds_mode 3): the samples' 18 bits;
// the mixer and the twiddles from a 1,024-step sine table (18 bits) on 32-bit phases; 18-bit taps
// with a unit gain at 0 Hz; FT8D_FX_GAIN more bits after the first stage; y stays mixed to the band's
// middle and the symbols' DFTs turn from there (their outputs a constant phase and (-1)^s from the
// float path's: the magnitudes the same) ──
static int32_t s_fsin[1024];
static int32_t *s_h1q, *s_h2q;
static int s_hq_n1, s_hq_n2;
static int32_t sat18(int64_t v) { return v > 131071 ? 131071 : v < -131072 ? -131072 : (int32_t)v; }
static bool fx_tables(float fs) {
    if (!ds_filters(fs)) return false;
    if (!s_fsin[256]) for (int i = 0; i < 1024; i++) s_fsin[i] = (int32_t)lround(sin(2 * M_PI * i / 1024) * 131071);
    if (s_h1q && s_hq_n1 == ft8d_ds_taps1 && s_hq_n2 == ft8d_ds_taps2) return true;
    free(s_h1q); free(s_h2q);
    s_h1q = malloc(sizeof(int32_t) * ft8d_ds_taps1); s_h2q = malloc(sizeof(int32_t) * ft8d_ds_taps2);
    if (!s_h1q || !s_h2q) return false;
    // (symmetric for good: the hardware adds each pair before the multiply)
    for (int i = 0; i < ft8d_ds_taps1; i++) s_h1q[i] = (int32_t)lroundf(s_h1[i < ft8d_ds_taps1 - 1 - i ? i : ft8d_ds_taps1 - 1 - i] * 131072.0f);
    for (int i = 0; i < ft8d_ds_taps2; i++) s_h2q[i] = (int32_t)lroundf(s_h2[i < ft8d_ds_taps2 - 1 - i ? i : ft8d_ds_taps2 - 1 - i] * 131072.0f);
    s_hq_n1 = ft8d_ds_taps1; s_hq_n2 = ft8d_ds_taps2;
    return true;
}
static inline void fx_sincos(uint32_t ph, int32_t *sn, int32_t *cs) {
    unsigned i = ((ph >> 21) + 1) >> 1 & 1023;          // the nearest of 1,024 steps
    *sn = s_fsin[i]; *cs = s_fsin[(i + 256) & 1023];
}
static uint32_t s_fx_step;                        // the last call's (one worker: the bench's vectors)
static __thread int64_t s_fx_best, s_fx_tot;
static void coh_downsample_fx_step(coh_t *c, uint32_t step);
static void coh_downsample_fx(coh_t *c, float fb) {
    const double fc = fb + 3.5 * 6.25;
    coh_downsample_fx_step(c, (uint32_t)(int64_t)llround(fc / c->iq->fs_hz * 4294967296.0));
}
static void coh_downsample_fx_step(coh_t *c, uint32_t step) {
    const ft8d_iq_t *iq = c->iq;
    if (!fx_tables(iq->fs_hz)) return;
    s_fx_step = step;
    const int n1 = ft8d_ds_taps1, n2 = ft8d_ds_taps2;
    static __thread int32_t xr[48000], xi[48000], zr[DS_N], zi[DS_N];
    for (int n = 0; n < iq->n && n < 48000; n++) {       // mixed down: x e^{-j phase}
        int32_t sn, cs, a = (int32_t)iq->re[n], b = (int32_t)iq->im[n];
        fx_sincos((uint32_t)n * step, &sn, &cs);
        xr[n] = sat18(((int64_t)a * cs + (int64_t)b * sn + (1 << 16)) >> 17);
        xi[n] = sat18(((int64_t)b * cs - (int64_t)a * sn + (1 << 16)) >> 17);
    }
    const int sh1 = 17 - ft8d_ds_gain;
    for (int m = 0; m < DS_N; m++) {
        int64_t ar = 0, ai = 0;
        int end = DS_R * m + n1 / 2;
        for (int k = 0; k < n1; k++) {
            int n = end - k;
            if (n < 0 || n >= iq->n) continue;
            ar += (int64_t)s_h1q[k] * xr[n]; ai += (int64_t)s_h1q[k] * xi[n];
        }
        zr[m] = sat18((ar + (1 << (sh1 - 1))) >> sh1); zi[m] = sat18((ai + (1 << (sh1 - 1))) >> sh1);
    }
    for (int m = 0; m < DS_N; m++) {
        int64_t ar = 0, ai = 0;
        for (int k = 0; k < n2; k++) {
            int j = m + n2 / 2 - k;
            if (j < 0 || j >= DS_N) continue;
            ar += (int64_t)s_h2q[k] * zr[j]; ai += (int64_t)s_h2q[k] * zi[j];
        }
        c->y[m].r = (float)sat18((ar + (1 << 16)) >> 17); c->y[m].i = (float)sat18((ai + (1 << 16)) >> 17);
    }
}
// tone k (0-7) at fine step d (0 .. NDF-1), from the band's middle: a phase step a sample
// ((k - 3.5) 6.25 Hz is (2k - 7) / 64 of a turn at 200 Hz, exactly; 0.5 Hz is 2^32 / 400, rounded)
static inline uint32_t fx_tw_step(int k, int d) {
    return (uint32_t)((2 * k - 7) * (1 << 26)) + (uint32_t)((d - NDF / 2) * 10737418);
}
// one symbol's DFT at tone k, its sums >> 17 (24 bits)
static inline void sym_dft_fx(const coh_t *c, int start, int d, int k, int32_t *zr, int32_t *zi) {
    int64_t ar = 0, ai = 0;
    if (start >= 0 && start + SPS <= DS_N) {
        const uint32_t st = fx_tw_step(k, d);
        for (int t = 0; t < SPS; t++) {
            int32_t sn, cs, yr = (int32_t)c->y[start + t].r, yi = (int32_t)c->y[start + t].i;
            fx_sincos((uint32_t)t * st, &sn, &cs);
            ar += (int64_t)yr * cs + (int64_t)yi * sn;      // y e^{-j phase}
            ai += (int64_t)yi * cs - (int64_t)yr * sn;
        }
    }
    *zr = (int32_t)(ar >> 17); *zi = (int32_t)(ai >> 17);
}
static int64_t sync_at_fx(const coh_t *c, int i, int d) {
    int64_t s = 0;
    for (int m = 0; m < 3; m++)
        for (int k = 0; k < 7; k++) {
            int32_t zr, zi;
            sym_dft_fx(c, i + (36 * m + k) * SPS, d, kFT8_Costas_pattern[k], &zr, &zi);
            s += (int64_t)zr * zr + (int64_t)zi * zi;
        }
    return s;
}
static float coh_sync_fx(const coh_t *c, int i0, int *best_i, int *best_d) {
    int64_t best = -1;
    for (int d = 0; d < NDF; d += 2)
        for (int dt = -DT_SPAN; dt <= DT_SPAN; dt += 2) {
            int64_t s = sync_at_fx(c, i0 + dt, d);
            if (s > best) { best = s; *best_i = i0 + dt; *best_d = d; }
        }
    int ci = *best_i, cd = *best_d;
    for (int d = cd - 1; d <= cd + 1; d++)
        for (int i = ci - 1; i <= ci + 1; i++) {
            if (d < 0 || d >= NDF || (d == cd && i == ci)) continue;
            int64_t s = sync_at_fx(c, i, d);
            if (s > best) { best = s; *best_i = i; *best_d = d; }
        }
    int64_t tot = 0;
    for (int m = 0; m < 3; m++)
        for (int k = 0; k < 7; k++)
            for (int j = 0; j < 8; j++) {
                int32_t zr, zi;
                sym_dft_fx(c, *best_i + (36 * m + k) * SPS, *best_d, j, &zr, &zi);
                tot += (int64_t)zr * zr + (int64_t)zi * zi;
            }
    s_fx_best = best; s_fx_tot = tot;
    return tot > 0 ? (float)((double)best / tot) : 0;
}

// ft8d_dm_hw on the PC (ft8_wfdec --dm-emu, with --ds 3): mode 3 from the parameters the FPGA gets, to
// check what calls it (the RTL itself: sim/tb_demod.v). The window's samples: ft8d_decode_iq's.
static const ft8d_iq_t *s_emu_iq;
int ft8d_dm_emulate(const ft8d_dm_in_t *in, ft8d_dm_out_t *o) {
    static __thread coh_t *ec;
    if (!ec && !(ec = calloc(1, sizeof(coh_t)))) return -1;
    if (!ec->y && !(ec->y = malloc(sizeof(kiss_fft_cpx) * DS_N))) return -1;
    ec->iq = s_emu_iq; ec->n = s_emu_iq->n;
    coh_downsample_fx_step(ec, in->step);
    int bi = in->ys + 11, bd = NDF / 2;
    coh_sync_fx(ec, in->ys + 11, &bi, &bd);
    o->best = s_fx_best; o->tot = s_fx_tot; o->bi = bi - in->ys; o->bd = bd;
    for (int s = 0; s < FT8_NN; s++)
        for (int k = 0; k < 8; k++) sym_dft_fx(ec, bi + s * SPS, bd, k, &o->z[s][k][0], &o->z[s][k][1]);
    return 0;
}

#else
static bool ds_filters(float fs) { (void)fs; return false; }
static bool fx_tables(float fs) { (void)fs; return false; }
static void coh_downsample_td(coh_t *c, float fb) { (void)c; (void)fb; }
static void coh_downsample_fx(coh_t *c, float fb) { (void)c; (void)fb; }
static inline void sym_dft_fx(const coh_t *c, int start, int d, int k, int32_t *zr, int32_t *zi) { (void)c; (void)start; (void)d; (void)k; *zr = *zi = 0; }
static float coh_sync_fx(const coh_t *c, int i0, int *best_i, int *best_d) { (void)c; (void)i0; (void)best_i; (void)best_d; return 0; }
#endif

static void coh_downsample(coh_t *c, float fb) {
    const float per_bin = c->bin_hz;              // the output's bin: 200 Hz / 3000, the same as X's when n = 48000
    int kb = (int)lroundf(fb / per_bin);
    if (ft8d_ds_mode == 3) { coh_downsample_fx(c, kb * per_bin); return; }
    if (ft8d_ds_mode) { coh_downsample_td(c, kb * per_bin); return; }
    for (int m = 0; m < DS_N; m++) {
        float w = s_ds_w[m];
        if (w == 0) { c->Y[m].r = c->Y[m].i = 0; continue; }
        int mm = m < DS_N / 2 ? m : m - DS_N;
        int k = kb + mm;
        if (k < 0) k += c->n; else if (k >= c->n) k -= c->n;
        c->Y[m].r = c->X[k].r * w;
        c->Y[m].i = c->X[k].i * w;
    }
    kiss_fft(c->inv, c->Y, c->y);
}

static inline void sym_dft(const coh_t *c, int start, int d, int k, float *zr, float *zi) {
    float ar = 0, ai = 0;
    if (start >= 0 && start + SPS <= DS_N) {
        const kiss_fft_cpx *y = c->y + start;
        const float *wr = c->twr[d][k], *wi = c->twi[d][k];
        for (int t = 0; t < SPS; t++) {
            ar += y[t].r * wr[t] - y[t].i * wi[t];
            ai += y[t].r * wi[t] + y[t].i * wr[t];
        }
    }
    *zr = ar; *zi = ai;
}

// the start (200 Hz samples) and frequency step that best fit the Costas arrays
static float sync_at(const coh_t *c, int i, int d) {
    float s = 0;
    for (int m = 0; m < 3; m++)
        for (int k = 0; k < 7; k++) {
            float zr, zi;
            sym_dft(c, i + (36 * m + k) * SPS, d, kFT8_Costas_pattern[k], &zr, &zi);
            s += zr * zr + zi * zi;
        }
    return s;
}

static int s_sync_coarse = 1;    // coarse-to-fine (1 Hz x 10 ms, then the neighbours)
static float coh_sync(const coh_t *c, int i0, int *best_i, int *best_d) {
    float best = -1;
    int step = s_sync_coarse ? 2 : 1;
    for (int d = 0; d < NDF; d += step)
        for (int dt = -DT_SPAN; dt <= DT_SPAN; dt += step) {
            float s = sync_at(c, i0 + dt, d);
            if (s > best) { best = s; *best_i = i0 + dt; *best_d = d; }
        }
    if (s_sync_coarse) {
        int ci = *best_i, cd = *best_d;
        for (int d = cd - 1; d <= cd + 1; d++)
            for (int i = ci - 1; i <= ci + 1; i++) {
                if (d < 0 || d >= NDF || (d == cd && i == ci)) continue;
                float s = sync_at(c, i, d);
                if (s > best) { best = s; *best_i = i; *best_d = d; }
            }
    }
    // the quality: the Costas tones' share of the power in the sync symbols
    float tot = 0;
    for (int m = 0; m < 3; m++)
        for (int k = 0; k < 7; k++)
            for (int j = 0; j < 8; j++) {
                float zr, zi;
                sym_dft(c, *best_i + (36 * m + k) * SPS, *best_d, j, &zr, &zi);
                tot += zr * zr + zi * zi;
            }
    return tot > 0 ? best / tot : 0;
}

static void normalize_llr(float *l) {
    float sum = 0, sum2 = 0;
    for (int i = 0; i < FTX_LDPC_N; i++) { sum += l[i]; sum2 += l[i] * l[i]; }
    float var = (sum2 - sum * sum / FTX_LDPC_N) / FTX_LDPC_N;
    float f = var > 0 ? sqrtf(24.0f / var) : 1.0f;
    for (int i = 0; i < FTX_LDPC_N; i++) l[i] *= f;
}

// WSJT-X's four bit metrics (ft8b.f90): a, b, c from 1, 2, 3 symbols
// summed coherently, d as a normalized by the larger of its two maxima
static void coh_metrics(float (*csr)[8], float (*csi)[8], float (*bm)[FTX_LDPC_N]) {
    for (int nsym = 1; nsym <= 3; nsym++) {
        int nt = 1 << (3 * nsym), ibmax = 3 * nsym - 1;
        for (int half = 0; half < 2; half++)
            for (int k = 0; k < 29; k += nsym) {
                int ks = k + (half ? 43 : 7);
                float s2[512];
                for (int i = 0; i < nt; i++) {
                    int i1 = i >> 6, i2 = (i >> 3) & 7, i3 = i & 7;
                    float r, q;
                    if (nsym == 1) { r = csr[ks][kFT8_Gray_map[i3]]; q = csi[ks][kFT8_Gray_map[i3]]; }
                    else if (nsym == 2) {
                        r = csr[ks][kFT8_Gray_map[i2]] + csr[ks + 1][kFT8_Gray_map[i3]];
                        q = csi[ks][kFT8_Gray_map[i2]] + csi[ks + 1][kFT8_Gray_map[i3]];
                    } else {
                        r = csr[ks][kFT8_Gray_map[i1]] + csr[ks + 1][kFT8_Gray_map[i2]];
                        q = csi[ks][kFT8_Gray_map[i1]] + csi[ks + 1][kFT8_Gray_map[i2]];
                        if (ks + 2 < FT8_NN) { r += csr[ks + 2][kFT8_Gray_map[i3]]; q += csi[ks + 2][kFT8_Gray_map[i3]]; }
                    }
                    s2[i] = r * r + q * q;   // squared: the root only of the maxima
                }
                int i32 = 3 * k + half * 87;
                for (int ib = 0; ib <= ibmax; ib++) {
                    if (i32 + ib >= FTX_LDPC_N) continue;
                    int bit = ibmax - ib;
                    float m1 = -1, m0 = -1;
                    for (int i = 0; i < nt; i++) {
                        if ((i >> bit) & 1) { if (s2[i] > m1) m1 = s2[i]; }
                        else if (s2[i] > m0) m0 = s2[i];
                    }
                    m1 = m1 > 0 ? sqrtf(m1) : m1;
                    m0 = m0 > 0 ? sqrtf(m0) : m0;
                    float b = m1 - m0;
                    if (nsym == 1) {
                        bm[0][i32 + ib] = b;
                        float den = m1 > m0 ? m1 : m0;
                        bm[3][i32 + ib] = den > 0 ? b / den : 0;
                    } else bm[nsym - 1][i32 + ib] = b;
                }
            }
    }
    for (int m = 0; m < 4; m++) normalize_llr(bm[m]);
}

// Belief propagation as ft8_lib's bp_decode (the same tanh and atanh, the
// same flooding schedule), cheaper: each check's products of the others'
// messages from prefix and suffix products, and WSJT-X's early stop (a
// decode whose unsatisfied checks have not fallen for 5 iterations, after
// 10, with more than 15 left, is given up). Returns the checks left (0: a
// codeword in plain).
// The two from tables (linear between 1025 points): a division is a
// library call on the ESP32-S3, two of them per edge per iteration.
#define BP_LUT 1024
#define BP_TANH_X 4.97f
static float *s_bp_tanh, *s_bp_atanh;
static float bp_tanh_exact(float x) {
    float x2 = x * x;
    return x * (945.0f + x2 * (105.0f + x2)) / (945.0f + x2 * (420.0f + x2 * 15.0f));
}
static float bp_atanh_exact(float x) {
    float x2 = x * x;
    return x * (945.0f + x2 * (-735.0f + x2 * 64.0f)) / (945.0f + x2 * (-1050.0f + x2 * 225.0f));
}
static inline float bp_tanh(float x) {
    if (x <= -BP_TANH_X) return -1.0f;
    if (x >= BP_TANH_X) return 1.0f;
    float u = (x + BP_TANH_X) * (BP_LUT / (2 * BP_TANH_X));
    int i = (int)u;
    if (i >= BP_LUT) i = BP_LUT - 1;
    return s_bp_tanh[i] + (u - i) * (s_bp_tanh[i + 1] - s_bp_tanh[i]);
}
static inline float bp_atanh(float x) {   // |x| <= 1: a product of tanh's
    float u = (x + 1.0f) * (BP_LUT / 2);
    int i = (int)u;
    if (i < 0) i = 0;
    if (i >= BP_LUT) i = BP_LUT - 1;
    return s_bp_atanh[i] + (u - i) * (s_bp_atanh[i + 1] - s_bp_atanh[i]);
}
static uint8_t s_bp_slot[FTX_LDPC_M][7];   // check m's edge e: which of bit n's 3 checks m is
static bool s_bp_init;

// ── The FPGA's BP (fpga-bridge-v3 ldpc_bp), bit for bit: the same sum-product and schedule in
// integers. The LLRs in bits-bit steps of 1/scale; each check in the phi domain (phi(x) = -ln
// tanh(x/2), its own inverse): the magnitude out on an edge phi(S - phi(|v|)) with S the sum of
// its edges' phi(|v|), from two tables; the messages saturate at the inputs' range. ──
int ft8d_bpq_bits = 0;                     // 0: bp_fast in floats; else this model
float ft8d_bpq_scale = 4.0f;               // LLR steps per unit
void *ft8d_bpq_dump;                       // a FILE * (the PC model): each call's vector for tb_ldpc
int ft8d_bpq_iters;                        // the last call's iterations (V-phases) run
#define BPQ_PS   32                        // phi values in 1/32
#define BPQ_UMAX 255                       // phi's largest (8 bits): phi(0) and anything past
static uint8_t s_bpq_phi[256], s_bpq_inv[BPQ_UMAX + 1];
static int s_bpq_made_bits;
static float s_bpq_made_scale;
static double bpq_phi(double x) { return x <= 0 ? 1e9 : -log(tanh(x / 2)); }
static void bpq_tables(int Q, float scale) {
    for (int i = 0; i <= Q; i++) { double p = bpq_phi(i / (double)scale) * BPQ_PS; s_bpq_phi[i] = (uint8_t)(p > BPQ_UMAX ? BPQ_UMAX : lround(p)); }
    for (int u = 0; u <= BPQ_UMAX; u++) { double x = bpq_phi(u / (double)BPQ_PS) * scale; s_bpq_inv[u] = (uint8_t)(x > Q ? Q : lround(x)); }
}
static int bp_fixed_run(const int16_t *lq, int max_iters, bool early, uint8_t *plain, float *zs);
#ifdef FT8D_PC
#include <stdio.h>
#endif
static int bp_fixed(const float *llr, int max_iters, bool early, uint8_t *plain, float *zs) {
    const int Q = (1 << (ft8d_bpq_bits - 1)) - 1;
    int16_t lq[FTX_LDPC_N];
    for (int n = 0; n < FTX_LDPC_N; n++) {
        long v = lroundf(llr[n] * ft8d_bpq_scale);
        lq[n] = (int16_t)(v > Q ? Q : v < -Q ? -Q : v);
    }
    int r = bp_fixed_run(lq, max_iters, early, plain, zs);
#ifdef FT8D_PC
    if (ft8d_bpq_dump && !zs) {                // the engine's calls (try_bp); the 3-iteration sums stay on the S3
        FILE *f = ft8d_bpq_dump;
        fprintf(f, "%02x %d", max_iters, early ? 1 : 0);
        for (int n = 0; n < FTX_LDPC_N; n++) fprintf(f, " %02x", (unsigned)(lq[n] & 0xFF));
        fprintf(f, " %d %02x", r == 0, ft8d_bpq_iters);
        for (int b = 0; b < 22; b++) {
            unsigned x = 0;
            for (int i = 0; i < 8 && 8 * b + i < FTX_LDPC_N; i++) x |= (unsigned)plain[8 * b + i] << i;
            fprintf(f, " %02x", x);
        }
        fprintf(f, "\n");
    }
#endif
    return r;
}
static int bp_fixed_run(const int16_t *lq, int max_iters, bool early, uint8_t *plain, float *zs) {
    const int Q = (1 << (ft8d_bpq_bits - 1)) - 1;
    if (s_bpq_made_bits != ft8d_bpq_bits || s_bpq_made_scale != ft8d_bpq_scale) {
        bpq_tables(Q, ft8d_bpq_scale); s_bpq_made_bits = ft8d_bpq_bits; s_bpq_made_scale = ft8d_bpq_scale;
    }
    int16_t tov[FTX_LDPC_N][3], tot[FTX_LDPC_N];
    memset(tov, 0, sizeof(tov));
    int best = FTX_LDPC_M, last = FTX_LDPC_M, flat = 0;
    ft8d_bpq_iters = max_iters;
    for (int iter = 0; iter < max_iters; iter++) {
        int ones = 0;
        for (int n = 0; n < FTX_LDPC_N; n++) {
            tot[n] = (int16_t)(lq[n] + tov[n][0] + tov[n][1] + tov[n][2]);
            plain[n] = tot[n] > 0;
            ones += plain[n];
        }
        if (zs && iter <= 2)
            for (int n = 0; n < FTX_LDPC_N; n++) {
                float t = tot[n] / ft8d_bpq_scale;
                if (iter == 0) zs[n] = 0;
                if (iter < 2) zs[n] += t;
                if (iter == 2) zs[FTX_LDPC_N + n] = zs[n] + t;
            }
        if (!ones) { ft8d_bpq_iters = iter + 1; break; }
        int errors = 0;
        for (int m = 0; m < FTX_LDPC_M; m++) {
            uint8_t x = 0;
            for (int e = 0; e < kFTX_LDPC_Num_rows[m]; e++) x ^= plain[kFTX_LDPC_Nm[m][e] - 1];
            errors += x;
        }
        if (errors < best) best = errors;
        if (!errors) { ft8d_bpq_iters = iter + 1; return 0; }
        if (early && iter > 0) {
            flat = errors < last ? 0 : flat + 1;
            if (flat >= 5 && iter >= 10 && errors > 15) { ft8d_bpq_iters = iter + 1; break; }
        }
        last = errors;
        for (int m = 0; m < FTX_LDPC_M; m++) {
            int k = kFTX_LDPC_Num_rows[m], S = 0, neg = 0;
            uint8_t ph[7];
            int8_t sg[7];
            for (int e = 0; e < k; e++) {
                int n = kFTX_LDPC_Nm[m][e] - 1;
                int v = tot[n] - tov[n][s_bp_slot[m][e]];          // the bit's message to this check
                if (v > Q) v = Q; else if (v < -Q) v = -Q;
                sg[e] = v < 0;
                neg ^= sg[e];
                ph[e] = s_bpq_phi[v < 0 ? -v : v];
                S += ph[e];
            }
            for (int e = 0; e < k; e++) {
                int n = kFTX_LDPC_Nm[m][e] - 1, d = S - ph[e];
                int mag = s_bpq_inv[d > BPQ_UMAX ? BPQ_UMAX : d];
                // as bp_fast: -2 atanh(prod over the others of tanh(-v / 2)): negative when an even
                // number of the others' messages (k - 1 of them) are... the sign of (-1)^k * prod sign(v)
                int s_others = neg ^ sg[e];                        // 1: an odd number of the others negative
                int negative = ((k - 1) & 1) ^ s_others ^ 1;       // -(-1)^(k-1) * (-1)^s_others < 0
                tov[n][s_bp_slot[m][e]] = (int16_t)(negative ? -mag : mag);
            }
        }
    }
    return best ? best : 1;
}
// zs (2 x 174, or NULL): WSJT-X's sums of the bits' LLRs over iterations 0-1 and 0-2, for OSD
static int bp_fast(const float *llr, int max_iters, bool early, uint8_t *plain, float *zs) {
    if (!s_bp_init) {
        if (!s_bp_tanh) s_bp_tanh = malloc(sizeof(float) * 2 * (BP_LUT + 1));
        if (!s_bp_tanh) return FTX_LDPC_M;
        s_bp_atanh = s_bp_tanh + BP_LUT + 1;
        for (int i = 0; i <= BP_LUT; i++) {
            s_bp_tanh[i] = bp_tanh_exact(-BP_TANH_X + i * (2 * BP_TANH_X / BP_LUT));
            s_bp_atanh[i] = bp_atanh_exact(-1.0f + i * (2.0f / BP_LUT));
        }
        for (int m = 0; m < FTX_LDPC_M; m++)
            for (int e = 0; e < kFTX_LDPC_Num_rows[m]; e++) {
                int n = kFTX_LDPC_Nm[m][e] - 1;
                for (int k = 0; k < 3; k++)
                    if (kFTX_LDPC_Mn[n][k] - 1 == m) s_bp_slot[m][e] = k;
            }
        s_bp_init = true;
    }
    if (ft8d_bpq_bits) return bp_fixed(llr, max_iters, early, plain, zs);
    float tov[FTX_LDPC_N][3], tot[FTX_LDPC_N];
    memset(tov, 0, sizeof(tov));
    int best = FTX_LDPC_M, last = FTX_LDPC_M, flat = 0;
    for (int iter = 0; iter < max_iters; iter++) {
        int ones = 0;
        for (int n = 0; n < FTX_LDPC_N; n++) {
            tot[n] = llr[n] + tov[n][0] + tov[n][1] + tov[n][2];
            plain[n] = tot[n] > 0;
            ones += plain[n];
        }
        if (zs && iter <= 2)
            for (int n = 0; n < FTX_LDPC_N; n++) {
                if (iter == 0) zs[n] = 0;
                if (iter < 2) zs[n] += tot[n];
                if (iter == 2) zs[FTX_LDPC_N + n] = zs[n] + tot[n];
            }
        if (!ones) break;   // all zeros: not a message
        int errors = 0;
        for (int m = 0; m < FTX_LDPC_M; m++) {
            uint8_t x = 0;
            for (int e = 0; e < kFTX_LDPC_Num_rows[m]; e++) x ^= plain[kFTX_LDPC_Nm[m][e] - 1];
            errors += x;
        }
        if (errors < best) best = errors;
        if (!errors) return 0;
        if (early && iter > 0) {
            flat = errors < last ? 0 : flat + 1;
            if (flat >= 5 && iter >= 10 && errors > 15) break;
        }
        last = errors;
        for (int m = 0; m < FTX_LDPC_M; m++) {
            int k = kFTX_LDPC_Num_rows[m];
            float t[7], pre[8], suf[8];
            for (int e = 0; e < k; e++) {
                int n = kFTX_LDPC_Nm[m][e] - 1;
                t[e] = bp_tanh(-(tot[n] - tov[n][s_bp_slot[m][e]]) / 2);
            }
            pre[0] = 1; suf[k] = 1;
            for (int e = 0; e < k; e++) pre[e + 1] = pre[e] * t[e];
            for (int e = k - 1; e >= 0; e--) suf[e] = suf[e + 1] * t[e];
            for (int e = 0; e < k; e++) {
                int n = kFTX_LDPC_Nm[m][e] - 1;
                tov[n][s_bp_slot[m][e]] = -2 * bp_atanh(pre[e] * suf[e + 1]);
            }
        }
    }
    return best ? best : 1;
}

static bool s_bp_early = true;
int (*ft8d_bp_hw)(const int8_t *lq, int max_iters, bool early, uint8_t *plain);
int (*ft8d_dm_hw)(const ft8d_dm_in_t *in, ft8d_dm_out_t *out);
static bool try_bp(float *llr, int iters, ftx_message_t *msg) {
    uint8_t plain[FTX_LDPC_N];
    if (ft8d_bp_hw) {                          // the FPGA's engine: bp_fixed's 6 bits at 3 steps a unit
        int8_t lq[FTX_LDPC_N];
        for (int n = 0; n < FTX_LDPC_N; n++) {
            long v = lroundf(llr[n] * 3.0f);
            lq[n] = (int8_t)(v > 31 ? 31 : v < -31 ? -31 : v);
        }
        int r = ft8d_bp_hw(lq, iters, s_bp_early, plain);
        if (r >= 0) return r == 0 && bits_to_msg(plain, msg);
    }
    return bp_fast(llr, iters, s_bp_early, plain, NULL) == 0 && bits_to_msg(plain, msg);
}

// ── the error correction for the other decoders (ft8_deep.h) ──
void ft8d_ldpc_init(void) {
    if (!s_gen_ready) gen_init();
    float z[FTX_LDPC_N] = { 0 };
    uint8_t plain[FTX_LDPC_N];
    bp_fast(z, 1, false, plain, NULL);           // its tables (all zeros: no iterations)
}
void ft8d_llr_normalize(float *llr) { normalize_llr(llr); }
bool ft8d_ldpc_bp(const float *llr, int iters, ftx_message_t *msg) {
    float l[FTX_LDPC_N];
    memcpy(l, llr, sizeof l);
    return try_bp(l, iters, msg);
}
bool ft8d_ldpc_osd(const float *llr, int depth, float max_dist, ftx_message_t *msg, float *dist) {
    bits174_t *m = malloc(sizeof(bits174_t) * FTX_LDPC_K);
    if (!m) return false;
    bool ok = osd_decode(llr, NULL, depth, max_dist, msg, dist, m);
    free(m);
    return ok;
}

static bool s_subtracted;   // the samples changed since the window came: the demodulator's vectors stop
static bool s_subtracted_any(void) { return s_subtracted; }
// one signal: tone 0 near f_audio, starting near t0
static float s_last_q;   // debug (FT8D_QDUMP), one worker
static int demod_one(coh_t *c, const ft8d_iq_t *iq, const ft8d_cfg_t *cfg, float f_audio, float t0, bool allow_osd,
                     ftx_message_t *msg, float *dist, int *metric, float *hz_out, float *dt_out) {
    float (*csr)[8] = c->csr, (*csi)[8] = c->csi, (*bm)[FTX_LDPC_N] = c->bm;
    int64_t tt = NOW();
    int i0 = (int)lroundf(t0 * DS_FS), bi = i0, bd = NDF / 2;
    float q;
    if (c->hw) {                                 // all three on the demodulator elsewhere (mode 3's arithmetic)
        const int kb = (int)lroundf((f_audio - iq->f_mid_hz) / c->bin_hz);
        const double fc = kb * c->bin_hz + 3.5 * 6.25;
        ft8d_dm_in_t in = { .step = (uint32_t)(int64_t)llround(fc / iq->fs_hz * 4294967296.0), .ys = i0 - 11 };
        const int ns = 16 * (in.ys - (ft8d_ds_taps2 - 1) / 2) - ft8d_ds_taps1 / 2 + 1;
        in.ph0 = (uint32_t)((int64_t)ns * in.step);
        if (ft8d_dm_hw(&in, c->dmo) < 0) { ACC(1, tt); return -3; }
        bi = in.ys + c->dmo->bi; bd = c->dmo->bd;
        q = c->dmo->tot > 0 ? (float)((double)c->dmo->best / c->dmo->tot) : 0;
        ACC(1, tt); tt = NOW();
    } else {
        coh_downsample(c, f_audio - iq->f_mid_hz);
        ACC(1, tt); tt = NOW();
        q = ft8d_ds_mode == 3 ? coh_sync_fx(c, i0, &bi, &bd) : coh_sync(c, i0, &bi, &bd);
    }
    s_last_q = q;
    *hz_out = iq->f_mid_hz + (lroundf((f_audio - iq->f_mid_hz) / c->bin_hz) * c->bin_hz) + (bd - NDF / 2) * 0.5f;
    *dt_out = bi / DS_FS;
    *dist = 0;
    const bool hinted = s_hint_cw && hint_near(cfg, *hz_out, *dt_out);
    if (q < cfg->sync_q_min && !hinted) { ACC(2, tt); return -2; }   // nothing below this decoded in 40 windows
#ifdef FT8D_PC
    if (ft8d_ds_mode == 3 && !c->hw && ft8d_dm_dump && ft8d_dm_dump_n > 0 && !s_subtracted_any()) {
        // the bench's vectors (sim/tb_demod.v): the window once, then each call's
        FILE *f = ft8d_dm_dump;
        static bool x_done;
        if (!x_done) {
            x_done = true;
            for (int n = 0; n < 48000; n++) fprintf(f, "X %05x %05x\n", (int)iq->re[n] & 0x3FFFF, (int)iq->im[n] & 0x3FFFF);
        }
        ft8d_dm_dump_n--;
        const int ys = i0 - 11, ns = 16 * (ys - (ft8d_ds_taps2 - 1) / 2) - ft8d_ds_taps1 / 2 + 1;
        fprintf(f, "C %08x %08x %d %013llx %013llx %d %d\n", s_fx_step, (uint32_t)((int64_t)ns * s_fx_step), ys,
                (unsigned long long)s_fx_best, (unsigned long long)s_fx_tot, bi - ys, bd);
        for (int m = ys; m < ys + 2552; m++)
            if (m >= 0 && m < DS_N) fprintf(f, "Y %d %05x %05x\n", m - ys, (int)c->y[m].r & 0x3FFFF, (int)c->y[m].i & 0x3FFFF);
        for (int s = 0; s < FT8_NN; s++)
            for (int k = 0; k < 8; k++) {
                int32_t zr, zi;
                sym_dft_fx(c, bi + s * SPS, bd, k, &zr, &zi);
                fprintf(f, "Z %06x %06x\n", zr & 0xFFFFFF, zi & 0xFFFFFF);
            }
    }
#endif
    for (int s = 0; s < FT8_NN; s++)
        for (int k = 0; k < 8; k++) {
            if (c->hw) {
                const int32_t zr = c->dmo->z[s][k][0], zi = c->dmo->z[s][k][1];
                csr[s][k] = (float)((s & 1) ? -zr : zr); csi[s][k] = (float)((s & 1) ? -zi : zi);
            } else if (ft8d_ds_mode == 3) {
                int32_t zr, zi;
                sym_dft_fx(c, bi + s * SPS, bd, k, &zr, &zi);
                csr[s][k] = (float)((s & 1) ? -zr : zr); csi[s][k] = (float)((s & 1) ? -zi : zi);
            } else sym_dft(c, bi + s * SPS, bd, k, &csr[s][k], &csi[s][k]);
        }
    coh_metrics(csr, csi, bm);
    ACC(2, tt); tt = NOW();
    s_osd_pairs = cfg->osd_pairs;
    static const int order[4] = { 0, 2, 1, 3 };
    const bool full = q >= cfg->sync_q_min;   // (below: a hinted one, only the hints)
    for (int m = 0; m < 4 && full; m++)
        if ((cfg->bp_metrics >> order[m] & 1) && try_bp(bm[order[m]], cfg->ldpc_iters, msg)) { *metric = order[m]; ACC(3, tt); return FT8D_BP; }
    if (hinted) {
        float corr, corr2;
        int h = hint_best(cfg, bm[0], *hz_out, *dt_out, &corr, &corr2);
        if (h >= 0 && corr >= cfg->hint_corr && corr - corr2 >= cfg->hint_margin) { *msg = cfg->hints[h].msg; *dist = corr; *metric = 0; ACC(3, tt); return FT8D_HINT; }
        if (!full) { ACC(3, tt); return -1; }
    }
    if (cfg->ap_cq)
        for (int m = 0; m < 4; m++) {
            if (!(cfg->ap_metrics >> order[m] & 1)) continue;
            float ap[FTX_LDPC_N];
            memcpy(ap, bm[order[m]], sizeof(ap));
            apply_ap_cq(ap);
            if (try_bp(ap, cfg->ldpc_iters, msg)) { *metric = order[m]; ACC(3, tt); return FT8D_AP; }
        }
    ACC(3, tt); tt = NOW();
    if (allow_osd && cfg->osd_depth > 0) {
        bool any = false;
        float bestd = cfg->osd_max_dist;
        for (int m = 0; m < 4; m++) {
            if (!(cfg->osd_metrics >> order[m] & 1)) continue;
            const float *raw = bm[order[m]];
            ftx_message_t mm;
            float d;
            if (cfg->osd_src & 1) {
                c->osd_runs++;
                if (osd_decode(raw, NULL, cfg->osd_depth, bestd, &mm, &d, c->osd_m)) { *msg = mm; *dist = d; bestd = d; *metric = order[m]; any = true; }
            }
            if (cfg->osd_src & 6) {   // on the BP's sums (WSJT-X's decode174_91)
                float zs[2 * FTX_LDPC_N];
                uint8_t plain[FTX_LDPC_N];
                if (bp_fast(raw, 3, false, plain, zs) == 0) {
                    if (bits_to_msg(plain, &mm)) { *msg = mm; *dist = 0; *metric = order[m]; ACC(4, tt); return FT8D_BP; }
                    continue;
                }
                for (int z = 0; z < 2; z++) {
                    if (!(cfg->osd_src >> (z + 1) & 1)) continue;
                    c->osd_runs++;
                    if (osd_decode(zs + z * FTX_LDPC_N, raw, cfg->osd_depth, bestd, &mm, &d, c->osd_m)) { *msg = mm; *dist = d; bestd = d; *metric = order[m]; any = true; }
                }
            }
        }
        ACC(4, tt);
        if (any) return FT8D_OSD;
    }
    return -1;
}

bool ft8d_probe_iq(const ft8d_iq_t *iq, const ft8d_cfg_t *cfg, float hz, float t0, ft8d_result_t *res) {
    coh_t *c = coh_new(iq, false);
    if (!c) return false;
    memset(res, 0, sizeof(*res));
    float dist, h, d;
    int metric = 0;
    int how = demod_one(c, iq, cfg, hz, t0, true, &res->msg, &dist, &metric, &h, &d);
    coh_delete(c);
    res->how = how < 0 ? 0 : how; res->dist = dist; res->metric = metric; res->hz = h; res->dt = d;
    return how >= 0;
}

// ── subtracting a decoded signal from the samples ──
#define GFSK_K 5.336446f   // pi * sqrt(2 / ln 2)

// sin and cos by a table (the S3's sinf/cosf are slow): 1024 steps a turn, interpolated
#define TRIG_N 1024
static float *s_sin;   // TRIG_N + 1 + TRIG_N / 4 entries: sin, and cos as sin shifted
static bool trig_init(void) {
    if (s_sin) return true;
    s_sin = malloc(sizeof(float) * (TRIG_N + 1 + TRIG_N / 4));
    if (!s_sin) return false;
    for (int i = 0; i <= TRIG_N + TRIG_N / 4; i++) s_sin[i] = sinf(2 * (float)M_PI * i / TRIG_N);
    return true;
}
static inline void fast_sincos(float turns, float *sn, float *cs) {   // turns in [0, 1)
    float x = turns * TRIG_N;
    int i = (int)x;
    float f = x - i;
    *sn = s_sin[i] + f * (s_sin[i + 1] - s_sin[i]);
    *cs = s_sin[i + TRIG_N / 4] + f * (s_sin[i + TRIG_N / 4 + 1] - s_sin[i + TRIG_N / 4]);
}

// log2 to a few thousandths (the levels are 0.5 dB steps)
static inline float fast_log2(float x) {
    int e;
    float m = frexpf(x, &e);                       // x = m 2^e, m in [0.5, 1)
    m = 2 * m - 1;                                 // [0, 1)
    return (float)(e - 1) + m * (1.4425449f + m * (-0.7181452f + m * (0.4575485f + m * (-0.2779042f + m * (0.1217970f + m * -0.0258411f)))));
}
static void gfsk_pulse(int sps, float bt, float *pulse) {
    for (int i = 0; i < 3 * sps; i++) {
        float t = i / (float)sps - 1.5f;
        pulse[i] = (erff(GFSK_K * bt * (t + 0.5f)) - erff(GFSK_K * bt * (t - 0.5f))) / 2;
    }
}

// The decoded signal (tone 0 at hz audio, starting dt s into the window)
// as the channel would carry it at unit amplitude, its complex amplitude
// estimated over 0.25 s and the product taken off the samples.
//
// The samples are in PSRAM: the reference is not stored but generated
// twice by an oscillator (the same arithmetic, so the same values), and the
// subtraction follows the moving average in the same pass, the last 0.25 s
// of products kept in a ring.
typedef struct {
    const uint8_t *tones;
    const float *pulse;   // 3 symbols long
    int sps, j, sj, rem;  // j: the phase step's index (k + sps), sj = j / sps, rem = j % sps
    float base, peak, ph; // in turns
} osc_t;
static void osc_start(osc_t *o, const uint8_t *tones, const float *pulse, int sps, float base, float peak) {
    *o = (osc_t){ .tones = tones, .pulse = pulse, .sps = sps, .j = sps, .sj = 1, .rem = 0, .base = base, .peak = peak, .ph = 0 };
}
static inline void osc_next(osc_t *o, float *re, float *im) {
    fast_sincos(o->ph, im, re);
    // the step: the symbols whose pulse covers j (-1 and FT8_NN: the first and last tones again, the synthesis' tails)
    float d = o->base;
    for (int s = o->sj - 2; s <= o->sj; s++) {
        if (s < -1 || s > FT8_NN) continue;
        int t = o->tones[s < 0 ? 0 : s >= FT8_NN ? FT8_NN - 1 : s];
        if (t) d += o->peak * t * o->pulse[o->j - s * o->sps];
    }
    o->ph += d;
    while (o->ph >= 1) o->ph -= 1;
    while (o->ph < 0) o->ph += 1;
    o->j++;
    if (++o->rem == o->sps) { o->rem = 0; o->sj++; }
}

#define SUB_RING 1024   // > 2 x 0.125 s at 3200 Hz, + 2
static void subtract_signal(const ft8d_iq_t *iq, const ftx_message_t *msg, float hz, float dt) {
    s_subtracted = true;
    const int sps = (int)lroundf(iq->fs_hz * 0.16f), nw = FT8_NN * sps;
    const int half = (int)(iq->fs_hz * 0.125f);
    if (2 * half + 2 > SUB_RING) return;
    uint8_t tones[FT8_NN];
    ft8_encode(msg->payload, tones);
    float *pulse = malloc(sizeof(float) * 3 * sps);
    float (*ring)[4] = malloc(sizeof(float) * 4 * SUB_RING);   // x conj(r) and r, by k
    if (!pulse || !ring || !trig_init()) goto out;
    gfsk_pulse(sps, 2.0f, pulse);
    const float to_turns = 1.0f / (2 * (float)M_PI);
    const float f0 = hz - iq->f_mid_hz;
    const float base = 2 * (float)M_PI * f0 / iq->fs_hz * to_turns, peak = 2 * (float)M_PI / sps * to_turns;   // h = 1
    osc_t o;
    // where it starts: the decoded start, refined to the sample (all the offsets in one pass)
    enum { NOFF = 13 };
    int n0 = (int)lroundf(dt * iq->fs_hz), best_off = 0;
    float cr[NOFF] = { 0 }, ci[NOFF] = { 0 };
    osc_start(&o, tones, pulse, sps, base, peak);
    for (int k = 0; k < nw; k++) {
        float r, q;
        osc_next(&o, &r, &q);
        if (k & 3) continue;
        for (int i = 0; i < NOFF; i++) {
            int n = n0 + 2 * i - 12 + k;
            if (n < 0 || n >= iq->n) continue;
            cr[i] += iq->re[n] * r + iq->im[n] * q;
            ci[i] += iq->im[n] * r - iq->re[n] * q;
        }
    }
    float best = -1;
    for (int i = 0; i < NOFF; i++) {
        float p = cr[i] * cr[i] + ci[i] * ci[i];
        if (p > best) { best = p; best_off = 2 * i - 12; }
    }
    n0 += best_off;
    // x conj(r), smoothed by a 0.25 s moving average: the amplitude; then off the samples
    osc_start(&o, tones, pulse, sps, base, peak);
    float sr = 0, si = 0, inv = 0;
    int cnt = 0, inv_cnt = 0;
    for (int k = -half; k < nw + half; k++) {
        int kin = k + half, kout = k - half - 1;
        if (kin < nw) {
            float *e = ring[kin & (SUB_RING - 1)];
            osc_next(&o, &e[2], &e[3]);
            int n = n0 + kin;
            if (n >= 0 && n < iq->n) {
                e[0] = iq->re[n] * e[2] + iq->im[n] * e[3];
                e[1] = iq->im[n] * e[2] - iq->re[n] * e[3];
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
            if (cnt != inv_cnt) { inv = 1.0f / cnt; inv_cnt = cnt; }   // (a division is a library call on the S3)
            const float ar = sr * inv, ai = si * inv, *e = ring[k & (SUB_RING - 1)];
            int n = n0 + k;
            if (n >= 0 && n < iq->n) {
                iq->re[n] -= ar * e[2] - ai * e[3];
                iq->im[n] -= ar * e[3] + ai * e[2];
            }
        }
    }
out:
    free(pulse); free(ring);
}

// The FPGA's spectrogram (rtl/ft8_chan.v) of the samples, into wf: row r the
// 1024-point Hann FFT of the samples ending at (r + 1) * 256, audio bins
// from 2 * 32 (200 Hz), levels in 0.5 dB steps with the median at `median`.
static void rebuild_wf(ftx_waterfall_t *wf, const ft8d_iq_t *iq, int median) {
    const int N = 1024, rows = wf->max_blocks * wf->time_osr, per = wf->freq_osr * wf->num_bins;
    kiss_fft_cfg cfg = kfft_alloc(N, 0);
    kiss_fft_cpx *in = malloc(sizeof(kiss_fft_cpx) * N), *out = malloc(sizeof(kiss_fft_cpx) * N);
    float *lv = malloc(sizeof(float) * rows * per);
    float *hann = malloc(sizeof(float) * N);
    if (!cfg || !in || !out || !lv || !hann) goto done;
    for (int k = 0; k < N; k++) hann[k] = 0.5f - 0.5f * cosf(2 * (float)M_PI * k / N);
    const int mid_bin = (int)lroundf(iq->f_mid_hz / (iq->fs_hz / N));   // audio bin of the channel's 0 Hz (512)
    for (int r = 0; r < rows; r++) {
        int end = (r + 1) * 256;
        for (int k = 0; k < N; k++) {
            int n = end - N + k;
            float w = hann[k];
            in[k].r = (n >= 0 && n < iq->n) ? iq->re[n] * w : 0;
            in[k].i = (n >= 0 && n < iq->n) ? iq->im[n] * w : 0;
        }
        kiss_fft(cfg, in, out);
        for (int fs = 0; fs < wf->freq_osr; fs++)
            for (int b = 0; b < wf->num_bins; b++) {
                int ab = 2 * (b + 32) + fs;                 // audio bin (3.125 Hz)
                kiss_fft_cpx x = out[(ab - mid_bin) & (N - 1)];
                lv[(size_t)r * per + fs * wf->num_bins + b] = 6.0206f * fast_log2(1e-9f + x.r * x.r + x.i * x.i);   // 0.5 dB steps (20 log10)
            }
        YIELD();
    }
    // the offset that puts the median where it was
    {
        float *tmp = malloc(sizeof(float) * per);
        float off = 0;
        if (tmp) {
            float acc = 0;
            int nr = 0;
            for (int r = 10; r < rows - 10; r += 8) {
                memcpy(tmp, lv + (size_t)r * per, sizeof(float) * per);
                qsort(tmp, per, sizeof(float), cmp_float);
                acc += tmp[per / 2]; nr++;
            }
            off = median - acc / (nr ? nr : 1);
            free(tmp);
        }
        for (int i = 0; i < rows * per; i++) {
            float v = lv[i] + off;
            wf->mag[i] = v < 0 ? 0 : v > 255 ? 255 : (uint8_t)lroundf(v);
        }
        wf->num_blocks = wf->max_blocks;
    }
done:
    free(cfg); free(in); free(out); free(lv); free(hann);
}

// ── the candidates, shared by up to two workers ──
typedef struct {
    int how;                     // -3 not done yet, -2 gated, -1 failed, else ft8d_how_t
    ftx_message_t msg;
    float dist, hz, dt;
    int metric;
} slot_t;

typedef struct {
    const ft8d_iq_t *iq;
    const ft8d_cfg_t *cfg;
    const ftx_candidate_t *cands;
    int nc;
    slot_t *slots;
    atomic_int next, osd_left, tried;
    coh_t *c2;                   // the second worker's
    const ft8d_result_t *subtracted;   // a later pass: only candidates near these
    int n_subtracted;
    int64_t deadline_us;         // 0: none
    atomic_int cut;
} job_t;

static void work(job_t *j, coh_t *c) {
    const float bin0_hz = 200.0f;    // the waterfall's bin 0 (min_bin 32 x 6.25 Hz)
    int i;
    while ((i = atomic_fetch_add(&j->next, 1)) < j->nc) {
        YIELD();
        const ftx_candidate_t *cd = &j->cands[i];
        slot_t *sl = &j->slots[i];
        if (j->deadline_us && NOW() > j->deadline_us) { sl->how = -1; atomic_fetch_add(&j->cut, 1); continue; }
        float f_audio = bin0_hz + (cd->freq_offset + cd->freq_sub * 0.5f) * 6.25f;
        float t0 = (2 * cd->time_offset + cd->time_sub - 2) * 0.08f;   // the row's FFT centre, less half a symbol
        // on top of a signal an earlier candidate decoded: the same one
        bool near = false;
        for (int k = 0; k < i && !near; k++) {
            const slot_t *o = &j->slots[k];
            near = o->how >= 0 && fabsf(o->hz - f_audio) < 4.0f && fabsf(o->dt - t0) < 0.2f;
        }
        if (near) { sl->how = -1; continue; }
        if (j->subtracted) {
            // elsewhere the samples are as the last pass saw them
            bool close = false;
            for (int k = 0; k < j->n_subtracted && !close; k++) close = fabsf(j->subtracted[k].hz - f_audio) < 60.0f;
            if (!close && cd->score >= j->cfg->min_score) { sl->how = -1; continue; }   // tried in the last pass
        }
        atomic_fetch_add(&j->tried, 1);
        bool osd_ok = atomic_load(&j->osd_left) > 0;
        int how = demod_one(c, j->iq, j->cfg, f_audio, t0, osd_ok, &sl->msg, &sl->dist, &sl->metric, &sl->hz, &sl->dt);
        if (getenv("FT8D_QDUMP")) fprintf(stderr, "q %.3f %d\n", s_last_q, how);
        if (how == FT8D_OSD || (how == -1 && j->cfg->osd_depth > 0 && osd_ok)) atomic_fetch_sub(&j->osd_left, 1);
        sl->how = how;
    }
}

static void work2(void *arg) { job_t *j = arg; work(j, j->c2); }

void (*ft8d_spawn)(void (*fn)(void *), void *arg);
void (*ft8d_join)(void);

static int wf_median(const ftx_waterfall_t *wf) {
    uint32_t hist[256] = { 0 };
    size_t n = (size_t)wf->num_blocks * wf->time_osr * wf->freq_osr * wf->num_bins;
    for (size_t i = 0; i < n; i++) hist[wf->mag[i]]++;
    size_t acc = 0;
    for (int v = 0; v < 256; v++) if ((acc += hist[v]) >= n / 2) return v;
    return 128;
}

// SNR of a decode as WSJT-X reports it (dB in 2500 Hz), from the waterfall:
// its tones' mean level against the median cell, less 10log10(2500/3.125)
// for the 3.125 Hz bins, then scaled to match jt9 on the same windows
// (139 messages of 22 recorded 15 m windows: the raw estimate read 4.7 dB
// low on average, more for strong signals; after the fit the spread is
// 3.8 dB). The deep decoder reads it before a signal is subtracted:
// afterwards its cells are noise and it would read -30.
int ft8d_snr(const ftx_waterfall_t *wf, const ftx_candidate_t *c, const ftx_message_t *m, int median) {
    uint8_t tones[FT8_NN];
    ft8_encode(m->payload, tones);
    int sum = 0, k = 0;
    for (int s = 0; s < FT8_NN; s++) {
        int block = c->time_offset + s, bin = c->freq_offset + tones[s];
        if (block < 0 || block >= wf->num_blocks || bin < 0 || bin >= wf->num_bins) continue;
        sum += wf->mag[block * wf->block_stride + c->time_sub * wf->freq_osr * wf->num_bins + c->freq_sub * wf->num_bins + bin];
        k++;
    }
    if (!k) return -30;
    float raw = ((float)sum / k - median) / 2.0f - 29.0f;
    float snr = 0.81f * raw + 1.2f;
    return snr < -30 ? -30 : snr > 40 ? 40 : (int)lroundf(snr);
}

int ft8d_decode_iq(ftx_waterfall_t *wf, const ft8d_iq_t *iq, const ft8d_cfg_t *cfg, ft8d_result_t *out, int max_out, ft8d_stats_t *stats) {
    ft8d_stats_t st = { 0 };
    ftx_candidate_t *cands = malloc(sizeof(ftx_candidate_t) * cfg->max_cands);
    slot_t *slots = malloc(sizeof(slot_t) * cfg->max_cands);
    if (!cands || !slots) { free(cands); free(slots); return 0; }
    s_osd_pairs = cfg->osd_pairs;
    if (!s_gen_ready) gen_init();          // before the workers share it
    hints_prepare(cfg);
    const int median = wf_median(wf);
#ifdef FT8D_PC
    s_emu_iq = iq;
    if (ft8d_dm_hw == ft8d_dm_emulate && !fx_tables(iq->fs_hz)) return 0;   // (before the workers share them)
#endif
    const int64_t t_start = NOW();
    const int64_t deadline = (cfg->budget_ms > 0 && ft8d_now_us) ? t_start + (int64_t)cfg->budget_ms * 1000 : 0;
    int found = 0, prev_first = 0;
    float ms[5] = { 0 };
    for (int pass = 0; pass < (cfg->iq_passes > 0 ? cfg->iq_passes : 1) && found < max_out; pass++) {
        int64_t tr = NOW();
        if (pass > 0) rebuild_wf(wf, iq, median);
        st.ms_rebuild += (NOW() - tr) / 1000.0f;
        coh_t *c = coh_new(iq, pass == 0 && cfg->dm_hw && ft8d_dm_hw);
        if (!c) break;
        st.passes_run++;
        int64_t tf = NOW();
        int nc;
        if (pass == 0 && cfg->cands0) {
            nc = cfg->n_cands0 < cfg->max_cands ? cfg->n_cands0 : cfg->max_cands;
            memcpy(cands, cfg->cands0, sizeof(ftx_candidate_t) * nc);
        } else {
            int floor = (pass > 0 && cfg->min_score_extra > 0 && cfg->min_score_extra < cfg->min_score) ? cfg->min_score_extra : cfg->min_score;
            nc = cfg->sync8 ? ft8d_find_candidates(wf, cfg->max_cands, cfg->sync_min, cands)
                            : ftx_find_candidates(wf, cfg->max_cands, cands, floor);
        }
        st.ms_find += (NOW() - tf) / 1000.0f;
        st.cands += nc;
        for (int i = 0; i < nc; i++) slots[i].how = -3;
        job_t j = { .iq = iq, .cfg = cfg, .cands = cands, .nc = nc, .slots = slots };
        if (pass > 0) { j.subtracted = out + prev_first; j.n_subtracted = found - prev_first; }
        j.deadline_us = deadline;
        atomic_init(&j.cut, 0);
        atomic_init(&j.next, 0);
        atomic_init(&j.osd_left, cfg->osd_cands);
        atomic_init(&j.tried, 0);
        j.c2 = (ft8d_spawn && ft8d_join) ? coh_twin(c) : NULL;
        if (j.c2) ft8d_spawn(work2, &j);
        work(&j, c);
        if (j.c2) ft8d_join();
        // in candidate order, as one worker would have
        int first_new = found;
        for (int i = 0; i < nc && found < max_out; i++) {
            const slot_t *sl = &slots[i];
            if (sl->how == -2) st.gated++;
            if (sl->how < 0) continue;
            bool dup = false;
            for (int k = 0; k < found && !dup; k++) dup = same_payload(&out[k].msg, &sl->msg);
            if (dup) continue;
            out[found++] = (ft8d_result_t){ .msg = sl->msg, .cand = cands[i], .pass = (uint8_t)pass, .how = (uint8_t)sl->how, .dist = sl->dist,
                                            .hz = sl->hz, .dt = sl->dt, .metric = (uint8_t)sl->metric,
                                            .snr = (int8_t)ft8d_snr(wf, &cands[i], &sl->msg, median) };
            if (sl->how == FT8D_BP) st.bp++;
            else if (sl->how == FT8D_OSD) st.osd++;
            else if (sl->how == FT8D_HINT) st.hint++;
            else st.ap++;
        }
        // the hinted stations no candidate decoded: where they were (WSJT-X's a7);
        // before a second pass, which then subtracts them too
        if (pass == 0 && s_hint_cw) {
            for (int h = 0; h < cfg->n_hints && found < max_out; h++) {
                const ft8d_hint_t *hp = &cfg->hints[h];
                if (h > 0 && hp->hz == hp[-1].hz && hp->dt == hp[-1].dt) continue;   // one look a station
                if (deadline && NOW() > deadline) break;
                bool done = false;
                for (int k = 0; k < found && !done; k++) done = fabsf(out[k].hz - hp->hz) < 10.0f && fabsf(out[k].dt - hp->dt) < 0.3f;
                if (done) continue;
                YIELD();
                ftx_message_t msg;
                float dist, hz, dt;
                int metric = 0;
                int how = demod_one(c, iq, cfg, hp->hz, hp->dt, true, &msg, &dist, &metric, &hz, &dt);
                st.tried++;
                if (how < 0) continue;
                bool dup = false;
                for (int k = 0; k < found && !dup; k++) dup = same_payload(&out[k].msg, &msg);
                if (dup) continue;
                // a candidate where it was found (the caller's SNR estimate reads the waterfall there)
                ftx_candidate_t cd = { 0 };
                int fh = (int)lroundf((hz - 200.0f) / 3.125f), th = (int)lroundf(dt / 0.08f) + 2;
                if (fh < 0) fh = 0;
                if (th < 0) th = 0;
                cd.freq_offset = (int16_t)(fh / 2); cd.freq_sub = (uint8_t)(fh % 2);
                cd.time_offset = (int16_t)(th / 2); cd.time_sub = (uint8_t)(th % 2);
                out[found++] = (ft8d_result_t){ .msg = msg, .cand = cd, .pass = 0, .how = (uint8_t)how, .dist = dist,
                                                .hz = hz, .dt = dt, .metric = (uint8_t)metric,
                                                .snr = (int8_t)ft8d_snr(wf, &cd, &msg, median) };
                if (how == FT8D_BP) st.bp++;
                else if (how == FT8D_OSD) st.osd++;
                else if (how == FT8D_HINT) st.hint++;
                else st.ap++;
            }
        }
        st.tried += atomic_load(&j.tried);
        st.cut += atomic_load(&j.cut);
        st.osd_runs += c->osd_runs + (j.c2 ? j.c2->osd_runs : 0);
        for (int k = 0; k < 5; k++) ms[k] += c->ms[k] + (j.c2 ? j.c2->ms[k] : 0);
        if (j.c2) coh_delete(j.c2);
        coh_delete(c);
        if (found == first_new) break;
        prev_first = first_new;
        if (pass + 1 < cfg->iq_passes && deadline && NOW() > t_start + (int64_t)cfg->budget_ms * 600) break;   // no time for another pass
        if (pass + 1 < cfg->iq_passes)
        {
            int64_t ts = NOW();
            for (int k = first_new; k < found; k++) { YIELD(); subtract_signal(iq, &out[k].msg, out[k].hz, out[k].dt); }
            st.ms_sub += (NOW() - ts) / 1000.0f;
        }
    }
    st.ms_fft = ms[0]; st.ms_ds = ms[1]; st.ms_sync = ms[2]; st.ms_bp = ms[3]; st.ms_osd = ms[4];
    free(cands);
    free(slots);
    if (stats) *stats = st;
    return found;
}

// debug: the strongest tone of each symbol and its power share
void ft8d_debug_symbols(const ft8d_iq_t *iq, float hz, float t0, uint8_t *tone, float *share);
void ft8d_debug_symbols(const ft8d_iq_t *iq, float hz, float t0, uint8_t *tone, float *share) {
    coh_t *c = coh_new(iq, false);
    if (!c) return;
    coh_downsample(c, hz - iq->f_mid_hz);
    int i0 = (int)lroundf(t0 * DS_FS), bi = i0, bd = NDF / 2;
    coh_sync(c, i0, &bi, &bd);
    for (int s = 0; s < FT8_NN; s++) {
        float best = -1, tot = 0;
        for (int k = 0; k < 8; k++) {
            float zr, zi;
            sym_dft(c, bi + s * SPS, bd, k, &zr, &zi);
            float p = zr * zr + zi * zi;
            tot += p;
            if (p > best) { best = p; tone[s] = (uint8_t)k; }
        }
        share[s] = tot > 0 ? best / tot : 0;
    }
    coh_delete(c);
}
