// The FPGA's FT8 channel (rtl/ft8_chan.v), modelled, against the straight
// audio path, on a raw I/Q recording: per 15 s window, how many messages
// each one decodes with ft8_lib.
//
//   A  audio: the sub-band shifted to USB audio at 12 kHz (as ft8_survey
//      does), ft8_lib's own spectrogram (monitor_process), 200-3000 Hz.
//   B  FPGA: I/Q times e^(-j 2 pi f_nco t) (audio 1600 Hz to 0), CIC3 / 5 to
//      19.2 kHz, the 288-tap FIR / 6 to 3.2 kHz complex, a 1024-point Hann
//      FFT every 256 samples (80 ms, 3.125 Hz bins: ft8_lib's grid), the
//      power in 0.5 dB steps, bins 64..963 (200-3009 Hz of audio) straight
//      into ft8_lib's waterfall. The rows are aligned to the window start.
//
// Both then run the same ftx_find_candidates / ftx_decode_candidate.
//
// Usage: ft8_chan <rec.wav> [--dial-offset Hz (5000)] [--windows N] [--offset dB (0)] [-v]
#define _DEFAULT_SOURCE
#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <common/monitor.h>
#include <fft/kiss_fft.h>
#include <ft8/decode.h>
#include <ft8/message.h>

#include "ft8_fir_taps.h"

#define MAX_CAND  140
#define LDPC_ITER 25
#define MIN_SCORE 10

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
    uint8_t shift = (type == FTX_CALLSIGN_HASH_10_BITS) ? 12 : (type == FTX_CALLSIGN_HASH_12_BITS ? 10 : 0);
    for (int i = 0; i < HT_SIZE; i++)
        if (ht[i].callsign[0] && ((ht[i].hash & 0x3FFFFFu) >> shift) == hash) { strcpy(callsign, ht[i].callsign); return true; }
    callsign[0] = 0;
    return false;
}
static ftx_callsign_hash_interface_t hash_if = { .lookup_hash = ht_lookup, .save_hash = ht_add };

static float *s_i, *s_q;
static long s_frames;
static int s_fs;
static int load_wav(const char *path) {
    FILE *f = fopen(path, "rb");
    if (!f) { perror(path); return -1; }
    uint8_t h[44];
    if (fread(h, 1, 44, f) != 44 || memcmp(h, "RIFF", 4)) return -1;
    s_fs = (int)(h[24] | h[25] << 8 | h[26] << 16 | (uint32_t)h[27] << 24);
    uint32_t bytes = h[40] | h[41] << 8 | h[42] << 16 | (uint32_t)h[43] << 24;
    s_frames = bytes / 6;
    uint8_t *raw = malloc(bytes);
    s_i = malloc(s_frames * sizeof(float));
    s_q = malloc(s_frames * sizeof(float));
    if (fread(raw, 1, bytes, f) != bytes) return -1;
    fclose(f);
    for (long n = 0; n < 2 * s_frames; n++) {
        int32_t v = raw[3 * n] | raw[3 * n + 1] << 8 | raw[3 * n + 2] << 16;
        if (v & 0x800000) v -= 0x1000000;
        (n & 1 ? s_q : s_i)[n >> 1] = v / 8388608.0f;
    }
    free(raw);
    return 0;
}

typedef struct { ftx_message_t msg; float hz, t; int score; } dec_t;

static int decode_wf(monitor_t *mon, dec_t *out, int max_out) {
    ftx_candidate_t cand[MAX_CAND];
    int nc = ftx_find_candidates(&mon->wf, MAX_CAND, cand, MIN_SCORE);
    int found = 0;
    for (int c = 0; c < nc && found < max_out; c++) {
        ftx_message_t msg;
        ftx_decode_status_t st;
        if (!ftx_decode_candidate(&mon->wf, &cand[c], LDPC_ITER, &msg, &st)) continue;
        bool dup = false;
        for (int d = 0; d < found && !dup; d++) dup = out[d].msg.hash == msg.hash && !memcmp(out[d].msg.payload, msg.payload, sizeof(msg.payload));
        if (dup) continue;
        out[found++] = (dec_t){ .msg = msg, .score = cand[c].score,
                                .hz = (mon->min_bin + cand[c].freq_offset + (float)cand[c].freq_sub / mon->wf.freq_osr) / mon->symbol_period,
                                .t = (cand[c].time_offset + (float)cand[c].time_sub / mon->wf.time_osr) * mon->symbol_period };
    }
    return found;
}

// ── A: USB audio at 12 kHz ──
#define LPF_TAPS 801
static float s_lpf[LPF_TAPS];
static void audio_path(long n0, long n, double base, float *audio, int out_n) {
    // [base, base + 6 kHz] of the span to 0..6 kHz, as ft8_survey's channel_audio
    const double fmid = base + 3000.0;
    for (int k = 0; k < out_n; k++) {
        long c0 = n0 + (long)k * 8;
        double ai = 0, aq = 0;
        for (int t = 0; t < LPF_TAPS; t++) {
            long m = c0 - t + LPF_TAPS / 2;
            if (m < 0 || m >= s_frames || m >= n0 + n) continue;
            double ph = -2 * M_PI * fmid * m / s_fs;
            double c = cos(ph), s = sin(ph);
            double xi = s_i[m] * c - s_q[m] * s, xq = s_i[m] * s + s_q[m] * c;
            ai += s_lpf[t] * xi;
            aq += s_lpf[t] * xq;
        }
        double ph = 2 * M_PI * 3000.0 * k / 12000;
        audio[k] = (float)(2.0 * (ai * cos(ph) - aq * sin(ph)));
    }
}

// ── B: the FPGA channel, run over the whole recording once ──
static float *s_ci, *s_cq;   // the 3.2 kHz channel
static long s_cn;
static void fpga_channel(double f_nco) {
    long n_out = s_frames / 30 + 1;
    s_ci = calloc(n_out, sizeof(float));
    s_cq = calloc(n_out, sizeof(float));
    double i1 = 0, i2 = 0, i3 = 0, q1 = 0, q2 = 0, q3 = 0, di1 = 0, di2 = 0, di3 = 0, dq1 = 0, dq2 = 0, dq3 = 0;
    static float li[512], lq[512];  // the FIR's delay line at 19.2 kHz
    int lp = 0, dec6 = 0;
    s_cn = 0;
    for (long n = 0; n < s_frames; n++) {
        double ph = -2 * M_PI * f_nco * n / s_fs;
        double c = cos(ph), s = sin(ph);
        double xi = s_i[n] * c - s_q[n] * s, xq = s_i[n] * s + s_q[n] * c;
        i1 += xi; i2 += i1; i3 += i2;
        q1 += xq; q2 += q1; q3 += q2;
        if (n % 5 != 4) continue;
        double c1 = i3 - di1; di1 = i3; double c2 = c1 - di2; di2 = c1; double c3 = c2 - di3; di3 = c2;
        double e1 = q3 - dq1; dq1 = q3; double e2 = e1 - dq2; dq2 = e1; double e3 = e2 - dq3; dq3 = e2;
        li[lp] = (float)(c3 / 125.0);
        lq[lp] = (float)(e3 / 125.0);
        lp = (lp + 1) & 511;
        if (++dec6 < 6) continue;
        dec6 = 0;
        double ai = 0, aq = 0;
        for (int t = 0; t < FT8_FIR_TAPS; t++) {
            int k = (lp - 1 - t) & 511;
            ai += ft8_fir_q17[t] * (double)li[k];
            aq += ft8_fir_q17[t] * (double)lq[k];
        }
        s_ci[s_cn] = (float)(ai / 131072.0);
        s_cq[s_cn] = (float)(aq / 131072.0);
        s_cn++;
    }
}

// rows of window w into mon->wf: row r is the FFT of the 1024 channel
// samples ending at (window start + (r + 1) * 256)
static void fpga_rows(monitor_t *mon, long c_start, float offset_db) {
    kiss_fft_cfg cfg = kiss_fft_alloc(1024, 0, NULL, NULL);
    kiss_fft_cpx in[1024], out[1024];
    monitor_reset(mon);
    const int rows = mon->wf.max_blocks * 2;
    for (int r = 0; r < rows; r++) {
        long end = c_start + (long)(r + 1) * 256;
        for (int k = 0; k < 1024; k++) {
            long m = end - 1024 + k;
            float w = (float)(0.5 - 0.5 * cos(2 * M_PI * k / 1024));
            in[k].r = (m >= 0 && m < s_cn) ? s_ci[m] * w : 0;
            in[k].i = (m >= 0 && m < s_cn) ? s_cq[m] * w : 0;
        }
        kiss_fft(cfg, in, out);
        int block = r / 2, ts = r % 2;
        uint8_t *dst = mon->wf.mag + block * mon->wf.block_stride + ts * mon->wf.freq_osr * mon->wf.num_bins;
        for (int fs = 0; fs < 2; fs++)
            for (int b = 0; b < mon->wf.num_bins; b++) {
                int j = 2 * (b + mon->min_bin) + fs;   // audio bin (3.125 Hz)
                int m = j - 512;                        // baseband bin
                kiss_fft_cpx x = out[m & 1023];
                // the same scale as ft8_lib: a full-scale tone at 0 dB
                float p = (x.r * x.r + x.i * x.i) * (2.0f / 1024) * (2.0f / 1024);
                int v = (int)(2 * (10 * log10f(1e-12f + p) + offset_db) + 240);
                dst[fs * mon->wf.num_bins + b] = v < 0 ? 0 : v > 255 ? 255 : v;
            }
        if (ts == 1) mon->wf.num_blocks = block + 1;
    }
    free(cfg);
}

int main(int argc, char **argv) {
    if (argc < 2) { fprintf(stderr, "usage: ft8_chan rec.wav [--dial-offset Hz] [--windows N] [--offset dB] [-v]\n"); return 1; }
    double dial_off = 5000;
    int windows = 1000;
    float offset_db = 0;
    bool verbose = false;
    for (int a = 2; a < argc; a++) {
        if (!strcmp(argv[a], "--dial-offset") && a + 1 < argc) dial_off = atof(argv[++a]);
        else if (!strcmp(argv[a], "--windows") && a + 1 < argc) windows = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--offset") && a + 1 < argc) offset_db = atof(argv[++a]);
        else if (!strcmp(argv[a], "-v")) verbose = true;
    }
    if (load_wav(argv[1])) return 1;
    double sum = 0;
    for (int k = 0; k < LPF_TAPS; k++) {
        double m = k - (LPF_TAPS - 1) / 2.0, x = 2 * M_PI * 3000.0 / s_fs;
        double sinc = m == 0 ? x / M_PI : sin(x * m) / (M_PI * m);
        double w = 0.42 - 0.5 * cos(2 * M_PI * k / (LPF_TAPS - 1)) + 0.08 * cos(4 * M_PI * k / (LPF_TAPS - 1));
        s_lpf[k] = (float)(sinc * w);
        sum += s_lpf[k];
    }
    for (int k = 0; k < LPF_TAPS; k++) s_lpf[k] /= (float)sum;

    FILE *keep = stderr;
    stderr = fopen("/dev/null", "w");
    monitor_config_t cfg = { .f_min = 200, .f_max = 3000, .sample_rate = 12000, .time_osr = 2, .freq_osr = 2, .protocol = FTX_PROTOCOL_FT8 };
    monitor_t mon;
    monitor_init(&mon, &cfg);
    stderr = keep;

    fpga_channel(dial_off + 1600.0);
    {
        double acc = 0, pk = 0;
        for (long k = 0; k < s_cn; k++) { double v = s_ci[k] * 8388608.0; acc += v * v; if (fabs(v) > pk) pk = fabs(v); }
        fprintf(stderr, "channel: rms %.2f, peak %.0f input LSB (I part)\n", sqrt(acc / s_cn), pk);
    }
    long win_n = 15L * s_fs;
    int nw = (int)(s_frames / win_n);
    if (nw > windows) nw = windows;
    float *audio = malloc(15 * 12000 * sizeof(float));
    int tot_a = 0, tot_b = 0, tot_both = 0;
    for (int w = 0; w < nw; w++) {
        dec_t da[200], db[200];
        audio_path(w * win_n, win_n, dial_off, audio, 15 * 12000);
        monitor_reset(&mon);
        for (int pos = 0; pos + mon.block_size <= 15 * 12000; pos += mon.block_size) monitor_process(&mon, audio + pos);
        int na = decode_wf(&mon, da, 200);
        fpga_rows(&mon, w * win_n / 30, offset_db);
        int nb = decode_wf(&mon, db, 200);
        int both = 0;
        for (int i = 0; i < nb; i++)
            for (int k = 0; k < na; k++)
                if (!memcmp(db[i].msg.payload, da[k].msg.payload, sizeof(db[i].msg.payload))) { both++; break; }
        printf("window %d: audio %d, fpga %d, both %d\n", w, na, nb, both);
        if (verbose) {
            for (int i = 0; i < nb; i++) {
                char text[FTX_MAX_MESSAGE_LENGTH]; ftx_message_offsets_t o;
                if (ftx_message_decode(&db[i].msg, &hash_if, text, &o) != FTX_MESSAGE_RC_OK) strcpy(text, "?");
                bool in_a = false;
                for (int k = 0; k < na; k++) in_a |= !memcmp(db[i].msg.payload, da[k].msg.payload, sizeof(db[i].msg.payload));
                printf("  B %6.1f Hz %+5.2f s %3d %s%s\n", db[i].hz, db[i].t, db[i].score, text, in_a ? "" : "   (B only)");
            }
            for (int k = 0; k < na; k++) {
                bool in_b = false;
                for (int i = 0; i < nb; i++) in_b |= !memcmp(db[i].msg.payload, da[k].msg.payload, sizeof(db[i].msg.payload));
                if (in_b) continue;
                char text[FTX_MAX_MESSAGE_LENGTH]; ftx_message_offsets_t o;
                if (ftx_message_decode(&da[k].msg, &hash_if, text, &o) != FTX_MESSAGE_RC_OK) strcpy(text, "?");
                printf("  A %6.1f Hz %+5.2f s %3d %s   (A only)\n", da[k].hz, da[k].t, da[k].score, text);
            }
        }
        tot_a += na; tot_b += nb; tot_both += both;
    }
    printf("total: audio %d, fpga %d, both %d (%d windows)\n", tot_a, tot_b, tot_both, nw);
    return 0;
}
