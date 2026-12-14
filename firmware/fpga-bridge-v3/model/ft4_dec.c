// Decodes FT4 slots of an FPGA channel's samples, as the bridge reads them (GET /ft4/iq: "FT4Q",
// utc_s int64, samples uint32, rate uint32 3200, then I, Q per sample, 24-bit LE signed each; 0 Hz
// the audio 1600 Hz of the channel's dial), with the bridge's FT4 decoder (esp32-cat-bridge/main/
// ft4_deep.c): ft8_lib's quick decode, then the deep pass.
//
// Usage: ft4_dec [--quick] [--passes N] [--osd depth] [--osd-cands N] [--osd-dist D] [--ap 0|1]
//                [--cands N] [--min-sync N] [--budget ms] [--probe hz dt] [-v] file...
// A file.jt9 next to a file (jt9 -5's output on the same slot) is the reference: the decodes it also
// has, and those it has not.
#define _DEFAULT_SOURCE
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <ft8/decode.h>
#include <ft8/message.h>

#include "ft4_deep.h"

static int64_t now_us(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return (int64_t)t.tv_sec * 1000000 + t.tv_nsec / 1000; }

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
static float s_near_hz;
static void on_cand(int pass, float hz, float dt, int score, int sync_ok, int got) {
    if (s_near_hz <= 0 || hz < s_near_hz - 30 || hz > s_near_hz + 30) return;
    printf("    cand p%d %.1f Hz dt %.3f score %d sync %d%s\n", pass, hz, dt - 0.5f, score, sync_ok, got ? " decoded" : "");
}
static ftx_callsign_hash_interface_t hash_if = { .lookup_hash = ht_lookup, .save_hash = ht_add };

// jt9's lines: "hhmmss snr dt freq + text"; the texts
static int load_jt9(const char *path, char (*texts)[40], int *snr, int max) {
    FILE *f = fopen(path, "r");
    if (!f) return -1;
    char line[256];
    int n = 0;
    while (n < max && fgets(line, sizeof line, f)) {
        int t, s, hz;
        float dt;
        char text[64];
        if (sscanf(line, "%d %d %f %d + %63[^\n]", &t, &s, &dt, &hz, text) != 5) continue;
        char *gap = strstr(text, "  ");            // jt9's marks after the message (a, a1 ...)
        if (gap) *gap = 0;
        for (int k = (int)strlen(text) - 1; k >= 0 && (text[k] == ' ' || text[k] == '\r'); k--) text[k] = 0;
        snprintf(texts[n], 40, "%s", text);
        snr[n++] = s;
    }
    fclose(f);
    return n;
}

int main(int argc, char **argv) {
    ft4d_cfg_t cfg = FT4D_DEFAULT;
    bool verbose = false;
    float probe_hz = 0, probe_dt = 0;
    int a = 1;
    for (; a < argc && argv[a][0] == '-'; a++) {
        const char *o = argv[a];
        if (!strcmp(o, "--quick")) cfg.deep = false;
        else if (!strcmp(o, "-v")) verbose = true;
        else if (a + 1 < argc && !strcmp(o, "--passes")) cfg.passes = atoi(argv[++a]);
        else if (a + 1 < argc && !strcmp(o, "--osd")) cfg.osd_depth = atoi(argv[++a]);
        else if (a + 1 < argc && !strcmp(o, "--osd-cands")) cfg.osd_cands = atoi(argv[++a]);
        else if (a + 1 < argc && !strcmp(o, "--osd-dist")) cfg.osd_max_dist = (float)atof(argv[++a]);
        else if (a + 1 < argc && !strcmp(o, "--ap")) cfg.ap_cq = atoi(argv[++a]) != 0;
        else if (a + 1 < argc && !strcmp(o, "--cands")) cfg.deep_cands = atoi(argv[++a]);
        else if (a + 1 < argc && !strcmp(o, "--quick-cands")) cfg.quick_cands = atoi(argv[++a]);
        else if (a + 1 < argc && !strcmp(o, "--min-sync")) cfg.min_sync = atoi(argv[++a]);
        else if (a + 1 < argc && !strcmp(o, "--min-score")) cfg.deep_min_score = atoi(argv[++a]);
        else if (a + 1 < argc && !strcmp(o, "--budget")) cfg.budget_ms = atoi(argv[++a]);
        else if (a + 1 < argc && !strcmp(o, "--near")) { s_near_hz = (float)atof(argv[++a]); ft4d_on_cand = on_cand; }
        else if (a + 2 < argc && !strcmp(o, "--probe")) { probe_hz = (float)atof(argv[++a]); probe_dt = (float)atof(argv[++a]); }
        else { fprintf(stderr, "unknown option %s\n", o); return 2; }
    }
    if (a >= argc) {
        fprintf(stderr, "usage: ft4_dec [--quick] [--passes N] [--osd depth] [--osd-cands N] [--osd-dist D] [--ap 0|1] [--cands N] [--min-sync N] [--min-score N] [--budget ms] [-v] file...\n");
        return 2;
    }
    ft4d_now_us = now_us;
    ftx_waterfall_t wf;
    if (!ft4d_wf_alloc(&wf)) return 1;
    static float re[FT4D_N], im[FT4D_N];
    static ft4d_result_t res[64];
    int tot = 0, tot_quick = 0, ref_tot = 0, ref_got = 0, extra = 0, by_how[4] = { 0 };
    long sync_tried[17] = { 0 }, sync_dec[17] = { 0 };
    double ms_tot = 0;
    for (; a < argc; a++) {
        FILE *f = fopen(argv[a], "rb");
        if (!f) { perror(argv[a]); continue; }
        uint8_t h[20];
        if (fread(h, 1, 20, f) != 20 || memcmp(h, "FT4Q", 4)) { fprintf(stderr, "%s: not FT4Q\n", argv[a]); fclose(f); continue; }
        int64_t utc;
        uint32_t n, rate;
        memcpy(&utc, h + 4, 8); memcpy(&n, h + 12, 4); memcpy(&rate, h + 16, 4);
        if (rate != FT4D_FS) { fprintf(stderr, "%s: rate %u\n", argv[a], rate); fclose(f); continue; }
        memset(re, 0, sizeof re); memset(im, 0, sizeof im);
        for (uint32_t k = 0; k < n && k < FT4D_N; k++) {
            uint8_t s[6];
            if (fread(s, 1, 6, f) != 6) break;
            int32_t i = s[0] | s[1] << 8 | s[2] << 16, q = s[3] | s[4] << 8 | s[5] << 16;
            if (i & 0x800000) i -= 0x1000000;
            if (q & 0x800000) q -= 0x1000000;
            re[k] = (float)i; im[k] = (float)q;
        }
        fclose(f);
        ft4d_iq_t iq = { .re = re, .im = im, .n = FT4D_N };
        if (probe_hz > 0) {                         // --probe hz dt (WSJT-X's DT: the start less 0.5 s)
            ft4d_result_t r;
            int ok;
            float fh, fd;
            int got = ft4d_probe(&iq, &cfg, probe_hz, probe_dt + 0.5f, &r, &ok, &fh, &fd);
            char text[FTX_MAX_MESSAGE_LENGTH] = "-";
            ftx_message_offsets_t off;
            if (got > 0 && ftx_message_decode(&r.msg, &hash_if, text, &off) != FTX_MESSAGE_RC_OK) strcpy(text, "?");
            printf("%s: probe %.0f Hz %.2f: sync %d/16 at %.1f Hz %.3f s: %s\n", argv[a], probe_hz, probe_dt, ok, fh, fd - 0.5f, text);
            continue;
        }
        ft4d_stats_t st;
        int64_t t0 = now_us();
        int nd = ft4d_decode(&iq, &wf, &cfg, res, 64, &st, NULL, NULL);
        double ms = (now_us() - t0) / 1000.0;
        ms_tot += ms;
        char ref[64][40];
        int ref_snr[64];
        char jpath[512];
        snprintf(jpath, sizeof jpath, "%s.jt9", argv[a]);
        int nr = load_jt9(jpath, ref, ref_snr, 64);
        bool got[64] = { false };
        printf("%s: %d (quick %d, bp %d, osd %d, ap %d) of %d candidates, tried %d, %d passes, %.0f ms (wf %.0f quick %.0f deep %.0f)\n",
               argv[a], nd, st.quick, st.bp, st.osd, st.ap, st.cands, st.tried, st.passes, ms, st.ms_wf, st.ms_quick, st.ms_deep);
        for (int i = 0; i < nd; i++) {
            char text[FTX_MAX_MESSAGE_LENGTH];
            ftx_message_offsets_t off;
            if (ftx_message_decode(&res[i].msg, &hash_if, text, &off) != FTX_MESSAGE_RC_OK) strcpy(text, "?");
            int in_ref = -1;
            for (int k = 0; k < nr && in_ref < 0; k++) if (!strcmp(ref[k], text)) in_ref = k;
            if (in_ref >= 0) got[in_ref] = true;
            else if (nr >= 0) extra++;
            by_how[res[i].how]++;
            static const char *const HOW[] = { "quick", "bp", "osd", "ap" };
            printf("  %+4d %5.2f %5.0f %-5s p%d %s%s", res[i].snr, res[i].dt - 0.5f, res[i].hz, HOW[res[i].how], res[i].pass, text,
                   nr < 0 ? "" : in_ref >= 0 ? "" : "   (not jt9's)");
            if (verbose && res[i].how == FT4D_OSD) printf("   dist %.1f", res[i].dist);
            if (nr >= 0 && in_ref >= 0) printf("   jt9 %+d", ref_snr[in_ref]);
            printf("\n");
        }
        for (int k = 0; k < nr; k++)
            if (!got[k]) printf("  jt9 only: %+d %s\n", ref_snr[k], ref[k]);
        if (nr > 0) { ref_tot += nr; for (int k = 0; k < nr; k++) ref_got += got[k]; }
        tot += nd;
        tot_quick += st.quick;
        for (int k = 0; k < 17; k++) { sync_tried[k] += st.sync_tried[k]; sync_dec[k] += st.sync_dec[k]; }
    }
    printf("total %d (quick %d, bp %d, osd %d, ap %d)", tot, by_how[0], by_how[1], by_how[2], by_how[3]);
    if (ref_tot) printf("; jt9 %d, of them %d here, %d here not jt9's", ref_tot, ref_got, extra);
    printf("; %.0f ms\n", ms_tot);
    if (verbose) {
        printf("Costas tones right: tried / decoded\n");
        for (int k = 0; k < 17; k++) if (sync_tried[k]) printf("  %2d: %6ld %4ld\n", k, sync_tried[k], sync_dec[k]);
    }
    (void)tot_quick;
    return 0;
}
