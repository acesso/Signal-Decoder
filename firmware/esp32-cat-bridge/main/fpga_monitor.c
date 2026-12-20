// The band map from the FPGA's full-span monitor: see fpga_monitor.h.
#include "fpga_monitor.h"
#include "task_util.h"

#include <inttypes.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>

#include "band_plan.h"
#include "bridge_state.h"
#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "fpga_ft8.h"
#include "fpga_demod.h"
#include "fpga_ldpc.h"
#include "fpga_link.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "http_chunk.h"
#include "time_sync.h"
#include "ws_server.h"

static const char *TAG = "fpga_monitor";

#define NB          4096
#define BIN_HZ      (96000.0 / NB)
#define NBLK        64                // floor blocks of 64 bins (1.5 kHz): the radio's audio filter makes the
#define BLK         (NB / NBLK)       // floor fall ~40 dB from the centre to the edges, steepest near the centre
#define SECS        15                // the FT8 window, 1 s slots
#define ON_UNITS    9                 // busy: the short average 6.75 dB over the floor (0.75 dB units); noise
                                      // averages ~3 dB over it (the 20th percentile), and at 5.25 dB noise bins
                                      // read busy a quarter of the time
#define BUMP_UNITS  (3 * 16)          // a block's floor at most 2.25 dB over its neighbours' mean (a crowded band)
#define IMAGE_UNITS (20 * 16)         // a signal 15 dB or more under its mirror is its image (the I/Q's image
                                      // rejection is ~30 dB)
#define PERIOD_MS   100
#define R_MON_STAT  0x19              // 0x19..0x1E (0x1B is RING_DATA)
#define R_MON_PTR   0x2E
#define R_PORT      0x60
#define MAX_SIG     64

// per bin
EXT_RAM_BSS_ATTR static uint8_t  s_spec[NB];               // the last spectrum read
EXT_RAM_BSS_ATTR static int16_t  s_avg[NB];                // short average, 1/16 units
EXT_RAM_BSS_ATTR static int16_t  s_long[NB];               // long average (~6 s), 1/16 units: the shapes of speech
EXT_RAM_BSS_ATTR static uint8_t  s_hist[NB][SECS];         // busy share at each second of the window, 0..255, over windows
EXT_RAM_BSS_ATTR static uint8_t  s_on[NB][SECS];           // this window: busy readings per second
EXT_RAM_BSS_ATTR static uint8_t  s_n[SECS];                // this window: readings per second
// the waterfall's rows: the last raw spectra, one per read (10 a second), for GET /fpga-monitor/rows
#define NROWS       32                // every spectrum (46.9 a second): 0.7 s for /fpga-monitor/rows (the page
                                      // reads 4-7 times a second; 128 rows' 512 KB left the deep FT8 pass
                                      // no room for its 384 KB blocks)
#define ROW_MS      21                // a row's spacing (4096 points, half overlapped, at 96 kHz: 21.3 ms)
#define POLL_MS     10                // the spectra counter read this often; a new one is read at once
EXT_RAM_BSS_ATTR static uint8_t  s_rows[NROWS][NB];
EXT_RAM_BSS_ATTR static uint8_t  s_rowbuf[NB];   // the HTTP task's reply buffer (rows, map, spectrum: http_chunk.h)
static int64_t   s_row_utc[NROWS];                         // ms
static uint32_t  s_row_seq;                                // rows taken so far; row q is at q % NROWS
static int16_t   s_floor_blk[NBLK];                        // 1/16 units
static SemaphoreHandle_t s_mu;
static bool      s_active;
static uint32_t  s_spectra, s_torn, s_errors, s_windows;
static int64_t   s_win_ms = -1;                            // the window being collected

static int floor_at(int k) {                               // 1/16 units, interpolated between block centres
    float x = (k - BLK / 2) / (float)BLK;
    int b = (int)x;
    if (x < 0) return s_floor_blk[0];
    if (b >= NBLK - 1) return s_floor_blk[NBLK - 1];
    float f = x - b;
    return (int)(s_floor_blk[b] * (1 - f) + s_floor_blk[b + 1] * f);
}

static void update_floor(void) {
    for (int b = 0; b < NBLK; b++) {                       // the 20th percentile of the block's averages
        uint16_t h[256] = { 0 };
        for (int k = b * BLK; k < (b + 1) * BLK; k++) h[(s_avg[k] >> 4) & 0xFF]++;
        int acc = 0, v = 0;
        for (; v < 256; v++) if ((acc += h[v]) >= BLK / 5) break;
        s_floor_blk[b] = (int16_t)(v << 4);
    }
    // a block filled by signals (a busy FT8 band) would lift its own floor: hold it near its neighbours'
    // mean (the noise shape is smooth). In place, left to right: a clamped block then shapes the next
    for (int b = 1; b < NBLK - 1; b++) {
        int lim = (s_floor_blk[b - 1] + s_floor_blk[b + 1]) / 2 + BUMP_UNITS;
        if (s_floor_blk[b] > lim) s_floor_blk[b] = (int16_t)lim;
    }
}

static void publish_map(void);

static void end_window(void) {
    // over about four windows; the first ones (from a start) a plain mean, else everything read part-time
    // for a minute: from 0 the average had a steady carrier ~68 % on after six windows, CW by its timing
    static uint8_t had[SECS];                                 // windows in s_hist, each second, up to 4
    for (int s = 0; s < SECS; s++) {
        if (!s_n[s]) continue;
        int w = had[s] < 4 ? ++had[s] : 4;
        for (int k = 0; k < NB; k++) {
            int frac = s_on[k][s] * 255 / s_n[s];
            s_hist[k][s] = (uint8_t)((s_hist[k][s] * (w - 1) + frac) / w);
            s_on[k][s] = 0;
        }
    }
    memset(s_n, 0, sizeof s_n);
    s_windows++;
    publish_map();
}

static void take(int64_t utc_ms, bool utc) {
    bool first = s_spectra == 0;
    for (int k = 0; k < NB; k++) {
        int l16 = s_spec[k] << 4;
        s_avg[k] = first ? l16 : (int16_t)(s_avg[k] + ((l16 - s_avg[k]) >> 2));   // about 0.4 s
        s_long[k] = first ? l16 : (int16_t)(s_long[k] + ((l16 - s_long[k]) >> 6));  // about 6 s
    }
    if (first || s_spectra % 10 == 0) update_floor();
    s_spectra++;
    if (!utc) { if (s_spectra % 150 == 0) publish_map(); return; }   // no windows without UTC: every ~15 s
    int64_t win = utc_ms / 15000 * 15000;
    if (win != s_win_ms) {
        if (s_win_ms >= 0) end_window();
        s_win_ms = win;
    }
    int sec = (int)((utc_ms - win) / 1000);
    if (s_n[sec] == 255) return;
    s_n[sec]++;
    for (int k = 0; k < NB; k++)
        if (s_avg[k] - floor_at(k) >= ON_UNITS * 16) s_on[k][sec]++;   // single spectra vary by ~5 dB: the average
}

static uint16_t mon_frames(void) {
    uint8_t b[6];
    if (fpga_link_read(R_MON_STAT, b, 6) != ESP_OK) return 0;
    uint32_t x = ((uint32_t)(b[0] & 1) << 16) | (b[1] << 8) | b[3];        // bits 32..17: the spectra made
    return (uint16_t)(x >> 1);
}

// 1 KB DMA reads (4 instead of 65 short ones); internal and word-aligned for the DMA
#define DMA_CHUNK   1024
static DRAM_ATTR uint8_t s_dma[DMA_CHUNK + 4] __attribute__((aligned(4)));

static bool read_spectrum(void) {
    uint8_t z[2] = { 0, 0 };
    bool ok = true;
    fpga_link_port_take(3);
    ok = fpga_link_write(R_MON_PTR, z, 2) == ESP_OK;
    for (int off = 0; ok && off < NB; off += DMA_CHUNK) {
        ok = fpga_link_read_dma(R_PORT, s_dma, DMA_CHUNK) == ESP_OK;
        if (ok) memcpy(s_spec + off, s_dma + 1, DMA_CHUNK);
    }
    fpga_link_port_give();
    return ok;
}

static uint8_t s_caps;                  // the design's CAPS (bit 7: the common-mode canceller, 0.26)
static bool version_ok(void) {
    uint8_t id[4], caps = 0;
    if (fpga_link_read(0x00, id, 4) != ESP_OK || id[0] != 0x42 || id[1] != 0x33 || !(id[2] > 0 || id[3] >= 14)) return false;
    // CAPS (0x4F, 0.23) bit 0: a design may leave the monitor out (the ft8 design)
    if (!(id[2] > 0 || id[3] >= 23)) { s_caps = 0; return true; }
    bool ok = fpga_link_read(0x4F, &caps, 1) == ESP_OK && (caps & 1);
    s_caps = ok ? caps : 0;
    return ok;
}

static void monitor_task(void *arg) {
    int64_t next_check = 0, next_probe = 0;
    for (;;) {
        if (esp_timer_get_time() >= next_probe) {   // the deep decoder's FPGA engines (their own probes)
            next_probe = esp_timer_get_time() + 5000000;
            fpga_ldpc_probe();
            fpga_demod_probe();
        }
        if (!s_active) {
            if (esp_timer_get_time() >= next_check) {
                next_check = esp_timer_get_time() + 5000000;
                if (fpga_link_present() && version_ok()) {
                    ESP_LOGI(TAG, "the FPGA has the monitor's port (0.14 or later): mapping the span");
                    s_active = true;
                }
            }
            vTaskDelay(pdMS_TO_TICKS(500));
            continue;
        }
        // every spectrum the FPGA makes goes into the rows (the waterfall); the map takes one every
        // PERIOD_MS, as its averages and thresholds were set for
        static uint16_t f_last;
        static int64_t next_take, next_caps;
        vTaskDelay(pdMS_TO_TICKS(POLL_MS));
        // CAPS again every 5 s: a reload into another design with a monitor (band 0.23 -> 0.26) reads on
        // without an error, and the page shows the canceller's switch from CAPS bit 7
        // and a reload into a design without one (band -> ft8 on KEY4) stops the spectra without a read
        // error: off, so the page falls back to the S3's spectrum (it was left "active" with no rows)
        if (esp_timer_get_time() >= next_caps) {
            next_caps = esp_timer_get_time() + 5000000;
            if (!version_ok()) { s_active = false; ESP_LOGW(TAG, "the FPGA design has no monitor now (reloaded?)"); continue; }
        }
        uint16_t f_before = mon_frames();
        if (f_before == f_last) continue;
        f_last = f_before;
        bool ok = read_spectrum();
        uint16_t f_after = mon_frames();
        if (!ok) {
            s_errors++;
            if (!version_ok()) { s_active = false; ESP_LOGW(TAG, "the FPGA lost the monitor (reloaded?)"); }
        } else {
            struct timeval tv;
            gettimeofday(&tv, NULL);
            int64_t utc_ms = (int64_t)tv.tv_sec * 1000 + tv.tv_usec / 1000;
            xSemaphoreTake(s_mu, portMAX_DELAY);
            if (f_before != f_after) s_torn++;               // two spectra in one read: harmless for the averages
            int64_t now = esp_timer_get_time();
            if (now >= next_take) {
                next_take = (now - next_take < 1000 * PERIOD_MS) ? next_take + 1000 * PERIOD_MS : now + 1000 * PERIOD_MS;
                take(utc_ms, time_sync_ok());
            }
            memcpy(s_rows[s_row_seq % NROWS], s_spec, NB);
            s_row_utc[s_row_seq % NROWS] = utc_ms;
            s_row_seq++;
            xSemaphoreGive(s_mu);
        }
    }
}

// ── the map ──
// Built once a window (at its end, every 15 s) from the long views: each bin's busy share over the
// last ~4 windows (s_hist) and its ~6 s average (s_long). The kinds are few and coarse, each with its
// mode's fixed width: a digital mode's sub-band (FT8, FT4, JS8: 3 kHz above the dial; WSPR 200 Hz)
// with its signals counted, on exact edges: a known window's own (but a first or last kHz with nothing in
// it left out), a cluster elsewhere widened to the
// whole kHz around it, sub-bands of one mode that touch merged into one; SSB (a voice's pieces merged,
// 1.5-3.6 kHz, where phone is allowed); CW (keyed, 187 Hz or less, in CW, all-mode and beacon
// segments); data (the same in data segments); carriers (narrow, always on); CW, data, carriers and SSB 8 dB or more over the floor. Anything else
// is left out. An entry is listed once found in three windows running (~45 s), and kept through one
// window it is missing from.
typedef struct {
    int lo, hi, snr16, busy, count;      // bins; peak over the floor; % of the time on; signals (a sub-band)
    uint32_t lo_rf, hi_rf;               // a digital sub-band's exact RF edges (Hz), else 0: the bins' edges
    const char *kind, *side;
    uint8_t h[SECS];                     // % on at each second of the window
    bool image;
    uint8_t seen, miss;                  // windows found running; windows missed since
} mon_sig_t;

#define DB16(db)    ((int)((db) / 0.75f * 16))   // dB in the map's 1/16 of 0.75 dB units
#define DC_BINS     2                    // 0 Hz +-47 Hz: the I/Q's DC (offsets, the LO leaking)
#define NARROW      8                    // bins (187 Hz): CW and one digital signal
#define SSB_GAP     13                   // bins (300 Hz): the gaps between a voice's pieces
#define SSB_MIN     ((int)(1500 / BIN_HZ))
#define SSB_MAX     ((int)(3600 / BIN_HZ))
#define SUB_BINS    ((int)(3000 / BIN_HZ))   // a sub-band found outside the known windows: at most 3 kHz
#define MAX_RUNS    256
#define MIN_SNR     DB16(8)              // CW, data, carriers, SSB: their peak 8 dB over the floor (~6 s average);
                                         // weaker narrow runs are mostly noise and the radio's spurs
#define LIST_SEEN   3                    // windows running before an entry is listed (~45 s)

EXT_RAM_BSS_ATTR static mon_sig_t s_runs[MAX_RUNS], s_new[MAX_SIG], s_tmp[2 * MAX_SIG], s_map[MAX_SIG];
static int       s_map_n;
static uint32_t  s_map_vfo, s_map_built;                  // the VFO it was built at; maps built

static int hz(int bin) { return (int)((bin - NB / 2) * BIN_HZ); }
static uint32_t rf_at(int k) { return (uint32_t)((int)s_map_vfo + hz(k)); }
static bool plan_known(void) { return s_map_vfo != 0; }
static bp_info_t plan_at(int k) { return band_plan_at(rf_at(k)); }
static bool phone_at(int k) { return !plan_known() || band_plan_phone(rf_at(k)); }
static bool is_dc(int k) { return k >= NB / 2 - DC_BINS && k <= NB / 2 + DC_BINS; }
static int lsnr(int k) { return s_long[k] - floor_at(k); }
static int bin_of(uint32_t rf) { return NB / 2 + (int)lround(((double)rf - s_map_vfo) / BIN_HZ); }
static float occ_of(int k) {
    int a = 0;
    for (int s = 0; s < SECS; s++) a += s_hist[k][s];
    return a / (SECS * 255.0f);
}
// a bin in use: busy a fifth of the time over the last windows, or 6 dB over the floor on the ~6 s average
static bool active(int k, bool utc) { return (utc && occ_of(k) >= 0.2f) || lsnr(k) >= DB16(6); }

static float mean_h(const uint8_t *h, const int *s, int n) {
    float a = 0;
    for (int i = 0; i < n; i++) a += h[s[i]];
    return a / n / 100.0f;
}
// a narrow run's timing: "carrier" (always on), "ft8" or "ft4" (on in their slots), else NULL (keyed)
static const char *timing(const uint8_t *h, bool utc) {
    float mx = 0, mn = 1, all = 0;
    for (int s = 0; s < SECS; s++) { float v = h[s] / 100.0f; if (v > mx) mx = v; if (v < mn) mn = v; all += v; }
    if (mx - mn < 0.25f && all / SECS > 0.7f) return "carrier";
    if (!utc) return NULL;
    // the average lags ~0.4 s: FT8 (on 0.5-13.1 s) reads on in slots 1-13, off in 14; FT4 (0.5-5.0 and
    // 8.0-12.5 s) off in 6-7 and 14 as well
    static const int ft8_on[] = { 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12 }, ft8_off[] = { 14 };
    static const int ft4_on[] = { 1, 2, 3, 4, 9, 10, 11, 12 }, ft4_gap[] = { 6, 7 };
    float on8 = mean_h(h, ft8_on, 12), off8 = mean_h(h, ft8_off, 1);
    float on4 = mean_h(h, ft4_on, 8), gap4 = mean_h(h, ft4_gap, 2);
    if (on4 - off8 > 0.2f && gap4 < 0.4f * on4) return "ft4";
    if (on8 - off8 > 0.2f) return "ft8";
    return NULL;
}
static const char *window_kind(const char *w) {
    return !strcmp(w, "FT8") ? "ft8" : !strcmp(w, "FT4") ? "ft4" : !strcmp(w, "WSPR") ? "wspr" : "js8";
}
static bool digital(const char *k) { return !strcmp(k, "ft8") || !strcmp(k, "ft4") || !strcmp(k, "wspr") || !strcmp(k, "js8"); }
// bins lo..hi's mirror (k <-> NB - k) holds a signal IMAGE_UNITS or more stronger than snr16
static bool image_of(int lo, int hi, int snr16) {
    int peak = -32768;
    for (int k = NB - hi; k <= NB - lo; k++) if (k > 0 && k < NB && lsnr(k) > peak) peak = lsnr(k);
    return peak - snr16 >= IMAGE_UNITS;
}

// the runs of bins in use (a one-bin gap allowed), each with its peak, timing and duty
static int find_runs(mon_sig_t *r, int max, bool utc) {
    int n = 0;
    for (int k = 1; k < NB - 1 && n < max; ) {                // the edge bins are the filters' skirts
        if (is_dc(k) || !active(k, utc)) { k++; continue; }
        int lo = k, hi = k, gap = 0, pk = lsnr(k);
        for (k = k + 1; k < NB - 1 && !is_dc(k); k++) {
            if (active(k, utc)) { hi = k; gap = 0; if (lsnr(k) > pk) pk = lsnr(k); }
            else if (++gap > 1) break;
        }
        mon_sig_t *s = &r[n++];
        memset(s, 0, sizeof *s);
        s->lo = lo; s->hi = hi; s->snr16 = pk; s->count = 1;
        // its timing: the busiest bin's at each second, not the run's mean (a steady carrier's skirt bins
        // are on part of the time: the mean read ~60 % on and the carrier as keyed, CW or data)
        float busy = 0;
        for (int t = 0; t < SECS; t++) {
            int a = 0;
            for (int j = lo; j <= hi; j++) if (s_hist[j][t] > a) a = s_hist[j][t];
            s->h[t] = (uint8_t)(a * 100 / 255);
            busy += s->h[t];
        }
        s->busy = (int)(busy / SECS);
        s->image = image_of(lo, hi, pk);
    }
    return n;
}

// a group of runs a..b (indices into r, those with take[] set) as one entry of kind k over bins lo..hi
static void group(mon_sig_t *e, const mon_sig_t *r, const int *idx, int n, const char *k, int lo, int hi) {
    memset(e, 0, sizeof *e);
    e->kind = k; e->lo = lo; e->hi = hi; e->count = n; e->snr16 = -32768; e->image = true;
    int h[SECS] = { 0 }, w = 0;
    for (int i = 0; i < n; i++) {
        const mon_sig_t *s = &r[idx[i]];
        int ws = s->hi - s->lo + 1;
        if (s->snr16 > e->snr16) e->snr16 = s->snr16;
        if (s->busy > e->busy) e->busy = s->busy;
        for (int t = 0; t < SECS; t++) h[t] += s->h[t] * ws;
        w += ws;
        e->image = e->image && s->image;
    }
    for (int t = 0; t < SECS; t++) e->h[t] = (uint8_t)(h[t] / (w ? w : 1));
}

static int cmp_lo(const void *a, const void *b) { return ((const mon_sig_t *)a)->lo - ((const mon_sig_t *)b)->lo; }

static int build_map(mon_sig_t *out, int max) {
    bool utc = time_sync_ok() && s_windows > 0;
    mon_sig_t *r = s_runs;
    int nr = find_runs(r, MAX_RUNS, utc), n = 0;
    static int idx[MAX_RUNS];
    // 1. the narrow runs: carriers, digital signals (by their timing, or a window's mode at most its own
    //    width: FT8/JS8 4 bins, FT4 6, WSPR 2), the rest keyed; the wider ones "wide"
    for (int i = 0; i < nr; i++) {
        int w = r[i].hi - r[i].lo + 1, mid = (r[i].lo + r[i].hi) / 2;
        if (w > NARROW) { r[i].kind = "wide"; continue; }
        const char *t = timing(r[i].h, utc);
        bp_info_t bp = plan_known() ? plan_at(mid) : (bp_info_t){ "", BP_NONE, NULL, 0 };
        const char *wk = bp.window ? window_kind(bp.window) : NULL;
        int wmax = !wk ? 0 : !strcmp(wk, "ft4") ? 6 : !strcmp(wk, "wspr") ? 2 : 4;
        if (t && !strcmp(t, "carrier")) r[i].kind = "carrier";
        else if (t) r[i].kind = t;
        else if (wk && w <= wmax) r[i].kind = wk;
        else r[i].kind = "keyed";
    }
    // 2. voice: keyed and wide runs where phone is allowed (outside the digital windows), merged across
    //    gaps of 300 Hz; 1.5-3.6 kHz is SSB, its sideband from where the energy bunches (the low edge: USB)
    for (int i = 0; i < nr && n < max; ) {
        bool v = (!strcmp(r[i].kind, "keyed") || !strcmp(r[i].kind, "wide")) && phone_at((r[i].lo + r[i].hi) / 2)
                 && !(plan_known() && plan_at((r[i].lo + r[i].hi) / 2).window);
        if (!v) { i++; continue; }
        int m = 0, j = i;
        idx[m++] = i;
        for (j = i + 1; j < nr; j++) {
            bool vj = (!strcmp(r[j].kind, "keyed") || !strcmp(r[j].kind, "wide")) && phone_at((r[j].lo + r[j].hi) / 2);
            if (!vj || r[j].lo - r[idx[m - 1]].hi > SSB_GAP) break;
            idx[m++] = j;
        }
        int lo = r[i].lo, hi = r[idx[m - 1]].hi;
        int pk = -32768;
        for (int q = 0; q < m; q++) if (r[idx[q]].snr16 > pk) pk = r[idx[q]].snr16;
        if (hi - lo + 1 >= SSB_MIN && hi - lo + 1 <= SSB_MAX && pk >= MIN_SNR) {   // wider: two stations or noise
            mon_sig_t *e = &out[n++];
            group(e, r, idx, m, "ssb", lo, hi);
            double en = 0, ex = 0;
            for (int k = lo; k <= hi; k++) { double p = pow(10.0, lsnr(k) / 16.0 * 0.75 / 10.0); en += p; ex += p * (k - lo); }
            float c = en > 0 ? (float)(ex / en / (hi - lo)) : 0.5f;
            e->side = c < 0.45f ? "usb" : c > 0.55f ? "lsb" : NULL;
            e->image = image_of(lo, hi, e->snr16);
            for (int q = 0; q < m; q++) r[idx[q]].kind = "used";
        }
        i = j;
    }
    // 3. keyed narrow runs left: CW (CW, all-mode and beacon segments) or data (data segments); carriers
    for (int i = 0; i < nr && n < max; i++) {
        const char *k = NULL;
        if (!strcmp(r[i].kind, "carrier")) k = "carrier";
        else if (!strcmp(r[i].kind, "keyed")) {
            bp_use_t u = plan_known() ? plan_at((r[i].lo + r[i].hi) / 2).use : BP_CW;
            k = u == BP_DATA ? "data" : (u == BP_CW || u == BP_ALL || u == BP_BEACON) ? "cw" : NULL;
        }
        if (k && r[i].snr16 >= MIN_SNR) { out[n] = r[i]; out[n].kind = k; out[n].lo_rf = out[n].hi_rf = 0; n++; }
    }
    // 4. digital: one entry per window (its full width), or per cluster of 2+ signals within 3 kHz elsewhere
    for (int i = 0; i < nr && n < max; i++) {
        if (!digital(r[i].kind)) continue;
        const char *k = r[i].kind;
        bp_info_t bp = plan_known() ? plan_at((r[i].lo + r[i].hi) / 2) : (bp_info_t){ "", BP_NONE, NULL, 0 };
        bool in_win = bp.window && !strcmp(window_kind(bp.window), k);
        int m = 0;
        idx[m++] = i;
        for (int j = i + 1; j < nr; j++) {
            if (strcmp(r[j].kind, k)) continue;
            if (in_win) {
                bp_info_t bj = plan_at((r[j].lo + r[j].hi) / 2);
                if (!bj.window || bj.win_dial != bp.win_dial) break;
            } else if (r[j].hi - r[i].lo + 1 > SUB_BINS) break;
            idx[m++] = j;
        }
        for (int q = 0; q < m; q++) r[idx[q]].kind = "used";
        uint32_t lo_rf, hi_rf;
        if (in_win) {
            bool wspr = !strcmp(k, "wspr");
            lo_rf = bp.win_dial + (wspr ? 1400 : 0); hi_rf = bp.win_dial + (wspr ? 1600 : 3000);
            // the window's edges, unless its first or last kHz is empty: then the whole kHz around what
            // is there (a VFO off by a kHz showed the window where the signals were not)
            uint32_t clo = rf_at(r[idx[0]].lo), chi = rf_at(r[idx[m - 1]].hi + 1);
            if (!wspr && clo >= lo_rf + 1000) lo_rf = clo / 1000 * 1000;
            if (!wspr && chi + 1000 <= hi_rf) hi_rf = (chi + 999) / 1000 * 1000;
        } else if (m >= 2) {                                  // the whole kHz around the cluster
            lo_rf = rf_at(r[idx[0]].lo) / 1000 * 1000;
            hi_rf = (rf_at(r[idx[m - 1]].hi + 1) + 999) / 1000 * 1000;
        } else continue;
        int lo = bin_of(lo_rf), hi = bin_of(hi_rf) - 1;
        if (lo < 1 || hi > NB - 2) continue;                  // cut by the span's edge: not a whole sub-band
        group(&out[n], r, idx, m, k, lo, hi);
        out[n].lo_rf = lo_rf; out[n].hi_rf = hi_rf;
        n++;
    }
    qsort(out, n, sizeof *out, cmp_lo);
    // 5. sub-bands of one mode that overlap or touch: one entry (FT8 a little past its window's 3 kHz)
    int w = 0;
    for (int i = 0; i < n; i++) {
        mon_sig_t *e = &out[i], *p = NULL;
        for (int j = w - 1; j >= 0 && !p; j--)
            if (out[j].lo_rf && e->lo_rf && !strcmp(out[j].kind, e->kind) && e->lo_rf <= out[j].hi_rf) p = &out[j];
        if (!p) { out[w++] = *e; continue; }
        int wp = p->hi - p->lo + 1, we = e->hi - e->lo + 1;
        for (int t = 0; t < SECS; t++) p->h[t] = (uint8_t)((p->h[t] * wp + e->h[t] * we) / (wp + we));
        if (e->hi_rf > p->hi_rf) { p->hi_rf = e->hi_rf; p->hi = e->hi; }
        p->count += e->count;
        if (e->snr16 > p->snr16) p->snr16 = e->snr16;
        if (e->busy > p->busy) p->busy = e->busy;
        p->image = p->image && e->image;
    }
    return w;
}

// once a window: the new map, matched to the last one (same kind, centres within half a width or 140 Hz)
static void publish_map(void) {
    static uint32_t vfo_before;
    s_map_vfo = fpga_link_vfo_hz();
    if (s_map_vfo != vfo_before) { s_map_n = 0; vfo_before = s_map_vfo; }   // retuned: the old ones are elsewhere
    int n = build_map(s_new, MAX_SIG), m = 0;
    bool taken[MAX_SIG] = { false };
    for (int i = 0; i < n; i++) {
        mon_sig_t *e = &s_new[i];
        int c = (e->lo + e->hi) / 2, tol = (e->hi - e->lo) / 2 > 6 ? (e->hi - e->lo) / 2 : 6;
        e->seen = 1; e->miss = 0;
        for (int j = 0; j < s_map_n; j++) {
            if (taken[j] || strcmp(s_map[j].kind, e->kind) || abs((s_map[j].lo + s_map[j].hi) / 2 - c) > tol) continue;
            taken[j] = true;
            e->seen = s_map[j].seen < 255 ? s_map[j].seen + 1 : 255;
            break;
        }
        s_tmp[m++] = *e;
    }
    for (int j = 0; j < s_map_n; j++)                         // listed ones missing now: kept one window
        if (!taken[j] && s_map[j].seen >= LIST_SEEN && s_map[j].miss == 0) { s_tmp[m] = s_map[j]; s_tmp[m++].miss = 1; }
    qsort(s_tmp, m, sizeof *s_tmp, cmp_lo);
    s_map_n = m < MAX_SIG ? m : MAX_SIG;
    memcpy(s_map, s_tmp, s_map_n * sizeof *s_map);
    s_map_built++;
}
static bool listed(const mon_sig_t *e) { return e->seen >= LIST_SEEN; }
// an entry's offset from the VFO now (it was built at s_map_vfo: its RF stays put when retuned)
static int off_now(int bin, uint32_t vfo) { return (int)rf_at(bin) - (int)vfo; }
static int lo_now(const mon_sig_t *e, uint32_t vfo) { return e->lo_rf ? (int)e->lo_rf - (int)vfo : off_now(e->lo, vfo); }
static int hi_now(const mon_sig_t *e, uint32_t vfo) { return e->hi_rf ? (int)e->hi_rf - (int)vfo : off_now(e->hi + 1, vfo); }

static esp_err_t monitor_get(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");   // the web app, from its own origin
    // streamed through s_rowbuf (the HTTP task's): a whole 16 KB reply failed while the FT8 decoder
    // held the PSRAM; each piece is built under s_mu and sent without it
    hchunk_t h = hc_begin(req, s_rowbuf, sizeof s_rowbuf, "application/json");
    uint32_t vfo = fpga_link_vfo_hz();
    int16_t floor_blk[NBLK];
    xSemaphoreTake(s_mu, portMAX_DELAY);
    bool active = s_active;
    uint32_t spectra = s_spectra, torn = s_torn, errors = s_errors, windows = s_windows, built = s_map_built;
    uint8_t caps = s_caps;
    memcpy(floor_blk, s_floor_blk, sizeof floor_blk);
    xSemaphoreGive(s_mu);
    hc_printf(&h, "{\"active\":%s,\"spectra\":%" PRIu32 ",\"torn\":%" PRIu32 ",\"read_errors\":%" PRIu32
                  ",\"windows\":%" PRIu32 ",\"maps\":%" PRIu32 ",\"cmc\":%s,\"cmc_present\":%s,\"utc\":%s,\"bin_hz\":%.4f,\"vfo_hz\":%" PRIu32 ",\"floor_db\":[",
              active ? "true" : "false", spectra, torn, errors, windows, built,
              fpga_ft8_cmc() ? "true" : "false", (caps & 0x80) ? "true" : "false",
              time_sync_ok() ? "true" : "false", BIN_HZ, vfo);
    for (int i = 0; i < NBLK; i++) hc_printf(&h, "%s%.1f", i ? "," : "", floor_blk[i] / 16.0 * 0.75);
    hc_printf(&h, "],\"signals\":[");
    bool first = true;
    char sig[640];
    for (int i = 0; i < MAX_SIG; i++) {
        int p = 0;
        xSemaphoreTake(s_mu, portMAX_DELAY);
        bool more = i < s_map_n;
        const mon_sig_t *e = &s_map[i];
        if (more && listed(e)) {
            char extra[128] = "";
            int x = 0;
            if (e->side) x += snprintf(extra + x, sizeof extra - x, ",\"sideband\":\"%s\"", e->side);
            if (digital(e->kind)) x += snprintf(extra + x, sizeof extra - x, ",\"count\":%d", e->count);
            if (plan_known()) {
                bp_info_t bp = plan_at((e->lo + e->hi) / 2);
                if (bp.use != BP_NONE)
                    x += snprintf(extra + x, sizeof extra - x, ",\"band\":\"%s\",\"use\":\"%s\"", bp.band, band_plan_use_name(bp.use));
                if (bp.window) x += snprintf(extra + x, sizeof extra - x, ",\"window\":\"%s\"", bp.window);
            }
            p = snprintf(sig, sizeof sig, "%s{\"lo_hz\":%d,\"hi_hz\":%d,\"snr_db\":%.1f,\"busy\":%.2f,\"kind\":\"%s\"%s%s,\"seen\":%d,\"by_second\":[",
                         first ? "" : ",", lo_now(e, vfo), hi_now(e, vfo), e->snr16 / 16.0 * 0.75, e->busy / 100.0,
                         e->kind, extra, e->image ? ",\"image\":true" : "", e->seen);
            for (int k = 0; k < SECS && p < (int)sizeof sig; k++) p += snprintf(sig + p, sizeof sig - p, "%s%d", k ? "," : "", e->h[k]);
            if (p < (int)sizeof sig) p += snprintf(sig + p, sizeof sig - p, "]}");
        }
        xSemaphoreGive(s_mu);
        if (!more) break;
        if (p > 0 && p < (int)sizeof sig) { hc_write(&h, sig, (size_t)p); first = false; }
    }
    hc_printf(&h, "]}");
    return hc_end(&h);
}

// {"cmc":true|false}: the common-mode canceller (design 0.26): lines made after the radio's mixer, the
// same on I and Q, taken out of the spectrum (the waterfall, the band map); saved
static esp_err_t monitor_post(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    char body[64] = { 0 };
    int len = httpd_req_recv(req, body, sizeof(body) - 1);
    if (len <= 0) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "body");
    const char *c = strstr(body, "\"cmc\"");
    if (c) { c += 5; while (*c == ' ' || *c == ':') c++; }   // {"cmc":true} or {"cmc": true}
    if (c && !strncmp(c, "true", 4)) fpga_ft8_set_cmc(true);
    else if (c && !strncmp(c, "false", 5)) fpga_ft8_set_cmc(false);
    else return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "want {\"cmc\":true|false}");
    return monitor_get(req);
}

int fpga_monitor_map(fpga_mon_signal_t *out, int max) {
    if (!s_active || max <= 0) return 0;
    uint32_t vfo = fpga_link_vfo_hz();
    int n = 0;
    xSemaphoreTake(s_mu, portMAX_DELAY);
    for (int i = 0; i < s_map_n && n < max; i++) {
        const mon_sig_t *e = &s_map[i];
        if (!listed(e)) continue;
        out[n++] = (fpga_mon_signal_t){ lo_now(e, vfo), hi_now(e, vfo), e->snr16 / 16.0f * 0.75f, e->busy / 100.0f,
                                        e->kind, e->image };
    }
    xSemaphoreGive(s_mu);
    return n;
}


static esp_err_t spectrum_get(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");   // the web app, from its own origin
    hchunk_t h = hc_begin(req, s_rowbuf, sizeof s_rowbuf, "application/octet-stream");
    for (int half = 0; half < 2 && h.e == ESP_OK; half++) {          // the average, then the floor
        uint8_t *dst = s_rowbuf;
        xSemaphoreTake(s_mu, portMAX_DELAY);
        for (int k = 0; k < NB; k++) dst[k] = (uint8_t)((half ? floor_at(k) : s_avg[k]) >> 4);
        xSemaphoreGive(s_mu);
        h.n = NB;                                                    // the buffer is the reply's next NB bytes
        hc_flush(&h);
    }
    return hc_end(&h);
}

static int query_int(const char *q, const char *key, int def) {
    char v[16];
    return q && httpd_query_key_value(q, key, v, sizeof v) == ESP_OK ? atoi(v) : def;
}

// GET /fpga-monitor/rows?after=S&lo=B&n=N&step=K&flat=F (fpga_monitor.h)
static esp_err_t rows_get(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");   // the web app, from its own origin
    char q[96];
    bool has_q = httpd_req_get_url_query_str(req, q, sizeof q) == ESP_OK;
    const char *qp = has_q ? q : NULL;
    uint32_t after = (uint32_t)query_int(qp, "after", -1);
    int step = query_int(qp, "step", 1), lo = query_int(qp, "lo", 0), n = query_int(qp, "n", NB);
    bool flat = query_int(qp, "flat", 1) != 0;
    int every = query_int(qp, "every", 1);                 // rows in a group (the highest of each bin)
    if (every < 1) every = 1;
    if (every > 8) every = 8;
    if (step < 1) step = 1;
    if (step > 64) step = 64;
    if (lo < 0) lo = 0;
    if (lo > NB - 1) lo = NB - 1;
    if (n < 1) n = 1;
    if (n > (NB - lo) / step) n = (NB - lo) / step;
    if (n < 1) n = 1;
    xSemaphoreTake(s_mu, portMAX_DELAY);
    uint32_t made = s_row_seq;                              // rows 0 .. made - 1 exist
    uint32_t last = made / every * every;                   // groups of `every` rows, whole ones only
    uint32_t oldest = made > NROWS ? made - NROWS : 0;      // the oldest row kept
    uint32_t first = after + 1;                             // the client has row after
    if (after == UINT32_MAX || after >= last || first < oldest)   // none, a reboot, or too old
        first = oldest;
    first = (first + every - 1) / every * every;
    int rows = last > first ? (int)((last - first) / every) : 0;
    int max_rows = 65536 / n;
    if (rows > max_rows) { first = last - (uint32_t)max_rows * every; rows = max_rows; }
    int64_t utc_last = last ? s_row_utc[(last - 1) % NROWS] : 0;   // (row last - 1 is kept: last <= made)
    uint32_t hdr[6] = { last ? last - 1 : 0, (uint32_t)rows | ((uint32_t)n << 16), fpga_link_vfo_hz(),
                        (uint32_t)lo | ((uint32_t)step << 16), (uint32_t)(utc_last / 1000), (uint32_t)(utc_last % 1000) | ((uint32_t)(ROW_MS * every) << 16) };
    xSemaphoreGive(s_mu);
    httpd_resp_set_type(req, "application/octet-stream");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    // Sent a row at a time from one buffer made at start: a 64 KB reply buffer failed while the FT8
    // decoder held most of the PSRAM (a 500 every slot, which the page took for a new VFO).
    esp_err_t e = httpd_resp_send_chunk(req, (const char *)hdr, sizeof hdr);
    for (int r = 0; r < rows && e == ESP_OK; r++) {
        uint8_t *dst = s_rowbuf;
        memset(dst, 0, n);
        xSemaphoreTake(s_mu, portMAX_DELAY);
        for (int g = 0; g < every; g++) {
            const uint8_t *src = s_rows[(first + (uint32_t)r * every + g) % NROWS];
            for (int i = 0; i < n; i++) {
                int k0 = lo + i * step, m = dst[i];
                for (int k = k0; k < k0 + step; k++) {
                    int v = flat ? ((src[k] << 4) - floor_at(k)) / 16 + 32 : src[k];
                    if (v > m) m = v;
                }
                dst[i] = (uint8_t)(m > 255 ? 255 : m);
            }
        }
        xSemaphoreGive(s_mu);
        e = httpd_resp_send_chunk(req, (const char *)dst, n);
    }
    if (e == ESP_OK) e = httpd_resp_send_chunk(req, NULL, 0);
    return e;
}

void fpga_monitor_start(void) {
    s_mu = xSemaphoreCreateMutex();
    if (task_create_caps(monitor_task, "fpga_mon", 4096, NULL, 3, NULL, 0, MALLOC_CAP_SPIRAM) != pdPASS)
        ESP_LOGE(TAG, "no task for the monitor");
    httpd_uri_t uris[] = {
        { .uri = "/fpga-monitor", .method = HTTP_GET, .handler = monitor_get },
        { .uri = "/fpga-monitor", .method = HTTP_POST, .handler = monitor_post },
        { .uri = "/fpga-monitor/spectrum", .method = HTTP_GET, .handler = spectrum_get },
        { .uri = "/fpga-monitor/rows", .method = HTTP_GET, .handler = rows_get },
    };
    for (size_t i = 0; i < sizeof(uris) / sizeof(uris[0]); i++)
        if (ws_server_register_on(ws_server_get_httpd(), &uris[i]) != ESP_OK) ESP_LOGE(TAG, "could not register %s", uris[i].uri);
}
