// The S3's CW, RTTY and PSK decoders on a slot's complex I/Q (sdec.h).
#include "sdec.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define AFC_N     512                // the AFC's spectra: 5.9 Hz bins at 3 kHz
#define AFC_EVERY 1.0f               // seconds between AFC decisions
#define BOX_MAX   512                // the longest boxcar (RTTY's bit at 6 kHz and 45 Bd: 132)
#define PSK_MAX   512                // PSK's longest symbol filter (BPSK31 at 12 kHz: 384)
#define TWO_PI    6.283185307f

// ── tables: the web app's (src/lib/psk/varicode.ts, src/lib/cw/morse-table.ts, src/lib/rtty/baudot.ts) ──
static const char *const VARICODE[128] = {
    "1010101011", "1011011011", "1011101101", "1101110111", "1011101011", "1101011111", "1011101111", "1011111101",
    "1011111111", "11101111", "11101", "1101101111", "1011011101", "11111", "1101110101", "1110101011",
    "1011110111", "1011110101", "1110101101", "1110101111", "1101011011", "1101101011", "1101101101", "1101010111",
    "1101111011", "1101111101", "1110110111", "1101010101", "1101011101", "1110111011", "1011111011", "1101111111",
    "1", "111111111", "101011111", "111110101", "111011011", "1011010101", "1010111011", "101111111",
    "11111011", "11110111", "101101111", "111011111", "1110101", "110101", "1010111", "110101111",
    "10110111", "10111101", "11101101", "11111111", "101110111", "101011011", "101101011", "110101101",
    "110101011", "110110111", "11110101", "110111101", "111101101", "1010101", "111010111", "1010101111",
    "1010111101", "1111101", "11101011", "10101101", "10110101", "1110111", "11011011", "11111101",
    "101010101", "1111111", "111111101", "101111101", "11010111", "10111011", "11011101", "10101011",
    "11010101", "111011101", "10101111", "1101111", "1101101", "101010111", "110110101", "101011101",
    "101110101", "101111011", "1010101101", "111110111", "111101111", "111111011", "1010111111", "101101101",
    "1011011111", "1011", "1011111", "101111", "101101", "11", "111101", "1011011",
    "101011", "1101", "111101011", "10111111", "11011", "111011", "1111", "111",
    "111111", "110111111", "10101", "10111", "101", "110111", "1111011", "1101011",
    "11011111", "1011101", "111010101", "1010110111", "110111011", "1010110101", "1011010111", "1110110101",
};
static const struct { const char *code; char ch; } MORSE[] = {
    { ".-", 'A' }, { "-...", 'B' }, { "-.-.", 'C' }, { "-..", 'D' }, { ".", 'E' }, { "..-.", 'F' },
    { "--.", 'G' }, { "....", 'H' }, { "..", 'I' }, { ".---", 'J' }, { "-.-", 'K' }, { ".-..", 'L' },
    { "--", 'M' }, { "-.", 'N' }, { "---", 'O' }, { ".--.", 'P' }, { "--.-", 'Q' }, { ".-.", 'R' },
    { "...", 'S' }, { "-", 'T' }, { "..-", 'U' }, { "...-", 'V' }, { ".--", 'W' }, { "-..-", 'X' },
    { "-.--", 'Y' }, { "--..", 'Z' }, { ".----", '1' }, { "..---", '2' }, { "...--", '3' }, { "....-", '4' },
    { ".....", '5' }, { "-....", '6' }, { "--...", '7' }, { "---..", '8' }, { "----.", '9' }, { "-----", '0' },
    { ".-.-.-", '.' }, { "--..--", ',' }, { "..--..", '?' }, { ".----.", '\'' }, { "-.-.--", '!' }, { "-..-.", '/' },
    { "-.--.", '(' }, { "-.--.-", ')' }, { ".-...", '&' }, { "---...", ':' }, { "-.-.-.", ';' }, { "-...-", '=' },
    { ".-.-.", '+' }, { "-....-", '-' }, { "..--.-", '_' }, { ".-..-.", '"' }, { "...-..-", '$' }, { ".--.-.", '@' },
};
static const char LTRS[32] = { 0, 'E', '\n', 'A', ' ', 'S', 'I', 'U', '\r', 'D', 'R', 'J', 'N', 'F', 'C', 'K',
                               'T', 'Z', 'L', 'W', 'H', 'Y', 'P', 'Q', 'O', 'B', 'G', 0, 'M', 'X', 'V', 0 };
static const char FIGS[32] = { 0, '3', '\n', '-', ' ', '\'', '8', '7', '\r', 0, '4', 0, ',', '!', ':', '(',
                               '5', '"', ')', '2', '#', '6', '0', '1', '9', '?', '&', 0, '.', '/', '=', 0 };

typedef struct { float re, im; } cpx;

static float *s_scr;                 // the AFC's scratch (3 x AFC_N), shared: every decoder runs in the slots' task

struct sdec {
    sdec_mode_t mode;
    bool failed;                     // a buffer could not be had
    float rate;
    sdec_opts_t o;
    // the AFC
    float *afc_buf;                  // AFC_N complex samples (re, im)
    float *psd;                      // AFC_N, averaged
    int afc_fill, afc_n;
    float afc_t;                     // seconds since the last decision
    bool lock;
    float centre;                    // where it listens (offset from the slot's centre, Hz)
    float comb[2];
    int ncomb;
    // CW
    float cw_ph;
    cpx *box; int box_len, box_pos; cpx box_sum;
    int tick_n, tick_k;              // samples a tick (2 ms), and the count
    float env_hi, env_lo;
    bool key;
    int mark_ticks, space_ticks;
    float dot_ms;
    char code[10]; int code_len;
    bool word_done;
    // RTTY
    float ph_m, ph_s;
    cpx *bm, *bs; int bit_len, bpos; cpx sm, ss;
    float bit_t;                     // samples a bit
    int uart;                        // 0 idle, 1 start seen, 2 data, 3 wait for mark
    float t_next, t;                 // the next sampling time, the sample clock
    int nbits, bits;
    bool figs;
    float q_rtty;
    // PSK
    float psk_ph, psk_freq;
    float *taps, *hr, *hi_, *amp; int sps, hp, pos, best;
    float prev_r, prev_i, qr, qi, q;
    int last_bit;
    char vcode[16]; int vlen;
};

// ── a small radix-2 FFT (the AFC's) ──
static void fft(float *re, float *im, int n) {
    for (int i = 1, j = 0; i < n; i++) {
        int bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) { float t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (int len = 2; len <= n; len <<= 1) {
        float a = -TWO_PI / (float)len, wr = cosf(a), wi = sinf(a);
        for (int i = 0; i < n; i += len) {
            float cr = 1, ci = 0;
            for (int k = 0; k < len / 2; k++) {
                int p = i + k, q = p + len / 2;
                float tr = re[q] * cr - im[q] * ci, ti = re[q] * ci + im[q] * cr;
                re[q] = re[p] - tr; im[q] = im[p] - ti; re[p] += tr; im[p] += ti;
                float nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
            }
        }
    }
}

static int cmpf(const void *a, const void *b) { float x = *(const float *)a, y = *(const float *)b; return x < y ? -1 : x > y; }

static float psd_at(const sdec_t *d, float f) {               // power at offset f (linear between bins)
    float b = f / (d->rate / AFC_N);
    if (b < -AFC_N / 2 || b > AFC_N / 2 - 1) return 0;
    if (b < 0) b += AFC_N;
    int k = (int)b;
    float u = b - (float)k;
    return d->psd[k] * (1 - u) + d->psd[(k + 1) % AFC_N] * u;
}

static void psk_restart(sdec_t *d);

// the comb of the mode's tones with the most power inside [lo, hi]; moves the centre onto it
static void afc_decide(sdec_t *d, float lo, float hi) {
    float bw = d->rate / AFC_N, *vals = s_scr + 2 * AFC_N;
    float k = d->mode == SDEC_PSK ? 2 : 1;                    // PSK: the squared signal's line, at twice the carrier
    int nv = 0;
    for (float f = lo; f <= hi && nv < AFC_N; f += bw / k) vals[nv++] = psd_at(d, k * f);
    if (nv < 3) return;
    qsort(vals, (size_t)nv, sizeof *vals, cmpf);
    float floor_ = vals[nv / 2] > 1e-20f ? vals[nv / 2] : 1e-20f;
    float a = lo - d->comb[0], b = hi - d->comb[d->ncomb - 1];
    if (a > b) { float t = a; a = b; b = t; }
    float best = 0, bf = d->centre;
    for (float f = a; f <= b; f += 0.5f) {
        float s = 0;
        for (int i = 0; i < d->ncomb; i++) s += psd_at(d, k * (f + d->comb[i]));
        if (s > best) { best = s; bf = f; }
    }
    bool found = best > 4 * floor_ * (float)d->ncomb;        // 6 dB over the floor
    if (d->mode == SDEC_PSK) {
        // PSK holds its carrier itself; the squared line only moves it when they disagree by more than a
        // quarter of the baud: a carrier half the baud off turns each symbol by 180 degrees and reads as
        // locked (and as nonsense)
        d->lock = d->q > 0.35f;
        if (found && fabsf(bf - d->psk_freq) > d->o.baud / 4) { d->centre = bf; psk_restart(d); }
        return;
    }
    bool had = d->lock;
    d->lock = found;
    if (!found) return;
    if (had && d->mode == SDEC_CW && fabsf(bf - d->centre) < (float)d->o.bw_hz / 8) return;   // a steady tone stays put
    d->centre = bf;
}

static void afc_push(sdec_t *d, float re, float im, float lo, float hi) {
    if (d->mode == SDEC_PSK) { float r2 = re * re - im * im; im = 2 * re * im; re = r2; }   // BPSK squared: the data gone
    d->afc_buf[2 * d->afc_fill] = re; d->afc_buf[2 * d->afc_fill + 1] = im;
    if (++d->afc_fill == AFC_N) {
        d->afc_fill = 0;
        float *r = s_scr, *m = s_scr + AFC_N;
        for (int k = 0; k < AFC_N; k++) {
            float w = 0.5f - 0.5f * cosf(TWO_PI * (float)k / AFC_N);
            r[k] = d->afc_buf[2 * k] * w; m[k] = d->afc_buf[2 * k + 1] * w;
        }
        fft(r, m, AFC_N);
        for (int k = 0; k < AFC_N; k++) d->psd[k] = d->psd[k] * 0.8f + (r[k] * r[k] + m[k] * m[k]) * 0.2f;
        d->afc_n++;
    }
    d->afc_t += 1.0f / d->rate;
    if (d->afc_n >= 3 && d->afc_t >= AFC_EVERY) { d->afc_t = 0; afc_decide(d, lo, hi); }
}

static int put(char *out, int n, int max, char c) {
    if (n < max && ((c >= 32 && c < 127) || c == '\n')) out[n++] = c;
    return n;
}

// ── CW: the tone's envelope, a threshold between its level and the noise's, Morse timing ──
static int cw_char(sdec_t *d, char *out, int n, int max) {
    if (!d->code_len) return n;
    d->code[d->code_len] = 0;
    char c = '?';
    for (size_t i = 0; i < sizeof MORSE / sizeof *MORSE; i++) if (!strcmp(MORSE[i].code, d->code)) c = MORSE[i].ch;
    d->code_len = 0;
    d->word_done = false;
    return put(out, n, max, c);
}
static int cw_tick(sdec_t *d, float e, char *out, int n, int max) {
    // the levels: the signal's (a fast rise, a slow fall) and the noise's (a fast fall, a slow rise)
    if (e > d->env_hi) d->env_hi += 0.3f * (e - d->env_hi); else d->env_hi += 0.002f * (e - d->env_hi);
    if (e < d->env_lo) d->env_lo += 0.3f * (e - d->env_lo); else d->env_lo += 0.0005f * (e - d->env_lo);
    if (d->env_lo < 1e-3f) d->env_lo = 1e-3f;
    bool sig = d->env_hi > 3 * d->env_lo;                    // ~10 dB over the noise
    float th_on = d->env_lo + 0.55f * (d->env_hi - d->env_lo), th_off = d->env_lo + 0.4f * (d->env_hi - d->env_lo);
    bool k = sig && (d->key ? e > th_off : e > th_on);
    const float tick_ms = 2.0f;
    if (k) {
        if (!d->key) {                                        // a mark starts: the space before it ends
            d->key = true;
            float sp = (float)d->space_ticks * tick_ms;       // a gap inside a character is one dot: the speed from it
            if (d->code_len && sp > d->dot_ms * 0.3f && sp < 2 * d->dot_ms) {
                d->dot_ms += 0.15f * (sp - d->dot_ms);
                if (d->dot_ms < 20) d->dot_ms = 20;
            }
            d->space_ticks = 0;
        }
        d->mark_ticks++;
    } else {
        if (d->key) {                                         // a mark ends: a dot or a dash
            d->key = false;
            float m = (float)d->mark_ticks * tick_ms;
            d->mark_ticks = 0;
            if (m < d->dot_ms * 0.3f) return n;               // a click
            bool dash = m > 2 * d->dot_ms;
            float est = dash ? m / 3 : m;
            d->dot_ms += 0.15f * (est - d->dot_ms);
            if (d->dot_ms < 20) d->dot_ms = 20;               // 60 WPM
            if (d->dot_ms > 240) d->dot_ms = 240;             // 5 WPM
            if (d->code_len < (int)sizeof d->code - 1) d->code[d->code_len++] = dash ? '-' : '.';
        }
        d->space_ticks++;
        float s = (float)d->space_ticks * tick_ms;
        if (d->code_len && s > 2.5f * d->dot_ms) n = cw_char(d, out, n, max);
        if (!d->code_len && !d->word_done && s > 6 * d->dot_ms) { d->word_done = true; n = put(out, n, max, ' '); }
    }
    return n;
}
static int cw_push(sdec_t *d, float re, float im, char *out, int n, int max) {
    float c = cosf(d->cw_ph), s = sinf(d->cw_ph);
    d->cw_ph -= TWO_PI * d->centre / d->rate;
    if (d->cw_ph < -TWO_PI) d->cw_ph += TWO_PI; else if (d->cw_ph > TWO_PI) d->cw_ph -= TWO_PI;
    cpx z = { re * c - im * s, re * s + im * c };
    cpx *old = &d->box[d->box_pos];
    d->box_sum.re += z.re - old->re; d->box_sum.im += z.im - old->im;
    *old = z;
    d->box_pos = (d->box_pos + 1) % d->box_len;
    if (++d->tick_k < d->tick_n) return n;
    d->tick_k = 0;
    return cw_tick(d, sqrtf(d->box_sum.re * d->box_sum.re + d->box_sum.im * d->box_sum.im) / (float)d->box_len, out, n, max);
}

// ── RTTY: mark and space energies over a bit, the start bit's edge, 5 bits, Baudot ──
static int rtty_push(sdec_t *d, float re, float im, char *out, int n, int max) {
    float half = d->o.shift / 2, fm = d->o.reverse ? d->centre + half : d->centre - half, fs = d->o.reverse ? d->centre - half : d->centre + half;
    float cm = cosf(d->ph_m), sm = sinf(d->ph_m), cs = cosf(d->ph_s), ss = sinf(d->ph_s);
    d->ph_m -= TWO_PI * fm / d->rate; d->ph_s -= TWO_PI * fs / d->rate;
    if (d->ph_m < -TWO_PI) d->ph_m += TWO_PI; else if (d->ph_m > TWO_PI) d->ph_m -= TWO_PI;
    if (d->ph_s < -TWO_PI) d->ph_s += TWO_PI; else if (d->ph_s > TWO_PI) d->ph_s -= TWO_PI;
    cpx zm = { re * cm - im * sm, re * sm + im * cm }, zs = { re * cs - im * ss, re * ss + im * cs };
    cpx *om = &d->bm[d->bpos], *os = &d->bs[d->bpos];
    d->sm.re += zm.re - om->re; d->sm.im += zm.im - om->im; *om = zm;
    d->ss.re += zs.re - os->re; d->ss.im += zs.im - os->im; *os = zs;
    d->bpos = (d->bpos + 1) % d->bit_len;
    float pm = d->sm.re * d->sm.re + d->sm.im * d->sm.im, ps = d->ss.re * d->ss.re + d->ss.im * d->ss.im;
    float v = (pm - ps) / (pm + ps + 1e-9f);                  // +1 mark, -1 space
    d->t += 1;
    switch (d->uart) {
    case 0:                                                   // idle (mark): a space starts a character
        if (v < 0) { d->uart = 1; d->t_next = d->t + d->bit_t / 2; }
        break;
    case 1:                                                   // the start bit's middle
        if (d->t >= d->t_next) {
            if (v < 0) { d->uart = 2; d->nbits = 0; d->bits = 0; d->t_next += d->bit_t; }
            else d->uart = 0;
        }
        break;
    case 2:                                                   // five data bits, LSB first; then the stop bit
        if (d->t >= d->t_next) {
            d->q_rtty += 0.02f * (fabsf(v) - d->q_rtty);
            if (d->nbits < 5) { if (v > 0) d->bits |= 1 << d->nbits; d->nbits++; d->t_next += d->bit_t; break; }
            if (v <= 0) { d->uart = 3; break; }               // no stop bit: out of step, wait for a mark
            d->uart = 0;
            if (!d->lock) break;
            int b = d->bits;
            if (b == 31) d->figs = false;
            else if (b == 27) d->figs = true;
            else {
                char c = d->figs ? FIGS[b] : LTRS[b];
                if (c == ' ') d->figs = false;                // unshift on space
                if (c && c != '\r') n = put(out, n, max, c);
            }
        }
        break;
    default:
        if (v > 0.3f) d->uart = 0;
    }
    return n;
}

// ── PSK: a one-symbol Hann filter, the sampling point at the envelope's peak, Varicode ──
static void psk_restart(sdec_t *d) {
    d->psk_freq = d->centre;
    d->qr = d->qi = d->q = 0;
    d->vlen = 0;
}
static int psk_symbol(sdec_t *d, float zr, float zi, char *out, int n, int max) {
    float dr = zr * d->prev_r + zi * d->prev_i, di = zi * d->prev_r - zr * d->prev_i;   // z * conj(prev)
    d->prev_r = zr; d->prev_i = zi;
    float mag = dr * dr + di * di;
    if (mag < 1e-30f) return n;
    float sr = (dr * dr - di * di) / mag, si = 2 * dr * di / mag;   // (d/|d|)^2: the data gone
    d->qr += 0.05f * (sr - d->qr); d->qi += 0.05f * (si - d->qi);
    d->q = sqrtf(d->qr * d->qr + d->qi * d->qi);
    if (d->q > 0.2f) {
        float err = atan2f(si, sr) / 2 * d->o.baud / TWO_PI;      // Hz
        float r = d->o.baud * 2 > 20 ? d->o.baud * 2 : 20;
        d->psk_freq += 0.08f * err;
        if (d->psk_freq > d->centre + r) d->psk_freq = d->centre + r;
        if (d->psk_freq < d->centre - r) d->psk_freq = d->centre - r;
    }
    int bit = dr > 0 ? 1 : 0;                                   // no change: 1; a reversal: 0
    if (bit == 0 && d->last_bit == 0) {                         // "00": a character ends
        if (d->vlen > 0 && d->q > 0.35f) {
            d->vcode[d->vlen] = 0;
            for (int i = 0; i < 128; i++) if (!strcmp(VARICODE[i], d->vcode)) { n = put(out, n, max, (char)i); break; }
        }
        d->vlen = 0;
    } else if (!(bit == 0 && d->vlen == 0)) {
        if (d->last_bit == 0 && bit == 1 && d->vlen > 0) d->vcode[d->vlen++] = '0';   // the 0 held back
        if (bit == 1) { if (d->vlen < 14) d->vcode[d->vlen++] = '1'; else d->vlen = 0; }
    }
    d->last_bit = bit;
    return n;
}
static int psk_push(sdec_t *d, float re, float im, char *out, int n, int max) {
    float c = cosf(d->psk_ph), s = sinf(d->psk_ph);
    d->psk_ph -= TWO_PI * d->psk_freq / d->rate;
    if (d->psk_ph < -TWO_PI) d->psk_ph += TWO_PI; else if (d->psk_ph > TWO_PI) d->psk_ph -= TWO_PI;
    int L = d->sps;
    d->hp = (d->hp + 1) % L;
    d->hr[d->hp] = re * c - im * s;
    d->hi_[d->hp] = re * s + im * c;
    float zr = 0, zi = 0;
    for (int k = 0, p = d->hp; k < L; k++, p = p ? p - 1 : L - 1) { zr += d->taps[k] * d->hr[p]; zi += d->taps[k] * d->hi_[p]; }
    float m = sqrtf(zr * zr + zi * zi);
    d->amp[d->pos] += 0.02f * (m - d->amp[d->pos]);
    if (d->pos == d->best) n = psk_symbol(d, zr, zi, out, n, max);
    if (++d->pos == L) {
        d->pos = 0;
        int b = d->best;                                          // the sampling point toward the envelope's peak
        for (int k = 0; k < L; k++) if (d->amp[k] > d->amp[b] * 1.05f) b = k;
        if (b != d->best) {
            int diff = ((b - d->best + L + L / 2) % L) - L / 2;
            d->best = (d->best + (diff > 0 ? 1 : L - 1)) % L;
        }
    }
    return n;
}

// ── the API ──
static sdec_t *sdec_alloc(sdec_mode_t mode, float rate, const sdec_opts_t *o, void *(*alloc)(size_t));
sdec_t *sdec_new(sdec_mode_t mode, float rate, const sdec_opts_t *o, void *(*alloc)(size_t), void (*fr)(void *)) {
    sdec_t *d = sdec_alloc(mode, rate, o, alloc);
    if (!d || d->failed) { if (d) sdec_free(d, fr); return NULL; }
    return d;
}

static sdec_t *sdec_alloc(sdec_mode_t mode, float rate, const sdec_opts_t *o, void *(*alloc)(size_t)) {
    sdec_t *d = alloc(sizeof *d);
    if (!d) return NULL;
    memset(d, 0, sizeof *d);
    d->mode = mode; d->rate = rate; d->o = *o;
    if (!s_scr && !(s_scr = alloc(sizeof(float) * 3 * AFC_N))) { d->failed = true; return d; }   // kept for the next decoders
    d->afc_buf = alloc(sizeof(float) * 2 * AFC_N);
    d->psd = alloc(sizeof(float) * AFC_N);
    if (!d->afc_buf || !d->psd) { d->failed = true; return d; }
    memset(d->psd, 0, sizeof(float) * AFC_N);
    if (mode == SDEC_CW) {
        d->ncomb = 1; d->comb[0] = 0;
        int bw = o->bw_hz > 0 ? o->bw_hz : 100;
        d->box_len = (int)lroundf(rate / (float)bw);
        if (d->box_len < 4) d->box_len = 4;
        if (d->box_len > BOX_MAX) d->box_len = BOX_MAX;
        d->box = alloc(sizeof(cpx) * (size_t)d->box_len);
        if (!d->box) { d->failed = true; return d; }
        memset(d->box, 0, sizeof(cpx) * (size_t)d->box_len);
        d->tick_n = (int)lroundf(rate * 0.002f);
        d->dot_ms = 1200.0f / (float)(o->wpm > 0 ? o->wpm : 20);
        d->env_lo = d->env_hi = 1e-3f;
        d->word_done = true;
    } else if (mode == SDEC_RTTY) {
        d->ncomb = 2; d->comb[0] = -o->shift / 2; d->comb[1] = o->shift / 2;
        d->bit_t = rate / o->baud;
        d->bit_len = (int)lroundf(d->bit_t);
        if (d->bit_len > BOX_MAX) d->bit_len = BOX_MAX;
        size_t nb = sizeof(cpx) * (size_t)d->bit_len;
        d->bm = alloc(nb); d->bs = alloc(nb);
        if (!d->bm || !d->bs) { d->failed = true; return d; }
        memset(d->bm, 0, nb); memset(d->bs, 0, nb);
    } else {
        d->ncomb = 1; d->comb[0] = 0;                         // on the squared signal (afc_push)
        d->sps = (int)lroundf(rate / o->baud);
        if (d->sps < 4) d->sps = 4;
        if (d->sps > PSK_MAX) d->sps = PSK_MAX;
        size_t nb = sizeof(float) * (size_t)d->sps;
        d->taps = alloc(nb); d->hr = alloc(nb); d->hi_ = alloc(nb); d->amp = alloc(nb);
        if (!d->taps || !d->hr || !d->hi_ || !d->amp) { d->failed = true; return d; }
        float sum = 0;
        for (int i = 0; i < d->sps; i++) { d->taps[i] = 0.5f - 0.5f * cosf(TWO_PI * ((float)i + 0.5f) / (float)d->sps); sum += d->taps[i]; }
        for (int i = 0; i < d->sps; i++) d->taps[i] /= sum;
        memset(d->hr, 0, nb); memset(d->hi_, 0, nb); memset(d->amp, 0, nb);
        d->last_bit = 1;
    }
    return d;
}

void sdec_free(sdec_t *d, void (*fr)(void *)) {
    if (!d) return;
    void *p[] = { d->afc_buf, d->psd, d->box, d->bm, d->bs, d->taps, d->hr, d->hi_, d->amp };
    for (size_t i = 0; i < sizeof p / sizeof *p; i++) if (p[i]) fr(p[i]);
    fr(d);
}

int sdec_push(sdec_t *d, const int16_t *iq, int n, float lo, float hi, char *out, int outmax) {
    int w = 0;
    if (d->centre < lo || d->centre > hi) { d->centre = (lo + hi) / 2; if (d->mode == SDEC_PSK) psk_restart(d); }
    for (int i = 0; i < n; i++) {
        float re = iq[2 * i] * (1.0f / 32768), im = iq[2 * i + 1] * (1.0f / 32768);
        afc_push(d, re, im, lo, hi);
        if (d->mode == SDEC_CW) w = cw_push(d, re, im, out, w, outmax);
        else if (d->mode == SDEC_RTTY) w = rtty_push(d, re, im, out, w, outmax);
        else w = psk_push(d, re, im, out, w, outmax);
    }
    return w;
}

void sdec_stat(const sdec_t *d, sdec_stat_t *st) {
    memset(st, 0, sizeof *st);
    st->lock = d->mode == SDEC_PSK ? d->q > 0.35f : d->lock;
    st->hz = d->mode == SDEC_PSK ? d->psk_freq : d->centre;
    st->quality = d->mode == SDEC_PSK ? d->q : d->mode == SDEC_RTTY ? d->q_rtty : 0;
    st->wpm = d->mode == SDEC_CW ? 1200.0f / d->dot_ms : 0;
}

// a value in the page's options JSON ({"k":"v",...}: flat, short, strings), into buf
static bool opt_str(const char *j, const char *k, char *buf, size_t n) {
    if (!j) return false;
    char key[16];
    snprintf(key, sizeof key, "\"%s\"", k);
    const char *p = strstr(j, key);
    if (!p || !(p = strchr(p + strlen(key), ':'))) return false;
    while (*++p == ' ') { }
    if (*p == '"') p++;
    size_t i = 0;
    while (*p && *p != '"' && *p != ',' && *p != '}' && i + 1 < n) buf[i++] = *p++;
    buf[i] = 0;
    return i > 0;
}

void sdec_opts_parse(sdec_mode_t mode, const char *json, sdec_opts_t *o) {
    char v[16];
    memset(o, 0, sizeof *o);
    o->wpm = 20; o->bw_hz = 100; o->baud = 31.25f; o->shift = 170;
    if (mode == SDEC_CW) {
        if (opt_str(json, "wpm", v, sizeof v) && atoi(v) >= 5 && atoi(v) <= 60) o->wpm = atoi(v);
        if (opt_str(json, "bw", v, sizeof v)) o->bw_hz = v[0] == 'n' ? 50 : v[0] == 'w' ? 200 : 100;
    } else if (mode == SDEC_RTTY) {
        o->baud = 45.45f;
        if (opt_str(json, "mode", v, sizeof v)) {             // "45/170": Bd / shift
            int b = atoi(v);
            const char *s = strchr(v, '/');
            if (b == 50 || b == 75) o->baud = (float)b;
            if (s && atoi(s + 1) >= 100 && atoi(s + 1) <= 1000) o->shift = (float)atoi(s + 1);
        }
        o->reverse = opt_str(json, "rev", v, sizeof v) && v[0] == 'r';
    } else {
        if (opt_str(json, "baud", v, sizeof v)) o->baud = atoi(v) == 63 ? 62.5f : atoi(v) == 125 ? 125.0f : 31.25f;
    }
}
