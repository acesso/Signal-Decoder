// Decodes windows of the FPGA's FT8 rows, as the bridge serves them
// (GET /fpga-ft8/wf: "FT8W", utc_s int64, rows uint16, bins uint16, then
// rows x bins bytes, audio bins 64.. at 3.125 Hz, 0.5 dB steps), with
// ft8_lib at any depth: to see what the bridge's own decoder leaves behind.
//
// Usage: ft8_wfdec [--cands N (140)] [--iters N (25)] [--min-score N (10)]
//                  [--shift rows (0)] [--gain halfdB (0)] [--stats] [-v]
//                  [--deep [--passes N] [--osd depth] [--osd-cands N] [--osd-dist D]
//                          [--ap 0|1] [--amp 0|1]] file...
//        --iq: the deeper decoder on the window's samples (file.iq); its downsampling --ds 0 (the FFT),
//        1 or 2 (time domain, floats), 3 (the FPGA demodulator's integers, rtl/ft8_demod.v), with
//        --ds-taps1 N (64), --ds-taps2 N (65), --ds-cut1 Hz, --ds-gain bits (4); --dm-dump file N:
//        the first N first-pass calls' vectors for sim/tb_demod.v (with --ds 3, one thread); --dm-emu:
//        the first pass through ft8d_dm_hw as the bridge calls the FPGA's demodulator (mode 3 on the PC)
// With --deep: the bridge's deeper decoder (esp32-cat-bridge/main/ft8_deep.c).
// A file.jt9 next to file (jt9's output on the same window's samples) is
// the reference: decodes it also has, and those it has not.
#define _DEFAULT_SOURCE
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <common/monitor.h>
#include <ft8/decode.h>
#include <ft8/message.h>

#include "ft8_deep.h"
#include <pthread.h>
#include <time.h>
static int64_t now_us(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return (int64_t)t.tv_sec * 1000000 + t.tv_nsec / 1000; }
static double s_ms[8];
static pthread_t s_th;
static void *th_run(void *a) { void **p = a; ((void (*)(void *))p[0])(p[1]); return NULL; }
static void *s_th_args[2];
static void th_spawn(void (*fn)(void *), void *arg) { s_th_args[0] = (void *)fn; s_th_args[1] = arg; pthread_create(&s_th, NULL, th_run, s_th_args); }
static void th_join(void) { pthread_join(s_th, NULL); }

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

int main(int argc, char **argv) {
    int cands = 140, iters = 25, min_score = 10, shift = 0, gain = 0;
    bool stats = false, verbose = false, deep = false, use_iq = false, probe = false;
    int probe_ok = 0, probe_n = 0;
    float probe_hz = 0, probe_t0 = 0;
    // the hints: each window's decodes, for the window 30 s later (--hint-lag: another, a control)
    int use_hints = 1, hint_lag = 30;
    float hint_fshift = 0;   // a control: the hints moved off their stations
    enum { HW = 64, HM = 64 };
    static struct { int64_t utc; int n; char text[HM][40]; float hz[HM], dt[HM]; } hw[HW];
    int hw_n = 0;
    static ft8d_hint_t hints[4096];
    static ft8d_iq_t iq;
    ft8d_cfg_t dc = FT8D_DEFAULT;
    int ref_all = 0, ref_hit = 0, extra_all = 0, how_n[4] = { 0 };
    int a = 1;
    for (; a < argc && argv[a][0] == '-'; a++) {
        if (!strcmp(argv[a], "--cands")) cands = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--iters")) iters = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--min-score")) min_score = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--shift")) shift = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--gain")) gain = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--stats")) stats = true;
        else if (!strcmp(argv[a], "--times")) ft8d_now_us = now_us;
        else if (!strcmp(argv[a], "-v")) verbose = true;
        else if (!strcmp(argv[a], "--deep")) deep = true;
        else if (!strcmp(argv[a], "--bpq")) ft8d_bpq_bits = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--bpq-scale")) ft8d_bpq_scale = (float)atof(argv[++a]);
        else if (!strcmp(argv[a], "--bpq-dump")) ft8d_bpq_dump = fopen(argv[++a], "w");
        else if (!strcmp(argv[a], "--ds")) ft8d_ds_mode = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--ds-taps1")) ft8d_ds_taps1 = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--ds-taps2")) ft8d_ds_taps2 = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--dm-emu")) { ft8d_dm_hw = ft8d_dm_emulate; dc.dm_hw = true; }
        else if (!strcmp(argv[a], "--dm-dump")) { ft8d_dm_dump = fopen(argv[++a], "w"); ft8d_dm_dump_n = atoi(argv[++a]); }
        else if (!strcmp(argv[a], "--ds-gain")) ft8d_ds_gain = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--ds-cut1")) ft8d_ds_cut1 = (float)atof(argv[++a]);
        else if (!strcmp(argv[a], "--osdq")) ft8d_osdq_bits = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--osdq-scale")) ft8d_osdq_scale = (float)atof(argv[++a]);
        else if (!strcmp(argv[a], "--osdq-dump")) ft8d_osdq_dump = fopen(argv[++a], "w");
        else if (!strcmp(argv[a], "--iq")) { deep = true; use_iq = true; }
        else if (!strcmp(argv[a], "--probe")) probe = true;
        else if (!strcmp(argv[a], "--probe-at")) { probe_hz = atof(argv[++a]); probe_t0 = atof(argv[++a]); }
        else if (!strcmp(argv[a], "--threads")) { if (atoi(argv[++a]) > 1) { ft8d_spawn = th_spawn; ft8d_join = th_join; } }
        else if (!strcmp(argv[a], "--passes")) dc.passes = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--osd")) dc.osd_depth = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--osd-cands")) dc.osd_cands = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--osd-dist")) dc.osd_max_dist = atof(argv[++a]);
        else if (!strcmp(argv[a], "--ap")) dc.ap_cq = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--amp")) dc.amp_llr = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--sync8")) dc.sync8 = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--bpm")) dc.bp_metrics = strtol(argv[++a], NULL, 0);
        else if (!strcmp(argv[a], "--osdm")) dc.osd_metrics = strtol(argv[++a], NULL, 0);
        else if (!strcmp(argv[a], "--apm")) dc.ap_metrics = strtol(argv[++a], NULL, 0);
        else if (!strcmp(argv[a], "--pairs")) dc.osd_pairs = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--qmin")) dc.sync_q_min = atof(argv[++a]);
        else if (!strcmp(argv[a], "--osd-src")) dc.osd_src = strtol(argv[++a], NULL, 0);
        else if (!strcmp(argv[a], "--extra")) dc.min_score_extra = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--hints")) use_hints = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--hint-corr")) dc.hint_corr = atof(argv[++a]);
        else if (!strcmp(argv[a], "--hint-margin")) dc.hint_margin = atof(argv[++a]);
        else if (!strcmp(argv[a], "--hint-lag")) hint_lag = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--hint-fshift")) hint_fshift = atof(argv[++a]);
        else if (!strcmp(argv[a], "--iq-passes")) dc.iq_passes = atoi(argv[++a]);
        else if (!strcmp(argv[a], "--sync-min")) dc.sync_min = atof(argv[++a]);
    }
    FILE *keep = stderr;
    stderr = fopen("/dev/null", "w");
    monitor_config_t cfg = { .f_min = 200, .f_max = 3000, .sample_rate = 12000, .time_osr = 2, .freq_osr = 2, .protocol = FTX_PROTOCOL_FT8 };
    monitor_t mon;
    monitor_init(&mon, &cfg);
    stderr = keep;
    ftx_candidate_t *cand = malloc(cands * sizeof(ftx_candidate_t));
    int total = 0, files = 0, tried_all = 0, osd_all = 0, pass_n[4] = { 0 };
    dc.max_cands = cands; dc.min_score = min_score; dc.ldpc_iters = iters;
    for (; a < argc; a++) {
        FILE *f = fopen(argv[a], "rb");
        if (!f) { perror(argv[a]); continue; }
        uint8_t h[16];
        if (fread(h, 1, 16, f) != 16 || memcmp(h, "FT8W", 4)) { fprintf(stderr, "%s: not FT8W\n", argv[a]); fclose(f); continue; }
        int64_t utc; uint16_t rows, bins;
        memcpy(&utc, h + 4, 8); memcpy(&rows, h + 12, 2); memcpy(&bins, h + 14, 2);
        uint8_t *buf = malloc((size_t)rows * bins);
        size_t got = fread(buf, 1, (size_t)rows * bins, f);
        fclose(f);
        if (got != (size_t)rows * bins) { fprintf(stderr, "%s: short\n", argv[a]); free(buf); continue; }
        monitor_reset(&mon);
        int want = mon.wf.max_blocks * 2;
        long hist[256] = { 0 };
        for (int r = 0; r < want; r++) {
            int src = r + shift;
            if (src < 0) src = 0;
            if (src >= rows) src = rows - 1;
            const uint8_t *row = buf + (size_t)src * bins;
            int block = r / 2, ts = r % 2;
            uint8_t *dst = mon.wf.mag + block * mon.wf.block_stride + ts * mon.wf.freq_osr * mon.wf.num_bins;
            for (int fs = 0; fs < 2; fs++)
                for (int b = 0; b < mon.wf.num_bins; b++) {
                    int j = 2 * b + fs;   // byte j: audio bin 64 + j (= 2 * (b + min_bin) + fs)
                    int v = j < bins ? row[j] + gain : 0;
                    v = v < 0 ? 0 : v > 255 ? 255 : v;
                    dst[fs * mon.wf.num_bins + b] = v;
                    hist[j < bins ? row[j] : 0]++;
                }
            if (ts == 1) mon.wf.num_blocks = block + 1;
        }
        // the reference: jt9's messages on this window
        char refs[64][40], reflines[64][64]; int nref = 0;
        {
            char rp[512]; snprintf(rp, sizeof(rp), "%.*s.jt9", (int)(strrchr(argv[a], '.') ? strrchr(argv[a], '.') - argv[a] : (long)strlen(argv[a])), argv[a]);
            FILE *rf = fopen(rp, "r");
            char line[200];
            while (rf && nref < 64 && fgets(line, sizeof(line), rf)) {
                char *t = strchr(line, '~');
                if (!t) continue;
                t += 1; while (*t == ' ') t++;
                char *e = strstr(t, "  ");          // the message ends at a double space
                if (!e) e = t + strcspn(t, "\n");
                snprintf(reflines[nref], 64, "%.24s", line);
                snprintf(refs[nref++], 40, "%.*s", (int)(e - t), t);
            }
            if (rf) fclose(rf);
        }
        int matched = 0, extra = 0;
        char texts[256][FTX_MAX_MESSAGE_LENGTH];
        int ntexts = 0;
        if (deep) {
            static ft8d_result_t res[256];
            ft8d_stats_t dst;
            int n;
            if (use_iq) {
                // the window's samples: file.iq ("FT8Q")
                char ip[512]; snprintf(ip, sizeof(ip), "%.*s.iq", (int)(strrchr(argv[a], '.') - argv[a]), argv[a]);
                FILE *qf = fopen(ip, "rb");
                uint8_t qh[20];
                if (!qf || fread(qh, 1, 20, qf) != 20 || memcmp(qh, "FT8Q", 4)) { fprintf(stderr, "%s: no samples\n", ip); if (qf) fclose(qf); free(buf); continue; }
                uint32_t qn, qfs;
                memcpy(&qn, qh + 12, 4); memcpy(&qfs, qh + 16, 4);
                uint8_t *raw = malloc((size_t)qn * 6);
                if (fread(raw, 1, (size_t)qn * 6, qf) != (size_t)qn * 6) { fclose(qf); free(raw); free(buf); continue; }
                fclose(qf);
                static float qre[48000], qim[48000];
                for (uint32_t k = 0; k < qn && k < 48000; k++) {
                    int32_t vi = raw[6 * k] | raw[6 * k + 1] << 8 | raw[6 * k + 2] << 16;
                    int32_t vq = raw[6 * k + 3] | raw[6 * k + 4] << 8 | raw[6 * k + 5] << 16;
                    if (vi & 0x800000) vi -= 0x1000000;
                    if (vq & 0x800000) vq -= 0x1000000;
                    qre[k] = vi; qim[k] = vq;
                }
                free(raw);
                iq = (ft8d_iq_t){ .re = qre, .im = qim, .n = 48000, .fs_hz = (float)qfs, .f_mid_hz = 1600.0f };
                if (probe_hz > 0) {
                    ft8d_result_t pr;
                    setenv("FT8D_QDUMP", "1", 1);
                    bool ok = ft8d_probe_iq(&iq, &dc, probe_hz, probe_t0, &pr);
                    char text[FTX_MAX_MESSAGE_LENGTH] = "-"; ftx_message_offsets_t o;
                    if (ok) ftx_message_decode(&pr.msg, &hash_if, text, &o);
                    printf("probe-at %.1f Hz %.3f s: %s %s (at %.1f Hz %.3f s, metric %d, dist %.1f)\n", probe_hz, probe_t0, ok ? (pr.how == 0 ? "bp" : pr.how == 1 ? "osd" : "ap") : "no", text, pr.hz, pr.dt, pr.metric, pr.dist);
                    free(buf); continue;
                }
                dc.hints = NULL; dc.n_hints = 0;
                if (use_hints)
                    for (int w = 0; w < hw_n; w++) {
                        if (hw[w].utc != utc - hint_lag) continue;
                        int nh = 0;
                        for (int k = 0; k < hw[w].n; k++) nh += ft8d_hints_from(hw[w].text[k], hw[w].hz[k] + hint_fshift, hw[w].dt[k], hints + nh, 4096 - nh);
                        dc.hints = hints; dc.n_hints = nh;
                    }
                n = ft8d_decode_iq(&mon.wf, &iq, &dc, res, 256, &dst);
            } else n = ft8d_decode(&mon.wf, &dc, res, 256, &dst);
            for (int i = 0; i < n; i++) {
                char text[FTX_MAX_MESSAGE_LENGTH]; ftx_message_offsets_t o;
                if (ftx_message_decode(&res[i].msg, &hash_if, text, &o) != FTX_MESSAGE_RC_OK) continue;
                strcpy(texts[ntexts++], text);
                how_n[res[i].how]++;
                bool in = false;
                int ref_snr = 99;   // jt9's SNR of the same message
                for (int k = 0; k < nref && !in; k++) {
                    in = !strcmp(refs[k], text) || (strstr(refs[k], "<...>") && strstr(text, "<") );
                    if (in && sscanf(reflines[k], "%*d %d", &ref_snr) != 1) ref_snr = 99;
                }
                if (verbose) {
                    float hz = (mon.min_bin + res[i].cand.freq_offset + (float)res[i].cand.freq_sub / 2) / mon.symbol_period;
                    float t = (res[i].cand.time_offset + (float)res[i].cand.time_sub / 2) * mon.symbol_period - 0.5f;
                    if (use_iq) { hz = res[i].hz; t = res[i].dt - 0.5f; }
                    char sn[24] = "";
                    if (use_iq) snprintf(sn, sizeof(sn), ref_snr != 99 ? "%3d dB (jt9 %3d) " : "%3d dB           ", res[i].snr, ref_snr);
                    printf("  %6.1f Hz %+5.2f s %3d p%d %s%d %5.1f %s%s%s\n", hz, t, res[i].cand.score, res[i].pass,
                           res[i].how == 0 ? "bp " : res[i].how == 1 ? "osd" : res[i].how == 3 ? "hnt" : "ap ", res[i].metric, res[i].dist, sn, text, nref && !in ? "   (not in jt9)" : "");
                }
            }
            for (int k = 0; k < nref; k++) {
                bool in = false;
                for (int i = 0; i < ntexts && !in; i++) in = !strcmp(refs[k], texts[i]) || (strstr(refs[k], "<...>") && strstr(texts[i], "<"));
                if (in) matched++;
                else {
                    if (verbose) printf("  jt9 only: %s| %s\n", reflines[k], refs[k]);
                    if (probe && use_iq) {
                        int snr; float dtj, fj;
                        if (sscanf(reflines[k], "%*d %d %f %f", &snr, &dtj, &fj) == 3) {
                            ft8d_result_t pr;
                            bool ok = ft8d_probe_iq(&iq, &dc, fj, dtj + 0.5f, &pr);
                            char text[FTX_MAX_MESSAGE_LENGTH] = "-"; ftx_message_offsets_t o;
                            if (ok && ftx_message_decode(&pr.msg, &hash_if, text, &o) != FTX_MESSAGE_RC_OK) strcpy(text, "?");
                            probe_n++; probe_ok += ok && !strcmp(text, refs[k]);
                            printf("    probe %3d dB %6.1f Hz: %s %s (at %.1f Hz %+.2f s)\n", snr, fj, ok ? (pr.how == 0 ? "bp" : pr.how == 1 ? "osd" : "ap") : "no", text, pr.hz, pr.dt - 0.5f);
                        }
                    }
                }
            }
            extra = ntexts;
            for (int k = 0; k < ntexts; k++) {
                bool in = false;
                for (int j = 0; j < nref && !in; j++) in = !strcmp(refs[j], texts[k]) || (strstr(refs[j], "<...>") && strstr(texts[k], "<"));
                if (in) extra--;
            }
            printf("%lld: deep %d (bp %d osd %d ap %d hint %d, %d passes, %d cands)", (long long)utc, ntexts, dst.bp, dst.osd, dst.ap, dst.hint, dst.passes_run, dst.cands);
            if (use_iq) {   // this window's decodes, for the hints of a later one
                int w = hw_n < HW ? hw_n++ : (int)(utc / 15 % HW);
                hw[w].utc = utc; hw[w].n = 0;
                for (int i = 0; i < n && hw[w].n < HM; i++) {
                    char text[FTX_MAX_MESSAGE_LENGTH]; ftx_message_offsets_t o;
                    if (ftx_message_decode(&res[i].msg, &hash_if, text, &o) != FTX_MESSAGE_RC_OK || strlen(text) >= 40) continue;
                    strcpy(hw[w].text[hw[w].n], text); hw[w].hz[hw[w].n] = res[i].hz; hw[w].dt[hw[w].n] = res[i].dt; hw[w].n++;
                }
            }
            for (int i = 0; i < n; i++) pass_n[res[i].pass < 4 ? res[i].pass : 3]++;
            if (nref) printf(", jt9 %d, both %d, not in jt9 %d", nref, matched, extra);
            printf("\n");
            ref_all += nref; ref_hit += matched; if (nref) extra_all += extra; tried_all += dst.tried; osd_all += dst.osd_runs;
            s_ms[0] += dst.ms_fft; s_ms[1] += dst.ms_ds; s_ms[2] += dst.ms_sync; s_ms[3] += dst.ms_bp; s_ms[4] += dst.ms_osd; s_ms[5] += dst.ms_find; s_ms[6] += dst.ms_sub; s_ms[7] += dst.ms_rebuild;
            total += ntexts; files++;
            free(buf);
            continue;
        }
        int nc = ftx_find_candidates(&mon.wf, cands, cand, min_score);
        ftx_message_t seen[256];
        int found = 0;
        for (int c = 0; c < nc && found < 256; c++) {
            ftx_message_t msg;
            ftx_decode_status_t st;
            if (!ftx_decode_candidate(&mon.wf, &cand[c], iters, &msg, &st)) continue;
            bool dup = false;
            for (int d = 0; d < found && !dup; d++) dup = !memcmp(seen[d].payload, msg.payload, sizeof(msg.payload));
            if (dup) continue;
            seen[found++] = msg;
            if (verbose) {
                char text[FTX_MAX_MESSAGE_LENGTH]; ftx_message_offsets_t o;
                if (ftx_message_decode(&msg, &hash_if, text, &o) != FTX_MESSAGE_RC_OK) strcpy(text, "?");
                float hz = (mon.min_bin + cand[c].freq_offset + (float)cand[c].freq_sub / 2) / mon.symbol_period;
                float t = (cand[c].time_offset + (float)cand[c].time_sub / 2) * mon.symbol_period - 0.5f;
                printf("  %6.1f Hz %+5.2f s %3d #%-3d %s\n", hz, t, cand[c].score, c, text);
            }
        }
        printf("%lld: %d decoded of %d candidates\n", (long long)utc, found, nc);
        if (stats) {
            long n = 0, acc = 0; int p[5] = { 0 }; const double q[5] = { .1, .5, .9, .99, .999 };
            for (int v = 0; v < 256; v++) n += hist[v];
            for (int v = 0, k = 0; v < 256 && k < 5; v++) { acc += hist[v]; while (k < 5 && acc >= q[k] * n) p[k++] = v; }
            printf("  levels: p10 %d p50 %d p90 %d p99 %d p99.9 %d, zero %.2f%%, 255 %.3f%%\n", p[0], p[1], p[2], p[3], p[4],
                   100.0 * hist[0] / n, 100.0 * hist[255] / n);
        }
        total += found; files++;
        free(buf);
    }
    if (files > 1) printf("total %d over %d windows", total, files);
    if (files > 1 && ref_all) printf("; jt9 %d, both %d, not in jt9 %d (osd %d, ap %d, hint %d)", ref_all, ref_hit, extra_all, how_n[1], how_n[2], how_n[3]);
    if (files > 1 && deep) printf(" [demods %d, osd runs %d, by pass %d %d %d %d]", tried_all, osd_all, pass_n[0], pass_n[1], pass_n[2], pass_n[3]);
    if (ft8d_now_us) printf("\nms: fft %.0f ds %.0f sync %.0f bp %.0f osd %.0f find %.0f sub %.0f wf %.0f", s_ms[0], s_ms[1], s_ms[2], s_ms[3], s_ms[4], s_ms[5], s_ms[6], s_ms[7]);
    if (files > 1) printf("\n");
    if (probe_n) printf("probes: %d of %d misses decode where jt9 saw them\n", probe_ok, probe_n);
    return 0;
}
