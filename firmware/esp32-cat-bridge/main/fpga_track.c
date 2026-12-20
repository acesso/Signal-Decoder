// The tracking slots: see fpga_track.h.
#include "fpga_track.h"
#include "task_util.h"

#include <inttypes.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>

#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "fft/kiss_fft.h"
#include "fpga_link.h"
#include "fpga_ft8.h"
#include "fpga_ldpc.h"
#include "fpga_monitor.h"
#include "ft8_rx.h"
#include "ft4_rx.h"
#include "time_sync.h"
#include "track_dec.h"
#include "ft8_tx.h"
#include "tracks.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "http_chunk.h"
#include "freertos/task.h"
#include "ws_server.h"

static const char *TAG = "fpga_track";

#define NSLOT      4
#define R_TRK_ADDR 0x1F
#define R_TRK_DATA 0x27
#define FFT_N      2048
#define NBUF       32768             // samples kept per slot (PSRAM): 2.7 s at 12 kHz, for /fpga-track/iq
#define RING_SAMP  (65536u * 4)      // a slot's DDR3 ring, samples
#define HIST       16                // peak history for the drift (1 s apart)
#define PERIOD_MS  250
// design 0.18's trk_chan rounds down twice (the mixer's / 2^15: -1/2 of its 18-bit LSB, -1/8 at the
// output; the CIC's output shift: -1/2): -0.625 LSB on I and Q, a line ~20 dB over the noise at the
// slot's centre. 0.19 rounds, and has a gain per slot (12 dB steps, CTRL bits 4:3)
#define TRK_DC_018 0.625f
#define IQ_HDR     20                // /fpga-track/iq's header (28 with &v=2: and the first sample's UTC)
#define GAIN_START 2                 // 24 dB: a quiet band's noise ~16 LSB at 3 kHz, a -40 dBFS signal ~5000
#define GAIN_HIGH  20000             // a second's peak over this: a step down
#define GAIN_LOW   3000              // under this for 3 s: a step up (x4 stays under GAIN_HIGH)

typedef struct {
    bool on, follow, autoset;
    uint16_t track;                   // the track it serves (tracks.h), 0 for none
    int64_t read_utc_ms;              // UTC when read_to was read (0: the clock is not set)
    int32_t hz;                       // the centre's offset from the VFO
    int rate;
    uint32_t head;                    // samples made (the FPGA)
    uint32_t read_to;                 // samples read
    int16_t *buf;                     // the last NBUF samples, I Q interleaved, a ring
    uint32_t pos, fill;
    // the last analysis
    bool valid;
    float peak_hz, snr_db, bw_hz, level_dbfs, drift;
    const char *kind;                 // from the map, when auto set it
    float hist_rf[HIST];
    int64_t hist_t[HIST];
    int nhist;
    uint8_t spec[FFT_N];
    float want;                       // follow: the followed signal's offset from the centre, Hz
    float avg[FFT_N / 2];             // the middle half's power, averaged over a few seconds (the width)
    int navg;
    int gain;                         // 0..3, 12 dB steps (0.19)
    int peak_abs, low_secs;           // the last second's largest |I| or |Q|; seconds it stayed low
    uint32_t gain_at;                 // the sample the gain last changed at: the analysis waits for FFT_N after
} slot_t;

EXT_RAM_BSS_ATTR static slot_t s_slot[NSLOT];       // PSRAM: internal RAM is the Wi-Fi's and the server's
static SemaphoreHandle_t s_mu;
static bool s_active, s_auto;
static bool s_gain_ok;                // the design has the slots' gain and rounding (0.19 and later)
static float s_dc;                    // what to add to each sample: 0.18's DC, else 0
static kiss_fft_cfg s_cfg;
static kiss_fft_cpx *s_in, *s_out;
EXT_RAM_BSS_ATTR static float s_win[FFT_N];
EXT_RAM_BSS_ATTR static float s_p[FFT_N], s_m[FFT_N / 2];   // slot_analyse's scratch (under s_mu)
static uint8_t *s_blk;                // ring blocks read (PSRAM)

// the zoom: one slot as a fine waterfall for the page (2048-point FFTs, 75 % overlapped, the clean
// middle half: 1024 bins of rate / 2048 Hz), in the monitor rows' flat units (0.75 dB, the floor at 32)
#define ZROWS      64
#define ZBINS      (FFT_N / 2)
#define ZLEASE_US  10000000          // let go when no page has read it for 10 s
EXT_RAM_BSS_ATTR static uint8_t s_zrows[ZROWS][ZBINS];
// the HTTP task's reply buffer (the server runs one task): replies stream through it (http_chunk.h),
// as a whole-reply allocation failed while the FT8 decoder held the PSRAM
EXT_RAM_BSS_ATTR static uint8_t s_http[4096];
static int64_t  s_zutc[ZROWS];        // ms
static uint32_t s_zseq, s_zstart;     // rows made; the first since the last retune
static int      s_zslot = -1;
static uint32_t s_znext;              // the next row's first sample
static float    s_zfloor;             // dB, a running median of the rows
static int64_t  s_zlease;
#define MAX_BLOCKS 128               // per read: 4096 samples

static int dec_of(int rate) { return rate >= 12000 ? 0 : rate >= 6000 ? 1 : 2; }   // 12, 6, 3 kHz
static int rate_of(int dec) { return 12000 >> dec; }

static bool design_ok(void) {
    uint8_t id[4] = { 0 };
    if (fpga_link_read(0x00, id, 4) != ESP_OK || id[0] != 0x42 || id[1] != 0x33 || !(id[2] > 0 || id[3] >= 18)) return false;
    if (id[2] > 0 || id[3] >= 23) {                           // CAPS (0x4F) bit 1: a design may leave the slots out
        uint8_t caps = 0;
        if (fpga_link_read(0x4F, &caps, 1) != ESP_OK || !(caps & 0x02)) return false;
    }
    s_gain_ok = id[2] > 0 || id[3] >= 19;
    s_dc = s_gain_ok ? 0.0f : TRK_DC_018;
    return true;
}

// the slot's CTRL and NCO in one write through the window (TRK_DATA steps on)
static void slot_write(int k) {
    slot_t *s = &s_slot[k];
    if (!s_gain_ok) s->gain = 0;
    int64_t f = s->hz;
    uint32_t inc = (uint32_t)(int64_t)llround((double)f / 96000.0 * 4294967296.0);
    uint8_t a = (uint8_t)(k << 4), d[5] = { (uint8_t)((s->on ? 1 : 0) | (dec_of(s->rate) << 1) | (s_gain_ok ? s->gain << 3 : 0)),
                                            (uint8_t)(inc >> 24), (uint8_t)(inc >> 16), (uint8_t)(inc >> 8), (uint8_t)inc };
    fpga_link_window_take();
    fpga_link_write(R_TRK_ADDR, &a, 1);
    fpga_link_write(R_TRK_DATA, d, 5);
    fpga_link_window_give();
}

static uint32_t slot_head(int k) {
    uint8_t a = (uint8_t)(k << 4 | 5), h[4] = { 0 };
    fpga_link_window_take();
    bool ok = fpga_link_write(R_TRK_ADDR, &a, 1) == ESP_OK && fpga_link_read(R_TRK_DATA, h, 4) == ESP_OK;
    fpga_link_window_give();
    if (!ok) return 0;
    return (uint32_t)h[0] << 24 | h[1] << 16 | h[2] << 8 | h[3];
}

static void slot_reset_buf(slot_t *s) { s->gain_at = s->read_to; s->pos = s->fill = 0; s->valid = false; s->nhist = 0; s->navg = 0; s->want = 0; }

// the slot's new samples from its DDR3 ring into its buffer
static void slot_read(int k) {
    slot_t *s = &s_slot[k];
    uint32_t head = slot_head(k);
    s->head = head;
    // more than the buffer behind (a stall: flash writes hold the cache, an OTA): what is older is lost
    // anyway, so skip to the last NBUF; and a tick between reads while catching up, so a slot that fell
    // behind cannot hold core 0 past IDLE0's watchdog (an app upload reset the S3 that way, 2026-12-09)
    if (head - s->read_to > NBUF) s->read_to = head - (head > NBUF ? NBUF : head);
    for (bool first = true; s->read_to != head; first = false) {
        if (!first) vTaskDelay(1);
        uint32_t b0 = s->read_to / 32, b1 = (head - 1) / 32;     // 32 samples a block
        uint32_t nb = b1 - b0 + 1;
        if (nb > MAX_BLOCKS) nb = MAX_BLOCKS;
        if (fpga_link_ring_read((uint8_t)(k + 1), b0, s_blk, nb, NULL) != ESP_OK) return;
        uint32_t end = (b0 + nb) * 32 < head ? (b0 + nb) * 32 : head;
        for (uint32_t n = s->read_to; n != end; n++) {
            const int16_t *p = (const int16_t *)(s_blk + (n - b0 * 32) * 4);
            s->buf[2 * s->pos] = p[0];
            s->buf[2 * s->pos + 1] = p[1];
            int m = abs(p[0]) > abs(p[1]) ? abs(p[0]) : abs(p[1]);
            if (m > s->peak_abs) s->peak_abs = m;
            s->pos = (s->pos + 1) % NBUF;
            if (s->fill < NBUF) s->fill++;
        }
        s->read_to = end;
    }
    struct timeval tv;
    gettimeofday(&tv, NULL);
    s->read_utc_ms = time_sync_ok() ? (int64_t)tv.tv_sec * 1000 + tv.tv_usec / 1000 : 0;
}

// the last FFT_N samples: peak, SNR, width, level, drift
static void slot_analyse(int k, uint32_t vfo) {
    slot_t *s = &s_slot[k];
    // the gain (0.19): a step down when the last second's peak nears full scale, up after 3 quiet
    // seconds; the samples made before the change are not mixed into an FFT with those after it
    if (s_gain_ok) {
        int g = s->gain;
        if (s->peak_abs > GAIN_HIGH) { if (g > 0) g--; s->low_secs = 0; }
        else if (s->peak_abs < GAIN_LOW) { if (++s->low_secs >= 3 && g < 3) g++; }
        else s->low_secs = 0;
        s->peak_abs = 0;
        if (g != s->gain) {
            s->gain = g; s->low_secs = 0;
            slot_write(k);
            s->gain_at = s->head + 64;                        // past the samples made before the write
        }
    }
    if (s->fill < FFT_N || (int32_t)(s->read_to - s->gain_at) < FFT_N) return;
    const float sc = 1.0f / (32768.0f * (float)(1 << (2 * s->gain)));   // to full scale at the input
    double pw = 0;
    for (int i = 0; i < FFT_N; i++) {
        uint32_t at = (s->pos + NBUF - FFT_N + i) % NBUF;
        float x = (s->buf[2 * at] + s_dc) * sc, y = (s->buf[2 * at + 1] + s_dc) * sc;
        pw += x * x + y * y;
        s_in[i].r = x * s_win[i];
        s_in[i].i = y * s_win[i];
    }
    kiss_fft(s_cfg, s_in, s_out);
    float *p = s_p, *m = s_m;
    for (int i = 0; i < FFT_N; i++) {                         // shifted: bin 0 at -rate/2
        kiss_fft_cpx c = s_out[(i + FFT_N / 2) % FFT_N];
        p[i] = c.r * c.r + c.i * c.i + 1e-20f;
        float db = 10.0f * log10f(p[i]);
        int v = (int)lroundf((db + 140.0f) * 2.0f);
        s->spec[i] = (uint8_t)(v < 0 ? 0 : v > 255 ? 255 : v);
    }
    // the middle half (the CIC's clean part): the peak and the median
    int lo = FFT_N / 4, hi = 3 * FFT_N / 4, pk = lo;
    for (int i = lo; i < hi; i++) { m[i - lo] = p[i]; if (p[i] > p[pk]) pk = i; }
    for (int a = 1; a < FFT_N / 2; a++)                       // insertion sort is fine once a second
        for (int b = a; b > 0 && m[b - 1] > m[b]; b--) { float t = m[b]; m[b] = m[b - 1]; m[b - 1] = t; }
    float med = m[FFT_N / 4];
    float bin = (float)s->rate / FFT_N;
    if (s->follow) {                                          // the peak near the followed one, not the strongest:
        int c = (int)lroundf(s->want / bin) + FFT_N / 2;      // a louder signal coming into the slot is not taken
        int w = (int)(30.0f / bin) > 4 ? (int)(30.0f / bin) : 4;
        int a0 = c - w > lo ? c - w : lo, a1 = c + w < hi - 1 ? c + w : hi - 1;
        pk = a0;
        for (int i = a0; i <= a1; i++) if (p[i] > p[pk]) pk = i;
    }
    float frac = 0;
    if (pk > lo && pk < hi - 1) {                             // parabolic, on dB
        float a = 10 * log10f(p[pk - 1]), b = 10 * log10f(p[pk]), c = 10 * log10f(p[pk + 1]);
        float den = a - 2 * b + c;
        if (den != 0) frac = 0.5f * (a - c) / den;
    }
    // the width: one FFT of noise has dozens of bins 6 dB over its median, so it comes from the
    // power averaged over ~4 s, grown out from the averaged peak while the bins stay 6 dB over the
    // averaged median, across gaps up to ~50 Hz (a voice's spectrum has holes)
    float *a = s->avg;
    for (int i = 0; i < FFT_N / 2; i++) a[i] = s->navg ? 0.75f * a[i] + 0.25f * p[lo + i] : p[lo + i];
    if (s->navg < 1000) s->navg++;
    for (int i = 0; i < FFT_N / 2; i++) m[i] = a[i];
    for (int x = 1; x < FFT_N / 2; x++)
        for (int b = x; b > 0 && m[b - 1] > m[b]; b--) { float t = m[b]; m[b] = m[b - 1]; m[b - 1] = t; }
    float amed = m[FFT_N / 4];
    int apk = 0;
    for (int i = 1; i < FFT_N / 2; i++) if (a[i] > a[apk]) apk = i;
    int gap = (int)(50.0f / bin) > 2 ? (int)(50.0f / bin) : 2, occ_lo = -1, occ_hi = -1;
    if (a[apk] > amed * 4) {
        occ_lo = occ_hi = apk;
        for (int i = apk - 1, miss = 0; i >= 0 && miss <= gap; i--) { if (a[i] > amed * 4) { occ_lo = i; miss = 0; } else miss++; }
        for (int i = apk + 1, miss = 0; i < FFT_N / 2 && miss <= gap; i++) { if (a[i] > amed * 4) { occ_hi = i; miss = 0; } else miss++; }
    }
    s->peak_hz = (pk + frac - FFT_N / 2) * bin;
    s->snr_db = 10 * log10f(p[pk] / med);
    s->bw_hz = occ_lo < 0 ? 0 : (occ_hi - occ_lo + 1) * bin;
    s->level_dbfs = 10 * log10f((float)(pw / FFT_N) + 1e-20f);
    s->valid = true;
    // the drift: a line through the peak's RF frequency over the last HIST seconds
    float rf = (float)vfo + s->hz + s->peak_hz;
    if (s->nhist == HIST) { memmove(s->hist_rf, s->hist_rf + 1, (HIST - 1) * sizeof(float)); memmove(s->hist_t, s->hist_t + 1, (HIST - 1) * sizeof(int64_t)); s->nhist--; }
    s->hist_rf[s->nhist] = rf - (float)vfo;                   // offsets: floats keep their Hz
    s->hist_t[s->nhist] = esp_timer_get_time();
    s->nhist++;
    s->drift = 0;
    if (s->nhist >= 10 && s->snr_db >= 10) {        // fewer seconds: the peak's jitter is the slope
        double st = 0, sf = 0, stt = 0, stf = 0;
        for (int i = 0; i < s->nhist; i++) {
            double t = (s->hist_t[i] - s->hist_t[0]) / 6e7, f = s->hist_rf[i];   // minutes
            st += t; sf += f; stt += t * t; stf += t * f;
        }
        double den = s->nhist * stt - st * st;
        if (den > 0) s->drift = (float)((s->nhist * stf - st * sf) / den);
    }
    // follow: the peak out of the middle quarter: re-centre on it (a clear peak only)
    if (s->follow && s->snr_db >= 10) s->want = s->peak_hz;
    if (s->follow && fabsf(s->want) > s->rate / 8.0f) {
        s->hz += (int32_t)lroundf(s->want);
        slot_write(k);
        slot_reset_buf(s);
        s->read_to = s->head;
    }
}

// auto: the map's strongest SSB, CW and data signals that are not images, one a slot (the digital
// sub-bands have their own decoders; carriers are not worth a slot)
static track_t s_tr[TRACKS_MAX];               // the scheduler's copy (under s_mu)
static int s_ntr;
// a signal at RF f inside a track auto tracking should leave alone: "skip auto", or one with a slot
static bool in_track(uint32_t f) {
    for (int i = 0; i < s_ntr; i++)
        if (f >= s_tr[i].lo && f <= s_tr[i].hi && (s_tr[i].skip || s_tr[i].active)) return true;
    return false;
}

static void auto_assign(void) {
    fpga_mon_signal_t *m = heap_caps_malloc(sizeof(fpga_mon_signal_t) * 64, MALLOC_CAP_SPIRAM);
    if (!m) return;
    int n = fpga_monitor_map(m, 64);
    uint32_t vfo = fpga_link_vfo_hz();
    for (int i = 0; i < n; i++)                               // the tracks' ranges: not auto's
        if (vfo && in_track(vfo + (m[i].lo_hz + m[i].hi_hz) / 2)) m[i].image = true;
    int pick[NSLOT], np = 0;
    bool used[64] = { false };
    for (int r = 0; r < NSLOT; r++) {                          // the strongest left, each time
        int best = -1;
        for (int i = 0; i < n; i++) {
            bool want = !strcmp(m[i].kind, "ssb") || !strcmp(m[i].kind, "cw") || !strcmp(m[i].kind, "data");
            if (used[i] || m[i].image || !want || m[i].snr_db < 10) continue;
            if (best < 0 || m[i].snr_db > m[best].snr_db) best = i;
        }
        if (best < 0) break;
        used[best] = true;
        pick[np++] = best;
    }
    bool kept[NSLOT] = { false }, taken[64] = { false };
    for (int k = 0; k < NSLOT; k++) {                          // an auto slot on a picked signal keeps it
        slot_t *s = &s_slot[k];
        if (!s->autoset || !s->on) continue;
        for (int j = 0; j < np; j++) {
            fpga_mon_signal_t *g = &m[pick[j]];
            if (!taken[pick[j]] && abs((g->lo_hz + g->hi_hz) / 2 - s->hz) <= s->rate / 4) { kept[k] = true; taken[pick[j]] = true; s->kind = g->kind; break; }
        }
    }
    for (int j = 0; j < np; j++) {
        if (taken[pick[j]]) continue;
        for (int k = 0; k < NSLOT; k++) {
            slot_t *s = &s_slot[k];
            if (kept[k] || (s->on && !s->autoset)) continue;   // a slot set by hand is the user's
            fpga_mon_signal_t *g = &m[pick[j]];
            int w = g->hi_hz - g->lo_hz;
            s->rate = w <= 1200 ? 3000 : w <= 2800 ? 6000 : 12000;
            s->hz = (g->lo_hz + g->hi_hz) / 2;
            s->gain = GAIN_START; s->low_secs = 0;
            s->on = s->autoset = s->follow = true;
            s->kind = g->kind;
            slot_reset_buf(s);
            s->read_to = s->head = slot_head(k);
            slot_write(k);
            kept[k] = true;
            ESP_LOGI(TAG, "auto: slot %d on %+d Hz at %d Hz (%s, %.0f dB)", k, (int)s->hz, s->rate, g->kind, g->snr_db);
            break;
        }
    }
    for (int k = 0; k < NSLOT; k++)                            // auto slots with nothing left: off
        if (s_slot[k].autoset && s_slot[k].on && !kept[k]) { s_slot[k].on = false; slot_write(k); }
    free(m);
}

// ── the tracks' slots (tracks.h): every second, in the tracks' order: a track that wants a slot keeps
// its own or takes a free one, then an auto one, then the zoom's; the rest wait. One FT8 track
// decoding on the S3 or the FPGA holds the FT8 channel's dial.
static const char *type_kind(const char *t) {
    static const char *const K[] = { "ft8", "ft4", "js8", "wspr", "ssb", "cw", "rtty", "mfsk", "psk", "sstv", "data", "unknown" };
    for (size_t i = 0; i < sizeof K / sizeof *K; i++) if (!strcmp(t, K[i])) return K[i];
    return "unknown";
}
static int rate_for(const track_t *t) {
    if (tracks_type_ft(t->type)) return 12000;             // the browser's FT8/FT4 decoder: a 12 kHz stream
    uint32_t w = t->hi - t->lo;
    if (!strcmp(t->type, "sstv")) return w <= 2800 ? 6000 : 12000;   // its audio reaches 2.3 kHz: 3 kHz is too narrow
    return w <= 1200 ? 3000 : w <= 2800 ? 6000 : 12000;
}
static void slot_take(int k, const track_t *t, int32_t hz, int rate) {
    slot_t *s = &s_slot[k];
    if (k == s_zslot) s_zslot = -1;                           // the zoom's: the page asks for another
    s->track = t->id;
    s->autoset = false;
    s->hz = hz; s->rate = rate; s->follow = t->follow;
    if (!s->on) { s->gain = GAIN_START; s->low_secs = 0; }
    s->on = true;
    s->kind = type_kind(t->type);
    slot_reset_buf(s);
    slot_write(k);
    s->read_to = s->head = slot_head(k);
}
static int s_slots_used;
static uint16_t s_ft8_track;
static uint16_t s_ft8_ch[4];                                  // each FT8 channel's track (design 0.27: 3 channels)
static bool s_ft4_ch[4];                                      // its track is FT4 (ft4_rx.c decodes it)
void fpga_track_capacity(int *slots_used, int *slots_max, uint16_t *ft8_track) {
    *slots_used = s_slots_used; *slots_max = s_active ? NSLOT : 0; *ft8_track = s_ft8_track;   // none in a design without them
}
int fpga_track_channel_of(uint16_t id) {
    int n = fpga_ft8_channels();
    for (int k = 0; id && k < n && k < 4; k++) if (s_ft8_ch[k] == id) return k;
    return -1;
}
uint16_t fpga_track_ft4_track(int ch) { return ch > 0 && ch < 4 && s_ft4_ch[ch] ? s_ft8_ch[ch] : 0; }
int fpga_track_ft8_channels(uint16_t *tracks, int max) {
    int n = fpga_ft8_channels();
    if (n > 4) n = 4;
    for (int k = 0; k < n && k < max; k++) tracks[k] = s_ft8_ch[k];
    return n;
}
// an FT4 track decoding on the S3: on an FT8 channel past the first (ft4_rx.c reads its samples)
static bool ft4_s3(const track_t *t) { return !strcmp(t->type, "ft4") && t->dec && t->engine == TRACK_ENG_S3; }
// a track on an FT8 channel: FT8 decoding on the S3 or the FPGA, or FT4 on the S3
static bool on_ft8_channel(const track_t *t) {
    return (!strcmp(t->type, "ft8") && t->dec && t->engine != TRACK_ENG_BROWSER) || ft4_s3(t);
}

// a track the I/Q span does not reach (the VFO moved away): no slot, no decoder, no FT8 channel. Its
// middle within ±46 kHz of the VFO; a track on an FT8 channel: its dial within the channel's reach
static bool track_out(const track_t *t, uint32_t vfo) {
    if (!vfo) return false;                                  // no VFO yet: nothing to rule out
    if (on_ft8_channel(t)) return !fpga_ft8_in_reach(t->lo);
    int32_t c = (int32_t)((t->lo + t->hi) / 2) - (int32_t)vfo;
    return c < -46000 || c > 46000;
}

static void tracks_alloc(void) {
    s_ntr = tracks_copy(s_tr, TRACKS_MAX);
    uint32_t vfo = fpga_link_vfo_hz();
    static track_t near[TRACKS_MAX];                          // the S3's CW, RTTY and PSK decoders: tracks in reach only
    bool out[TRACKS_MAX];
    for (int i = 0; i < s_ntr; i++) {
        out[i] = track_out(&s_tr[i], vfo);
        near[i] = s_tr[i];
        if (out[i]) near[i].dec = false;
    }
    track_dec_sync(near, s_ntr);
    bool keep[NSLOT] = { false };
    static uint16_t ft8_owner;
    // the FT8 channels: the first (its samples feed the deep pass, the FPGA engine runs there) to the
    // first FT8 track on the FPGA engine, else the first on the S3; the others (design 0.27) in order.
    // FT4 tracks on the S3 only past the first (channel 1 is the FT8 receiver's). Only tracks in reach
    // of the VFO: one the VFO left frees its channel
    int nch = fpga_ft8_channels(), nc = nch < 1 ? 1 : nch > 4 ? 4 : nch;
    uint16_t chan[4] = { 0 };
    // the TX tracks first (ft8_tx.h): FT8's on the first channel (the automation's decodes, the deep
    // pass), FT4's on the first free one past it
    const uint16_t tx8 = ft8_tx_track(FT8_TX_FT8), tx4 = ft8_tx_track(FT8_TX_FT4);
    for (int i = 0; i < s_ntr; i++) {
        if (out[i] || !on_ft8_channel(&s_tr[i])) continue;
        if (s_tr[i].id == tx8 && !strcmp(s_tr[i].type, "ft8")) chan[0] = tx8;
        if (s_tr[i].id == tx4 && ft4_s3(&s_tr[i]) && nc > 1) chan[1] = tx4;
    }
    for (int i = 0; i < s_ntr && !chan[0]; i++)
        if (!out[i] && !strcmp(s_tr[i].type, "ft8") && s_tr[i].dec && s_tr[i].engine == TRACK_ENG_FPGA && fpga_ldpc_present())
            chan[0] = s_tr[i].id;
    for (int i = 0; i < s_ntr; i++) {
        const track_t *t = &s_tr[i];
        if (out[i] || !on_ft8_channel(t)) continue;
        bool has = false;
        for (int k = 0; k < nc; k++) has |= chan[k] == t->id;
        for (int k = ft4_s3(t) ? 1 : 0; k < nc && !has; k++) if (!chan[k]) { chan[k] = t->id; break; }
    }
    bool ft4ch[4] = { false };
    for (int k = 1; k < nc; k++)
        for (int i = 0; i < s_ntr; i++) if (chan[k] && s_tr[i].id == chan[k]) ft4ch[k] = ft4_s3(&s_tr[i]);
    uint16_t owner = chan[0];
    if (owner != ft8_owner) {                                 // a new FT8 track on the S3/FPGA: the receiver on it
        ft8_owner = owner;
        if (owner) ft8_rx_use_fpga();
    }
    for (int i = 0; i < s_ntr; i++) {
        const track_t *t = &s_tr[i];
        char st[128];                                         // kept to 64 (tracks.c)
        int slot = -1;
        bool s3dec = t->dec && t->engine == TRACK_ENG_S3 && track_dec_type(t->type);
        bool want = t->active || t->rec || (t->dec && t->engine == TRACK_ENG_BROWSER) || s3dec;
        int32_t c = vfo ? (int32_t)((t->lo + t->hi) / 2) - (int32_t)vfo : 0;
        int rate = rate_for(t);
        for (int k = 0; k < NSLOT; k++) if (s_slot[k].on && s_slot[k].track == t->id) slot = k;
        bool ft8ch = on_ft8_channel(t);                       // on an FT8 channel: no slot needed
        if (out[i]) { slot = -1; snprintf(st, sizeof st, "out of the I/Q span (±46 kHz of the VFO)"); }
        else if (!want) { slot = -1; snprintf(st, sizeof st, "idle"); }
        else if (!s_active) { slot = -1; snprintf(st, sizeof st, "%s", ft8ch ? "" : vfo && (c < -46000 || c > 46000)
                                                   ? "out of reach (±46 kHz of the VFO)" : fpga_link_present()
                                                   ? "no tracking slots in this FPGA design" : "no FPGA"); }
        else if (!vfo) { slot = -1; snprintf(st, sizeof st, "no VFO (CAT or manual)"); }
        else if (c < -46000 || c > 46000) { slot = -1; snprintf(st, sizeof st, "out of reach (the slots: ±46 kHz of the VFO)"); }
        else {
            if (slot < 0) {
                for (int k = 0; k < NSLOT && slot < 0; k++) if (!s_slot[k].on && !keep[k]) slot = k;
                for (int k = 0; k < NSLOT && slot < 0; k++) if (s_slot[k].on && s_slot[k].autoset && !keep[k]) slot = k;
                if (slot < 0 && s_zslot >= 0 && !keep[s_zslot]) slot = s_zslot;
                if (slot >= 0) slot_take(slot, t, c, rate);
            } else {
                slot_t *s = &s_slot[slot];
                int32_t lo = (int32_t)t->lo - (int32_t)vfo, hi = (int32_t)t->hi - (int32_t)vfo;
                // retuned or edited: back on the track (a following slot may wander inside its range)
                if (s->rate != rate || s->follow != t->follow || (!t->follow && s->hz != c) || s->hz < lo || s->hz > hi)
                    slot_take(slot, t, c, rate);
            }
            if (slot >= 0) snprintf(st, sizeof st, "slot %d", slot);
            else snprintf(st, sizeof st, "waiting for a slot");
        }
        if (slot >= 0) keep[slot] = true;
        if (out[i]) ;                                          // its line says it all
        else if (s3dec) {                                      // the S3's CW, RTTY or PSK
            size_t l = strlen(st);
            snprintf(st + l, sizeof st - l, track_dec_running(t->id) ? " · S3 decoder"
                                                                    : " · all %d S3 decoders in use", TRACK_DEC_MAX);
        } else if (ft8ch) {                                    // the S3/FPGA FT8 decoder
            size_t l = strlen(st);
            const char *sep = l ? " · " : "";                 // without slots there is no slot part before it
            int k = -1;
            for (int j = 0; j < 4; j++) if (chan[j] == t->id) k = j;
            char why[64];
            const bool ft4 = ft4_s3(t);
            if (!fpga_ft8_active()) snprintf(why, sizeof why, "no FT8 channel in this design");
            else if (ft4 && nch < 2) snprintf(why, sizeof why, "FT4 needs the ft8 design (channels 2 and 3)");
            else if (k < 0) snprintf(why, sizeof why, ft4 ? "FT8 channels 2 and 3 in use" : nch > 1 ? "all %d FT8 channels in use"
                                                                                     : "the FT8 channel is on another track", nch);
            else if (ft4 && !ft4_rx_is_on()) snprintf(why, sizeof why, "the FT4 receiver is off");
            else if (ft4 && fpga_ft8_channel_out(k)) snprintf(why, sizeof why, "FT8 channel %d: out of reach", k + 1);
            else if (ft4) snprintf(why, sizeof why, "FT8 channel %d · S3 FT4 decode%s", k + 1, ft4_rx_deep() ? " (quick + deep)" : "");
            else if (!ft8_rx_is_on()) snprintf(why, sizeof why, "the FT8 receiver is off");
            else if (fpga_ft8_channel_out(k)) snprintf(why, sizeof why, "FT8 channel %d: out of reach", k + 1);
            else if (k > 0) snprintf(why, sizeof why, "FT8 channel %d · S3 quick decode%s", k + 1,
                                     t->engine == TRACK_ENG_FPGA ? " (FPGA engine: ch 1)" : "");
            else snprintf(why, sizeof why, nch > 1 ? "FT8 channel 1%s" : "FT8 channel%s",
                          t->engine == TRACK_ENG_FPGA && !fpga_ldpc_present() ? " (FPGA engine: ft8 design)" : "");
            snprintf(st + l, sizeof st - l, "%s%s", sep, why);
        }
        tracks_set_runtime(t->id, slot, st, out[i]);
    }
    s_slots_used = 0;
    for (int k = 0; k < NSLOT; k++) s_slots_used += keep[k];
    s_ft8_track = owner;
    memcpy(s_ft8_ch, chan, sizeof s_ft8_ch);
    memcpy(s_ft4_ch, ft4ch, sizeof s_ft4_ch);
    if (ft4ch[1] || ft4ch[2] || ft4ch[3]) ft4_rx_need();
    uint32_t dial = 0;
    for (int i = 0; i < s_ntr; i++) if (s_tr[i].id == owner) dial = s_tr[i].lo;
    fpga_ft8_set_track_dial(dial);
    for (int k = 1; k < nch && k < 4; k++) {                   // the other channels: their tracks' dials
        uint32_t d = 0;
        for (int i = 0; i < s_ntr; i++) if (chan[k] && s_tr[i].id == chan[k]) d = s_tr[i].lo;
        fpga_ft8_set_channel_dial(k, d);
    }
    if (owner) {                                              // the FPGA engine: ft8_deep's BP on the FPGA
        for (int i = 0; i < s_ntr; i++)
            if (s_tr[i].id == owner && fpga_ldpc_present()) fpga_ldpc_set_use(s_tr[i].engine == TRACK_ENG_FPGA);
    }
    for (int k = 0; k < NSLOT && s_active; k++)                // a deleted or idle track's slot: off
        if (s_slot[k].track && !keep[k]) { s_slot[k].track = 0; s_slot[k].on = false; s_slot[k].kind = NULL; slot_write(k); }
}

static void zoom_rows(void) {
    if (s_zslot < 0) return;
    slot_t *s = &s_slot[s_zslot];
    const float sc = 1.0f / (32768.0f * (float)(1 << (2 * s->gain)));
    if ((int32_t)(s->gain_at - s_znext) > 0) s_znext = s->gain_at;   // samples at an older gain: skipped (they read 12 dB off)
    while ((int32_t)(s->read_to - s_znext) >= FFT_N) {
        uint32_t back = s->read_to - s_znext;
        if (back > s->fill) { s_znext = s->read_to - (s->fill < FFT_N ? s->fill : FFT_N); if (s->fill < FFT_N) return; continue; }
        for (int i = 0; i < FFT_N; i++) {
            uint32_t at = (s->pos + NBUF - back + i) % NBUF;
            s_in[i].r = (s->buf[2 * at] + s_dc) * sc * s_win[i];
            s_in[i].i = (s->buf[2 * at + 1] + s_dc) * sc * s_win[i];
        }
        kiss_fft(s_cfg, s_in, s_out);
        float *db = s_p;                                      // the middle half, low to high
        int hist[256] = { 0 };
        for (int i = 0; i < ZBINS; i++) {
            kiss_fft_cpx c = s_out[(i + FFT_N / 4 + FFT_N / 2) % FFT_N];
            db[i] = 10.0f * log10f(c.r * c.r + c.i * c.i + 1e-20f);
            int q = (int)((db[i] + 160.0f) * 2.0f);
            hist[q < 0 ? 0 : q > 255 ? 255 : q]++;
        }
        int acc = 0, q = 0;
        while (q < 255 && (acc += hist[q]) < ZBINS / 2) q++;
        float med = q / 2.0f - 160.0f;
        s_zfloor = s_zseq == s_zstart ? med : s_zfloor + 0.1f * (med - s_zfloor);
        uint8_t *row = s_zrows[s_zseq % ZROWS];
        for (int i = 0; i < ZBINS; i++) {
            int v = (int)lroundf((db[i] - s_zfloor) / 0.75f) + 32;
            row[i] = (uint8_t)(v < 0 ? 0 : v > 255 ? 255 : v);
        }
        struct timeval tv;
        gettimeofday(&tv, NULL);
        s_zutc[s_zseq % ZROWS] = (int64_t)tv.tv_sec * 1000 + tv.tv_usec / 1000 - (int64_t)(back - FFT_N / 2) * 1000 / s->rate;
        s_zseq++;
        s_znext += FFT_N / 4;
    }
}

static void zoom_off(void) {
    if (s_zslot < 0) return;
    slot_t *s = &s_slot[s_zslot];
    s->on = false;
    if (s_active) slot_write(s_zslot);
    s_zslot = -1;
}

static void dec_feed(int k, uint32_t before, uint32_t vfo);
static void track_task(void *arg) {
    int64_t next_an = 0, next_auto = 0, next_trk = 0;
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(PERIOD_MS));
        if (!s_active) {
            static int wait;
            if (++wait >= 20) {                                // every 5 s
                wait = 0;
                if (fpga_link_present() && design_ok()) {
                    xSemaphoreTake(s_mu, portMAX_DELAY);
                    for (int k = 0; k < NSLOT; k++) { slot_write(k); s_slot[k].read_to = s_slot[k].head = slot_head(k); }
                    s_active = true;
                    xSemaphoreGive(s_mu);
                    ESP_LOGI(TAG, "the FPGA has the tracking slots (0.18 or later)");
                }
            }
            if (!s_active) {                                   // no slots: the FT8 channel and the states still
                int64_t now = esp_timer_get_time();
                static int64_t next;
                if (now >= next) { next = now + 1000000; xSemaphoreTake(s_mu, portMAX_DELAY); tracks_alloc(); xSemaphoreGive(s_mu); }
            }
            continue;
        }
        int64_t now = esp_timer_get_time();
        xSemaphoreTake(s_mu, portMAX_DELAY);
        if (!design_ok()) { s_active = false; xSemaphoreGive(s_mu); ESP_LOGW(TAG, "the FPGA lost the slots (reloaded?)"); continue; }
        // a reload with the same design starts its slots off: write them again when one reads off
        uint32_t vfo_now = fpga_link_vfo_hz();
        for (int k = 0; k < NSLOT; k++) {
            if (!s_slot[k].on) continue;
            uint8_t a = (uint8_t)(k << 4), c = 0;
            fpga_link_window_take();
            bool rd = fpga_link_write(R_TRK_ADDR, &a, 1) == ESP_OK && fpga_link_read(R_TRK_DATA, &c, 1) == ESP_OK;
            fpga_link_window_give();
            if (rd && !(c & 1)) {
                slot_write(k);
                s_slot[k].read_to = s_slot[k].head = slot_head(k);
                slot_reset_buf(&s_slot[k]);
            }
            uint32_t before = s_slot[k].read_to;
            slot_read(k);
            if (s_slot[k].track && vfo_now) dec_feed(k, before, vfo_now);
        }
        if (now >= next_an) {
            next_an = now + 1000000;
            uint32_t vfo = fpga_link_vfo_hz();
            for (int k = 0; k < NSLOT; k++) if (s_slot[k].on) slot_analyse(k, vfo);
        }
        if (now >= next_trk) { next_trk = now + 1000000; tracks_alloc(); }
        if (s_auto && now >= next_auto) { next_auto = now + 15000000; auto_assign(); }
        if (s_zslot >= 0 && now > s_zlease) { ESP_LOGI(TAG, "zoom: no reader, slot %d let go", s_zslot); zoom_off(); }
        zoom_rows();
        xSemaphoreGive(s_mu);
    }
}

// a slot's samples read just now, to its track's S3 decoder (track_dec.c)
static void dec_feed(int k, uint32_t before, uint32_t vfo) {
    slot_t *s = &s_slot[k];
    if (!track_dec_running(s->track)) return;
    uint32_t n = s->read_to - before;
    if (n > s->fill) n = s->fill;                            // a retune starts the buffer again
    if (!n) return;
    const track_t *t = NULL;
    for (int i = 0; i < s_ntr; i++) if (s_tr[i].id == s->track) t = &s_tr[i];
    if (!t) return;
    int64_t c = (int64_t)vfo + s->hz;                       // the slot's centre, RF
    float lo = (float)((int64_t)t->lo - c), hi = (float)((int64_t)t->hi - c);
    uint32_t start = (s->pos + NBUF - n) % NBUF, first = NBUF - start < n ? NBUF - start : n;
    track_dec_feed(t->id, s->buf + 2 * start, (int)first, s->rate, lo, hi, (uint32_t)c);
    if (first < n) track_dec_feed(t->id, s->buf, (int)(n - first), s->rate, lo, hi, (uint32_t)c);
}

// ── the web side ──
static esp_err_t track_get(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");   // the web app, from its own origin
    char *b = (char *)s_http;                                 // (3072 of it)
    uint32_t vfo = fpga_link_vfo_hz();
    xSemaphoreTake(s_mu, portMAX_DELAY);
    int p = snprintf(b, 3072, "{\"active\":%s,\"auto\":%s,\"vfo_hz\":%" PRIu32 ",\"slots\":[", s_active ? "true" : "false",
                     s_auto ? "true" : "false", vfo);
    for (int k = 0; k < NSLOT; k++) {
        slot_t *s = &s_slot[k];
        p += snprintf(b + p, 3072 - p, "%s{\"slot\":%d,\"on\":%s,\"auto\":%s,\"follow\":%s,\"hz\":%" PRId32 ",\"rate\":%d,\"head\":%" PRIu32
                      ",\"samples\":%" PRIu32, k ? "," : "", k, s->on ? "true" : "false", s->autoset ? "true" : "false",
                      s->follow ? "true" : "false", s->hz, s->rate, s->head, s->fill);
        if (s->valid)
            p += snprintf(b + p, 3072 - p, ",\"peak_hz\":%.1f,\"peak_rf_hz\":%.1f,\"snr_db\":%.1f,\"bw_hz\":%.0f,\"level_dbfs\":%.1f",
                          s->hz + s->peak_hz, vfo ? (double)vfo + s->hz + s->peak_hz : 0.0, s->snr_db, s->bw_hz, s->level_dbfs);
        if (s_gain_ok) p += snprintf(b + p, 3072 - p, ",\"gain_db\":%d", 12 * s->gain);
        if (s->valid && s->nhist >= 10 && s->snr_db >= 10)   // the drift: once there are 10 s of a clear peak
            p += snprintf(b + p, 3072 - p, ",\"drift_hz_min\":%.2f", s->drift);
        if (s->kind) p += snprintf(b + p, 3072 - p, ",\"kind\":\"%s\"", s->kind);
        if (k == s_zslot) p += snprintf(b + p, 3072 - p, ",\"zoom\":true");
        if (s->track) p += snprintf(b + p, 3072 - p, ",\"track\":%u", s->track);
        p += snprintf(b + p, 3072 - p, "}");
    }
    xSemaphoreGive(s_mu);
    p += snprintf(b + p, 3072 - p, "]}");
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, b, p);
}

static bool jbool(const char *j, const char *key, bool *out) {
    char pat[24];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(j, pat);
    if (!p || !(p = strchr(p + strlen(pat), ':'))) return false;
    while (*++p == ' ') {}
    *out = !strncmp(p, "true", 4);
    return true;
}

static bool jnum(const char *j, const char *key, long *out) {
    char pat[24];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(j, pat);
    if (!p || !(p = strchr(p + strlen(pat), ':'))) return false;
    *out = strtol(p + 1, NULL, 10);
    return true;
}

static esp_err_t track_post(httpd_req_t *req) {
    char body[160] = { 0 };
    if (httpd_req_recv(req, body, sizeof(body) - 1) <= 0) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "body");
    bool v;
    long n;
    xSemaphoreTake(s_mu, portMAX_DELAY);
    if (jbool(body, "auto", &v)) {
        s_auto = v;
        if (!v) for (int k = 0; k < NSLOT; k++) if (s_slot[k].autoset) { s_slot[k].on = false; s_slot[k].autoset = false; if (s_active) slot_write(k); }
    }
    if (jnum(body, "slot", &n)) {
        if (n < 0 || n >= NSLOT) { xSemaphoreGive(s_mu); return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "slot 0-3"); }
        slot_t *s = &s_slot[n];
        if ((int)n == s_zslot) s_zslot = -1;                  // taken over by hand: no longer the zoom
        long hz, rate;
        if (jnum(body, "hz", &hz)) {
            if (hz < -46000 || hz > 46000) { xSemaphoreGive(s_mu); return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "hz -46000..46000"); }
            s->hz = (int32_t)hz;
        }
        if (jnum(body, "rate", &rate)) s->rate = rate_of(dec_of((int)rate));
        if (jbool(body, "on", &v)) { if (v && !s->on) { s->gain = GAIN_START; s->low_secs = 0; } s->on = v; }
        if (jbool(body, "follow", &v)) s->follow = v;
        s->autoset = false;                                   // set by hand: the user's
        s->track = 0;
        s->kind = NULL;
        slot_reset_buf(s);
        if (s_active) { slot_write((int)n); s->read_to = s->head = slot_head((int)n); }
    }
    xSemaphoreGive(s_mu);
    return track_get(req);
}

// the slot's samples from `from` on (the FPGA's count), for listening: a 20-byte header (LE: u32
// start, u32 count, u32 rate, i32 hz: the slot's centre then, i16 the DC to add in 1/256 LSB, u8 the
// gain in 12 dB steps, u8 0) and count I/Q pairs (int16). From the
// last 0.5 s when `from` is missing or no longer kept; at most 2 s a call.
static esp_err_t iq_get(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");   // the web app, from its own origin
    char q[48] = { 0 }, v[16];
    int k = 0;
    uint32_t from = 0;
    bool have_from = false, v2 = false;
    if (httpd_req_get_url_query_str(req, q, sizeof(q)) == ESP_OK) {
        if (httpd_query_key_value(q, "slot", v, sizeof(v)) == ESP_OK) k = atoi(v);
        if (httpd_query_key_value(q, "from", v, sizeof(v)) == ESP_OK) { from = (uint32_t)strtoul(v, NULL, 10); have_from = true; }
        if (httpd_query_key_value(q, "v", v, sizeof(v)) == ESP_OK) v2 = atoi(v) >= 2;
    }
    if (k < 0 || k >= NSLOT) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "slot 0-3");
    const int hdr = v2 ? IQ_HDR + 8 : IQ_HDR;
    xSemaphoreTake(s_mu, portMAX_DELAY);
    slot_t *s = &s_slot[k];
    uint32_t end = s->read_to, kept = s->on ? s->fill : 0, rate = (uint32_t)s->rate;
    uint32_t back = have_from ? end - from : 0;               // samples from `from` to the end
    if (!have_from || back > kept) back = kept < rate / 2 ? kept : rate / 2;
    if (back > 2 * rate) back = 2 * rate;
    uint32_t start = end - back;
    int32_t hz = s->hz;
    int16_t dc = (int16_t)lroundf(s_dc * 256);
    uint8_t gain = (uint8_t)s->gain;
    int64_t utc = s->read_utc_ms ? s->read_utc_ms - (int64_t)back * 1000 / (int64_t)rate : 0;   // the first sample's
    xSemaphoreGive(s_mu);
    uint8_t h0[IQ_HDR + 8] = { 0 };
    memcpy(h0, &start, 4); memcpy(h0 + 4, &back, 4); memcpy(h0 + 8, &rate, 4); memcpy(h0 + 12, &hz, 4);
    memcpy(h0 + 16, &dc, 2); h0[18] = gain;
    if (v2) memcpy(h0 + IQ_HDR, &utc, 8);
    hchunk_t h = hc_begin(req, s_http, sizeof s_http, "application/octet-stream");
    hc_write(&h, h0, (size_t)hdr);
    hc_flush(&h);
    // the samples a buffer at a time, each found again by its number (the ring moves on meanwhile;
    // one that has left it, or a retune's reset, goes out as zeros)
    for (uint32_t done = 0; done < back && h.e == ESP_OK; ) {
        uint32_t m = back - done;
        if (m > sizeof s_http / 4) m = sizeof s_http / 4;
        xSemaphoreTake(s_mu, portMAX_DELAY);
        for (uint32_t i = 0; i < m; i++) {
            uint32_t n = start + done + i, age = s->read_to - n;   // samples behind the newest
            if (age >= 1 && age <= s->fill) memcpy(s_http + 4 * i, &s->buf[2 * ((s->pos + NBUF - age) % NBUF)], 4);
            else memset(s_http + 4 * i, 0, 4);
        }
        xSemaphoreGive(s_mu);
        h.n = 4 * m;
        hc_flush(&h);
        done += m;
    }
    return hc_end(&h);
}

// POST /fpga-track/zoom {"hz":N,"rate":R} or {"on":false}; GET /fpga-track/zoom?after=S (fpga_track.h)
static esp_err_t zoom_post(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    char body[96] = { 0 };
    if (httpd_req_recv(req, body, sizeof(body) - 1) <= 0) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "body");
    bool v;
    long hz = 0, rate = 12000;
    xSemaphoreTake(s_mu, portMAX_DELAY);
    if (jbool(body, "on", &v) && !v) {
        zoom_off();
        xSemaphoreGive(s_mu);
        return httpd_resp_sendstr(req, "{\"zoom\":false}");
    }
    jnum(body, "hz", &hz);
    jnum(body, "rate", &rate);
    if (!s_active || hz < -46000 || hz > 46000) {
        xSemaphoreGive(s_mu);
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, s_active ? "hz -46000..46000" : "no tracking slots (FPGA 0.18+)");
    }
    int k = s_zslot;
    if (k < 0) for (int i = NSLOT - 1; i >= 0 && k < 0; i--) if (!s_slot[i].on) k = i;   // a free slot, the last first
    if (k < 0) for (int i = NSLOT - 1; i >= 0 && k < 0; i--) if (s_slot[i].autoset) k = i;   // else auto's: tracks, the zoom, then auto
    if (k < 0) { xSemaphoreGive(s_mu); return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "all four slots are tracking"); }
    slot_t *s = &s_slot[k];
    int r = rate_of(dec_of((int)rate));
    if (k != s_zslot || s->hz != (int32_t)hz || s->rate != r) {
        if (k != s_zslot) { s->gain = GAIN_START; s->low_secs = 0; }
        s->hz = (int32_t)hz; s->rate = r;
        s->on = true; s->follow = false; s->autoset = false; s->kind = NULL;
        slot_reset_buf(s);
        slot_write(k);
        s->read_to = s->head = slot_head(k);
        s_znext = s->read_to;
        s_zstart = s_zseq;
        s_zslot = k;
    }
    s_zlease = esp_timer_get_time() + ZLEASE_US;
    char out[96];
    snprintf(out, sizeof out, "{\"zoom\":true,\"slot\":%d,\"hz\":%" PRId32 ",\"rate\":%d}", k, s->hz, s->rate);
    xSemaphoreGive(s_mu);
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, out);
}

static esp_err_t zoom_get(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    char q[32] = { 0 }, v[16];
    uint32_t after = UINT32_MAX;
    if (httpd_req_get_url_query_str(req, q, sizeof(q)) == ESP_OK && httpd_query_key_value(q, "after", v, sizeof(v)) == ESP_OK)
        after = (uint32_t)strtoul(v, NULL, 10);
    xSemaphoreTake(s_mu, portMAX_DELAY);
    uint32_t last = s_zslot >= 0 ? s_zseq : s_zstart, oldest = last - s_zstart > ZROWS ? last - ZROWS : s_zstart;
    uint32_t first = after + 1;
    if (after == UINT32_MAX || after >= last || first < oldest) first = oldest;
    int rows = (int)(last - first);
    if (s_zslot >= 0) s_zlease = esp_timer_get_time() + ZLEASE_US;
    const slot_t *s = s_zslot >= 0 ? &s_slot[s_zslot] : NULL;
    int64_t utc = last > s_zstart ? s_zutc[(last - 1) % ZROWS] : 0;
    uint32_t hdr[8] = { last ? last - 1 : 0, (uint32_t)rows | ((uint32_t)ZBINS << 16), s ? (uint32_t)s->hz : 0, s ? (uint32_t)s->rate : 0,
                        fpga_link_vfo_hz(), (uint32_t)(utc / 1000), (uint32_t)(utc % 1000), s ? (uint32_t)s_zslot : 0xFF };
    xSemaphoreGive(s_mu);
    hchunk_t h = hc_begin(req, s_http, sizeof s_http, "application/octet-stream");
    hc_write(&h, hdr, sizeof hdr);
    hc_flush(&h);
    for (int r = 0; r < rows && h.e == ESP_OK; r++) {        // a row at a time (ZROWS kept: one sent seconds late may be newer)
        xSemaphoreTake(s_mu, portMAX_DELAY);
        memcpy(s_http, s_zrows[(first + r) % ZROWS], ZBINS);
        xSemaphoreGive(s_mu);
        h.n = ZBINS;
        hc_flush(&h);
    }
    return hc_end(&h);
}

static esp_err_t spectrum_get(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");   // the web app, from its own origin
    char q[24] = { 0 }, v[8];
    int k = 0;
    if (httpd_req_get_url_query_str(req, q, sizeof(q)) == ESP_OK && httpd_query_key_value(q, "slot", v, sizeof(v)) == ESP_OK) k = atoi(v);
    if (k < 0 || k >= NSLOT) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "slot 0-3");
    xSemaphoreTake(s_mu, portMAX_DELAY);
    memcpy(s_http, s_slot[k].spec, FFT_N);
    xSemaphoreGive(s_mu);
    httpd_resp_set_type(req, "application/octet-stream");
    return httpd_resp_send(req, (const char *)s_http, FFT_N);
}

void fpga_track_start(void) {
    s_mu = xSemaphoreCreateMutex();
    track_dec_start();
    s_cfg = kiss_fft_alloc(FFT_N, 0, NULL, NULL);
    s_in = heap_caps_malloc(sizeof(kiss_fft_cpx) * FFT_N, MALLOC_CAP_SPIRAM);
    s_out = heap_caps_malloc(sizeof(kiss_fft_cpx) * FFT_N, MALLOC_CAP_SPIRAM);
    s_blk = heap_caps_malloc(MAX_BLOCKS * 128, MALLOC_CAP_SPIRAM);
    for (int i = 0; i < FFT_N; i++) s_win[i] = 0.5f - 0.5f * cosf(2 * (float)M_PI * i / FFT_N);
    for (int k = 0; k < NSLOT; k++) {
        s_slot[k].rate = 3000;
        s_slot[k].buf = heap_caps_malloc(sizeof(int16_t) * 2 * NBUF, MALLOC_CAP_SPIRAM);
        if (!s_slot[k].buf) { ESP_LOGE(TAG, "no PSRAM for the slots"); return; }
    }
    if (!s_cfg || !s_in || !s_out || !s_blk) { ESP_LOGE(TAG, "no memory for the FFT"); return; }
    if (task_create_caps(track_task, "fpga_trk", 6144, NULL, 2, NULL, 0, MALLOC_CAP_SPIRAM) != pdPASS)
        ESP_LOGE(TAG, "no task for the slots");
    httpd_uri_t uris[] = {
        { .uri = "/fpga-track", .method = HTTP_GET, .handler = track_get },
        { .uri = "/fpga-track", .method = HTTP_POST, .handler = track_post },
        { .uri = "/fpga-track/spectrum", .method = HTTP_GET, .handler = spectrum_get },
        { .uri = "/fpga-track/iq", .method = HTTP_GET, .handler = iq_get },
        { .uri = "/fpga-track/zoom", .method = HTTP_GET, .handler = zoom_get },
        { .uri = "/fpga-track/zoom", .method = HTTP_POST, .handler = zoom_post },
    };
    for (size_t i = 0; i < sizeof(uris) / sizeof(uris[0]); i++)
        if (ws_server_register_on(ws_server_get_httpd(), &uris[i]) != ESP_OK) ESP_LOGE(TAG, "could not register %s", uris[i].uri);
}
