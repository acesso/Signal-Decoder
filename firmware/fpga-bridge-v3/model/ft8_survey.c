// Phase A survey (doc/plans/bridge-v3/PLAN.md): every FT8 (or FT4) signal in a
// raw I/Q recording from scripts/iq-record.ts, decoded with ft8_lib.
//
// The span is cut into overlapping channels: each one a 6 kHz slice shifted
// to 0..6 kHz, filtered, decimated to 12 kHz and demodulated as USB, then
// decoded the way ft8_lib's own decode_ft8 does (200..5800 Hz of each
// channel; neighbours overlap by 600 Hz). A message decoded in two channels
// counts once. This is the reference count the FPGA pipeline has to match,
// and the straight-channel baseline for the channelizer model.
//
// Before the channels, the I/Q gets what the web app does to it
// (src/lib/cat/useIQBridge.ts): the bridge's swap/negate correction and DC
// removal. The blind gain/phase balance (Q' = (Q/g - I sinφ) / cosφ from the
// moments E[I²], E[Q²], E[IQ], per window) is opt-in there and here
// (--balance): on this front end Q sits 25-40 dB below I across the band, and
// scaling Q up to I's level costs decodes (12 against 17 on the first
// recording). The per-window line prints the measured gain and phase anyway.
// A signal's mirror on the other side of the LO is spectrally inverted, so
// it never decodes as FT8; it only adds to what is really there.
//
// Usage: ft8_survey <rec.wav> [--dial Hz] [--correction none|swap|negateI|negateQ]
//                   [--balance] [--ft4] [--windows N]
// The recording should start on a window boundary (iq-record.ts --align 15).
// Output: one line per decode (window, offset from the LO, dial + offset,
// time, score, message), then a table per window.
#define _DEFAULT_SOURCE  // M_PI
#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <common/monitor.h>
#include <ft8/decode.h>
#include <ft8/message.h>

#define CH_RATE      12000
#define CH_DECIM     8           // 96 kHz to 12 kHz
#define CH_SPAN      6000        // each channel: base .. base + 6 kHz of the span
#define CH_F_MIN     200
#define CH_F_MAX     5800
#define CH_STEP      5000        // 600 Hz overlap between neighbours
#define LPF_TAPS     801
#define MAX_CAND     140
#define LDPC_ITER    25
#define MIN_SCORE    10
#define MAX_DECODES  2000

// ── ft8_lib's callsign hash table (as in its demo/decode_ft8.c) ────────────
#define HT_SIZE 256
static struct { char callsign[12]; uint32_t hash; } ht[HT_SIZE];

static void ht_add(const char *callsign, uint32_t hash) {
    int i = (((hash >> 12) & 0x3FFu) * 23) % HT_SIZE;
    while (ht[i].callsign[0]) {
        if ((ht[i].hash & 0x3FFFFFu) == hash && !strcmp(ht[i].callsign, callsign)) { ht[i].hash &= 0x3FFFFFu; return; }
        i = (i + 1) % HT_SIZE;
    }
    strncpy(ht[i].callsign, callsign, 11);
    ht[i].hash = hash;
}

static bool ht_lookup(ftx_callsign_hash_type_t type, uint32_t hash, char *callsign) {
    uint8_t shift = type == FTX_CALLSIGN_HASH_10_BITS ? 12 : type == FTX_CALLSIGN_HASH_12_BITS ? 10 : 0;
    int i = (((hash >> (12 - shift)) & 0x3FFu) * 23) % HT_SIZE;
    while (ht[i].callsign[0]) {
        if (((ht[i].hash & 0x3FFFFFu) >> shift) == hash) { strcpy(callsign, ht[i].callsign); return true; }
        i = (i + 1) % HT_SIZE;
    }
    callsign[0] = '\0';
    return false;
}

static ftx_callsign_hash_interface_t hash_if = { .lookup_hash = ht_lookup, .save_hash = ht_add };

// ── The recording ───────────────────────────────────────────────────────────
static float *s_i, *s_q;
static long s_frames;
static int s_fs;

static int load_wav(const char *path) {
    FILE *f = fopen(path, "rb");
    if (!f) { perror(path); return -1; }
    uint8_t h[44];
    if (fread(h, 1, 44, f) != 44 || memcmp(h, "RIFF", 4) || memcmp(h + 8, "WAVE", 4)) { fprintf(stderr, "%s: not a WAV\n", path); return -1; }
    int ch = h[22] | h[23] << 8, bits = h[34] | h[35] << 8;
    s_fs = (int)(h[24] | h[25] << 8 | h[26] << 16 | (uint32_t)h[27] << 24);
    uint32_t bytes = h[40] | h[41] << 8 | h[42] << 16 | (uint32_t)h[43] << 24;
    if (ch != 2 || bits != 24 || memcmp(h + 36, "data", 4)) { fprintf(stderr, "%s: want the 2-channel 24-bit WAV of iq-record.ts\n", path); return -1; }
    s_frames = bytes / 6;
    uint8_t *raw = malloc(bytes);
    s_i = malloc(s_frames * sizeof(float));
    s_q = malloc(s_frames * sizeof(float));
    if (!raw || !s_i || !s_q || fread(raw, 1, bytes, f) != bytes) { fprintf(stderr, "%s: short read\n", path); return -1; }
    fclose(f);
    for (long n = 0; n < 2 * s_frames; n++) {
        int32_t v = raw[3 * n] | raw[3 * n + 1] << 8 | raw[3 * n + 2] << 16;
        if (v & 0x800000) v -= 0x1000000;
        (n & 1 ? s_q : s_i)[n >> 1] = v / 8388608.0f;
    }
    free(raw);
    return 0;
}

// ── One window: corrections, then the channels ──────────────────────────────
typedef struct { ftx_message_t msg; double offset_hz; float time_s; int score; int channel; } decode_t;

static float *s_lpf;
static int s_win_n;

static void design_lpf(double cutoff_hz) {
    s_lpf = malloc(LPF_TAPS * sizeof(float));
    double sum = 0;
    for (int k = 0; k < LPF_TAPS; k++) {
        double m = k - (LPF_TAPS - 1) / 2.0, x = 2 * M_PI * cutoff_hz / s_fs;
        double sinc = m == 0 ? x / M_PI : sin(x * m) / (M_PI * m);
        double w = 0.42 - 0.5 * cos(2 * M_PI * k / (LPF_TAPS - 1)) + 0.08 * cos(4 * M_PI * k / (LPF_TAPS - 1));  // Blackman
        s_lpf[k] = (float)(sinc * w);
        sum += s_lpf[k];
    }
    for (int k = 0; k < LPF_TAPS; k++) s_lpf[k] /= (float)sum;
}

// USB audio at 12 kHz of the span's [base, base + CH_SPAN] Hz: shift its
// middle to 0 Hz, low-pass ±CH_SPAN/2, keep every CH_DECIM-th sample, shift
// back up by CH_SPAN/2 and take the real part.
static void channel_audio(const float *wi, const float *wq, double base, float *audio, int out_n) {
    const double fmid = base + CH_SPAN / 2.0;
    float *mi = malloc(s_win_n * sizeof(float)), *mq = malloc(s_win_n * sizeof(float));
    for (int n = 0; n < s_win_n; n++) {
        double ph = -2 * M_PI * fmid * n / s_fs;
        float c = (float)cos(ph), s = (float)sin(ph);
        mi[n] = wi[n] * c - wq[n] * s;
        mq[n] = wi[n] * s + wq[n] * c;
    }
    for (int k = 0; k < out_n; k++) {
        long n0 = (long)k * CH_DECIM;
        float ai = 0, aq = 0;
        for (int t = 0; t < LPF_TAPS; t++) {
            long n = n0 - t + LPF_TAPS / 2;
            if (n < 0 || n >= s_win_n) continue;
            ai += s_lpf[t] * mi[n];
            aq += s_lpf[t] * mq[n];
        }
        double ph = 2 * M_PI * (CH_SPAN / 2.0) * k / CH_RATE;
        audio[k] = 2.0f * (float)(ai * cos(ph) - aq * sin(ph));
    }
    free(mi);
    free(mq);
}

static monitor_t mon;  // one for every channel: monitor_reset() between them

static int decode_channel(const float *audio, int n, double base, int ch, decode_t *out, int max_out) {
    monitor_reset(&mon);
    for (int pos = 0; pos + mon.block_size <= n; pos += mon.block_size) monitor_process(&mon, audio + pos);
    ftx_candidate_t cand[MAX_CAND];
    int nc = ftx_find_candidates(&mon.wf, MAX_CAND, cand, MIN_SCORE);
    int found = 0;
    for (int c = 0; c < nc && found < max_out; c++) {
        ftx_message_t msg;
        ftx_decode_status_t st;
        if (!ftx_decode_candidate(&mon.wf, &cand[c], LDPC_ITER, &msg, &st)) continue;
        bool dup = false;
        for (int d = 0; d < found && !dup; d++) dup = out[d].msg.hash == msg.hash && !memcmp(out[d].msg.payload, msg.payload, sizeof(msg.payload));
        if (dup) continue;
        float f = (mon.min_bin + cand[c].freq_offset + (float)cand[c].freq_sub / mon.wf.freq_osr) / mon.symbol_period;
        out[found++] = (decode_t){ .msg = msg, .offset_hz = base + f, .score = cand[c].score, .channel = ch,
                                   .time_s = (cand[c].time_offset + (float)cand[c].time_sub / mon.wf.time_osr) * mon.symbol_period };
    }
    return found;
}

int main(int argc, char **argv) {
    const char *path = NULL, *corr = "none";
    double dial = 0;
    bool balance = false;
    ftx_protocol_t proto = FTX_PROTOCOL_FT8;
    int max_windows = 1000;
    for (int a = 1; a < argc; a++) {
        if (!strcmp(argv[a], "--dial") && a + 1 < argc) dial = atof(argv[++a]);
        else if (!strcmp(argv[a], "--correction") && a + 1 < argc) corr = argv[++a];
        else if (!strcmp(argv[a], "--balance")) balance = true;
        else if (!strcmp(argv[a], "--ft4")) proto = FTX_PROTOCOL_FT4;
        else if (!strcmp(argv[a], "--windows") && a + 1 < argc) max_windows = atoi(argv[++a]);
        else path = argv[a];
    }
    if (!path || load_wav(path)) {
        fprintf(stderr, "usage: ft8_survey <rec.wav> [--dial Hz] [--correction none|swap|negateI|negateQ] [--balance] [--ft4] [--windows N]\n");
        return 1;
    }
    if (s_fs != CH_RATE * CH_DECIM) { fprintf(stderr, "want a %d Hz recording, got %d\n", CH_RATE * CH_DECIM, s_fs); return 1; }
    if (!strcmp(corr, "swap")) { float *t = s_i; s_i = s_q; s_q = t; }
    else if (!strcmp(corr, "negateI")) for (long n = 0; n < s_frames; n++) s_i[n] = -s_i[n];
    else if (!strcmp(corr, "negateQ")) for (long n = 0; n < s_frames; n++) s_q[n] = -s_q[n];

    const double period = proto == FTX_PROTOCOL_FT4 ? 7.5 : 15.0;
    const double listen = proto == FTX_PROTOCOL_FT4 ? 7.0 : 14.6;   // as ft8_lib's demo: slightly less than the slot
    s_win_n = (int)(listen * s_fs);
    const int out_n = s_win_n / CH_DECIM;
    design_lpf(CH_SPAN / 2.0 - 200);
    monitor_config_t cfg = { .f_min = CH_F_MIN, .f_max = CH_F_MAX, .sample_rate = CH_RATE, .time_osr = 2, .freq_osr = 2, .protocol = proto };
    FILE *keep = stderr;
    stderr = fopen("/dev/null", "w");  // monitor_init() prints its FFT sizes
    monitor_init(&mon, &cfg);
    fclose(stderr);
    stderr = keep;
    int windows = (int)(s_frames / (long)(period * s_fs));
    if (windows > max_windows) windows = max_windows;
    const int n_ch = (int)((s_fs - CH_SPAN) / CH_STEP) + 1;  // bases from -fs/2
    float *wi = malloc(s_win_n * sizeof(float)), *wq = malloc(s_win_n * sizeof(float)), *audio = malloc(out_n * sizeof(float));
    decode_t *dec = malloc(MAX_DECODES * sizeof(decode_t));
    printf("# %s: %.1f s at %d Hz, %d %s windows, %d channels of %d Hz, correction %s, balance %s\n", path,
           (double)s_frames / s_fs, s_fs, windows, proto == FTX_PROTOCOL_FT4 ? "FT4" : "FT8", n_ch, CH_SPAN, corr, balance ? "on" : "off");
    int total = 0;
    for (int w = 0; w < windows; w++) {
        long start = (long)(w * period * s_fs);
        if (start + s_win_n > s_frames) break;
        double mi = 0, mq = 0;
        for (int n = 0; n < s_win_n; n++) { mi += s_i[start + n]; mq += s_q[start + n]; }
        mi /= s_win_n; mq /= s_win_n;
        double ii = 0, qq = 0, iq = 0;
        for (int n = 0; n < s_win_n; n++) {
            wi[n] = (float)(s_i[start + n] - mi);
            wq[n] = (float)(s_q[start + n] - mq);
            ii += (double)wi[n] * wi[n]; qq += (double)wq[n] * wq[n]; iq += (double)wi[n] * wq[n];
        }
        double g = sqrt(qq / ii), sphi = iq / sqrt(ii * qq);
        if (sphi > 0.99) sphi = 0.99;
        if (sphi < -0.99) sphi = -0.99;
        if (balance && g > 0.001 && isfinite(g)) {
            double cphi = sqrt(1 - sphi * sphi);
            for (int n = 0; n < s_win_n; n++) wq[n] = (float)((wq[n] / g - wi[n] * sphi) / cphi);
        }
        printf("# window %d: I %.1f dBFS rms, Q %.1f dBFS rms (gain Q/I %.4f = %.1f dB), phase error %.2f deg\n", w,
               10 * log10(ii / s_win_n), 10 * log10(qq / s_win_n), g, 20 * log10(g), asin(sphi) * 180 / M_PI);

        int nd = 0, per_ch[64] = { 0 };
        for (int c = 0; c < n_ch; c++) {
            double base = -s_fs / 2.0 + (double)c * CH_STEP;
            channel_audio(wi, wq, base, audio, out_n);
            decode_t tmp[200];
            int got = decode_channel(audio, out_n, base, c, tmp, 200);
            for (int k = 0; k < got && nd < MAX_DECODES; k++) {
                bool dup = false;
                for (int d = 0; d < nd && !dup; d++) dup = dec[d].msg.hash == tmp[k].msg.hash && !memcmp(dec[d].msg.payload, tmp[k].msg.payload, sizeof(tmp[k].msg.payload));
                if (!dup) { dec[nd++] = tmp[k]; per_ch[c]++; }
            }
        }
        for (int d = 0; d < nd; d++) {
            char text[FTX_MAX_MESSAGE_LENGTH];
            ftx_message_offsets_t offs;
            if (ftx_message_decode(&dec[d].msg, &hash_if, text, &offs) != FTX_MESSAGE_RC_OK) snprintf(text, sizeof(text), "(unpack error)");
            // a mirror: the same message near the opposite offset (an image, not a second station)
            bool mirror = false;
            for (int e = 0; e < nd && !mirror; e++)
                mirror = e != d && fabs(dec[e].offset_hz + dec[d].offset_hz) < 20 && dec[e].score > dec[d].score;
            printf("%3d %+8.1f %11.0f %+5.2f %3d  %s%s\n", w, dec[d].offset_hz, dial ? dial + dec[d].offset_hz : 0.0,
                   dec[d].time_s, dec[d].score, text, mirror ? "   [image?]" : "");
        }
        printf("# window %d: %d decodes; per channel:", w, nd);
        for (int c = 0; c < n_ch; c++) printf(" %d", per_ch[c]);
        printf("\n");
        fflush(stdout);
        total += nd;
    }
    printf("# total %d decodes in %d windows\n", total, windows);
    return 0;
}
