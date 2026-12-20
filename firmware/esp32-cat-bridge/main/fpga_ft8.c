// The FPGA's FT8 channel, read over SPI (fpga_ft8.h).
#include "fpga_ft8.h"
#include "cat_bridge.h"
#include "bridge_state.h"

#include <inttypes.h>
#include <math.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>

#include "bridge_settings.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "fpga_link.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "ws_server.h"
#include "json_flag.h"

static const char *TAG = "fpga_ft8";

// FPGA registers (doc/plans/bridge-v3/DESIGN.md)
#define R_VERSION  0x02
#define R_CONTROL  0x21   // bit 0 swaps I and Q (design 0.15), bit 1 the monitor's common-mode canceller (0.26)
#define R_CTRL     0x50   // bit 0 on, 1 align, 2 pop, 3 rewind; 0.27: bit 7 set picks channel bits 5:4 (bit 0 its on,
                          // then OFS and NCO in the same write are its); read, bits 6:4 the channels less one
#define R_OFS      0x51
#define R_NCO      0x52   // 4 bytes
#define R_AVAIL    0x56   // avail, lost, epoch, rows made
#define R_IQ_LEVEL 0x5A   // 2 bytes, then IQ_CTRL, IQ_LOST
#define R_IQ_CTRL  0x5C   // bit 0 on, 1 flush
#define R_PORT_SEL 0x5F
#define R_PORT     0x60

#define FS_HZ      96000.0
#define ROW_BYTES  902    // 903 with more channels (ft8_multi, 0.27): byte 902 the row's channel
#define NCH_MAX    4
#define XSLOTS     2      // windows kept for a channel past the first: the one filling, the one decoded
#define ROW_BINS   900    // audio bins 64..963 (3.125 Hz)
#define ROWS_MAX   188    // a window's hops: 15 s / 80 ms, rounded up
#define SLOTS      3      // windows kept
#define CHUNK      60     // bytes a port read: 10 channel samples
// the channel's samples (design 0.5 and later): 3.2 kHz, 6 bytes each
#define IQ_FS      3200
#define IQ_BYTES   6
#define IQ_RING    (1 << 17)   // samples: 41 s (the deep pass reads a window's ~1-8 s after its end)
#define IQ_MARKS   8           // window starts remembered

typedef struct {
    int64_t win_ms;       // 0: free
    uint8_t epoch;
    int n_have;
    bool have[ROWS_MAX];
    uint8_t rows[ROWS_MAX][ROW_BINS];
} slot_t;

static slot_t *s_slots;                // PSRAM
// the channels past the first (design 0.27): each a track's FT8 dial, decoded by ft8_rx's quick pass
typedef struct {
    volatile uint32_t dial;            // RF Hz, 0: off
    int off_hz;                        // the dial above the VFO, as set in the FPGA
    bool on;                           // set in the FPGA (a dial within reach)
    bool out;                          // a dial out of the I/Q's reach
    slot_t *slots;                     // XSLOTS, PSRAM
    uint32_t rows;
} xch_t;
static xch_t s_x[NCH_MAX];
static int s_nch = 1;                  // the design's FT8 channels (the extra ones with their slots)
static int s_row_bytes = ROW_BYTES;
static SemaphoreHandle_t s_lock;
static atomic_bool s_active;
static esp_timer_handle_t s_align_timer;
static int64_t s_next_align_ms;        // the window start the timer fires for
static volatile int64_t s_last_align_ms;   // the window start of the last align sent

// settings
static int s_dial_offset_hz = 5000;    // the FT8 dial (7074 kHz) above the VFO (7069 kHz)
// the lock: the FT8 dial held at an RF frequency while the VFO moves (0: off); the channel's
// offset from the VFO then follows the VFO (s_eff_offset_hz), within the I/Q's +-40 kHz
static uint32_t s_lock_hz;
static volatile uint32_t s_track_dial;  // a track's FT8 dial (tracks.h): held in place of the lock while set
static uint32_t lock_now(void) { return s_track_dial ? s_track_dial : s_lock_hz; }
static volatile int s_eff_offset_hz = 5000;
static volatile bool s_lock_out;       // locked, but the dial is out of the I/Q's reach: no decoding
#define LOCK_REACH_HZ (40000 - 3200)
static float s_align_ms = 7.5f;        // the channel's filter delay
static int s_target = 60;              // the median level the offset is trimmed to
static bool s_iq_swap;                 // the FPGA swaps I and Q at its input (the tap's spectrum is mirrored)
static bool s_cmc;                     // the monitor's common-mode canceller (design 0.26; saved)
static int s_ofs = 120;                // the FPGA's level offset

// stats
static uint32_t s_rows_read, s_rows_orphan, s_aligns, s_read_errors;
static uint8_t s_fpga_lost0, s_fpga_lost;
static bool s_lost_seen;
static uint32_t s_fpga_resets;         // the FPGA found with its registers at their defaults (reloaded): set up again
static int s_iq_off_seen;
static int s_last_median = -1;
static int s_median_acc, s_median_n;

// the channel's samples: a ring in PSRAM, indexed by the sample's number
// since the start (dropped ones counted, so a window's place is exact)
static bool s_iq_ok;                   // the design has the queue
static uint8_t *s_iq;                  // IQ_RING * IQ_BYTES
static SemaphoreHandle_t s_iq_lock;    // the reader's draining against the align's mark
static int64_t s_iq_next;              // the number of the next sample read
static uint32_t s_iq_dropped;
static uint8_t s_iq_lost_last;
static struct { int64_t win_ms, idx; } s_iq_marks[IQ_MARKS];
static int s_iq_mark_n;

static int64_t utc_us(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (int64_t)tv.tv_sec * 1000000 + tv.tv_usec;
}

int fpga_ft8_dial_offset_hz(void) { return s_eff_offset_hz; }

uint32_t fpga_ft8_dial_rf_hz(void) {
    if (lock_now()) return lock_now();
    uint32_t vfo = fpga_link_vfo_hz();
    return vfo ? vfo + (uint32_t)s_eff_offset_hz : 0;
}

bool fpga_ft8_lock_out(void) { return lock_now() && s_lock_out; }
bool fpga_ft8_locked(void) { return lock_now() != 0; }
void fpga_ft8_set_track_dial(uint32_t rf) { s_track_dial = rf; }
uint32_t fpga_ft8_track_dial(void) { return s_track_dial; }

static esp_err_t wr8(uint8_t addr, uint8_t v) { return fpga_link_write(addr, &v, 1); }

static void set_nco(void) {
    double hz = s_eff_offset_hz + 1600.0;    // audio 1600 Hz to the channel's middle
    uint32_t inc = (uint32_t)(int64_t)llround(hz / FS_HZ * 4294967296.0);
    uint8_t b[4] = { inc >> 24, inc >> 16, inc >> 8, inc };
    fpga_link_write(R_NCO, b, 4);
}
// channel c (1..): on (its dial within reach) and its NCO, in one write
static void set_ch(int c) {
    const xch_t *x = &s_x[c];
    uint32_t inc = (uint32_t)(int64_t)llround((x->off_hz + 1600.0) / FS_HZ * 4294967296.0);
    uint8_t b[6] = { (uint8_t)(0x80 | c << 4 | (x->on ? 1 : 0)), (uint8_t)s_ofs, inc >> 24, inc >> 16, inc >> 8, inc };
    fpga_link_write(R_CTRL, b, sizeof(b));
}
// the Dock LED wave (CONTROL bits 3:2, design 0.30): 0 off, 1 TX, 2 a quick decode, 3 a deep pass
static atomic_int s_led_mode;
static atomic_int s_led_busy[2];        // decodes running now: [0] quick, [1] deep on the FPGA
static void wr_control(void) {
    wr8(R_CONTROL, (s_iq_swap ? 0x01 : 0x00) | (s_cmc ? 0x02 : 0x00) | (atomic_load(&s_led_mode) & 3) << 2);
}

// the sample queue flushed and on; its lost counter as the baseline
static void iq_on(void) {
    uint8_t c = 0x03;                    // flush, then on
    fpga_link_write(R_IQ_CTRL, &c, 1);
    c = 0x01;
    fpga_link_write(R_IQ_CTRL, &c, 1);
    uint8_t st[4];
    if (fpga_link_read(R_IQ_LEVEL, st, sizeof(st)) == ESP_OK) s_iq_lost_last = st[3];
}

// ── the align pulse, on every window boundary ──
static void schedule_align(void);

static void align_fire(void *arg) {
    int64_t win_ms = s_next_align_ms;
    if (s_iq_ok) xSemaphoreTake(s_iq_lock, portMAX_DELAY);
    wr8(R_CTRL, 0x03);                       // on, align
    s_last_align_ms = win_ms;
    uint8_t st[8] = { 0 };
    fpga_link_read(R_AVAIL, st, sizeof(st));
    if (s_iq_ok) {
        // the sample at the boundary: those read, those waiting, those dropped since
        int level = (st[4] & 0x0F) << 8 | st[5];
        int64_t idx = s_iq_next + level + (uint8_t)(st[7] - s_iq_lost_last);
        s_iq_marks[s_iq_mark_n % IQ_MARKS].win_ms = win_ms;
        s_iq_marks[s_iq_mark_n % IQ_MARKS].idx = idx;
        s_iq_mark_n++;
        xSemaphoreGive(s_iq_lock);
    }
    // the level offset changes only here, so one window has one offset
    if (s_median_n >= 20) {
        int med = s_median_acc / s_median_n;
        s_last_median = med;
        int step = (med - s_target) / 2;
        if (step) {
            int o = s_ofs + step;
            s_ofs = o < 0 ? 0 : o > 255 ? 255 : o;
            wr8(R_OFS, (uint8_t)s_ofs);
        }
    }
    s_median_acc = s_median_n = 0;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    // the slot for this window: the oldest one
    slot_t *old = &s_slots[0];
    for (int i = 1; i < SLOTS; i++) if (s_slots[i].win_ms < old->win_ms) old = &s_slots[i];
    old->win_ms = win_ms;
    old->epoch = st[2];
    old->n_have = 0;
    memset(old->have, 0, sizeof(old->have));
    for (int k = 1; k < s_nch; k++) {                // the other channels: theirs too
        slot_t *x = &s_x[k].slots[0];
        for (int i = 1; i < XSLOTS; i++) if (s_x[k].slots[i].win_ms < x->win_ms) x = &s_x[k].slots[i];
        x->win_ms = win_ms;
        x->epoch = st[2];
        x->n_have = 0;
        memset(x->have, 0, sizeof(x->have));
    }
    s_aligns++;
    xSemaphoreGive(s_lock);
    schedule_align();
}

static void schedule_align(void) {
    int64_t now = utc_us();
    int64_t next_ms = (now / 1000 / 15000 + 1) * 15000;
    s_next_align_ms = next_ms;
    int64_t at = next_ms * 1000 + (int64_t)(s_align_ms * 1000) - now;
    if (at < 1000) at = 1000;
    esp_timer_start_once(s_align_timer, at);
}

// ── the reader ──
static int median_of(const uint8_t *v, int n) {
    int hist[256] = { 0 };
    for (int i = 0; i < n; i++) hist[v[i]]++;
    int acc = 0;
    for (int k = 0; k < 256; k++) if ((acc += hist[k]) >= n / 2) return k;
    return 255;
}

static bool read_row(uint8_t *row) {
    for (int off = 0; off < s_row_bytes; off += CHUNK) {
        int n = s_row_bytes - off < CHUNK ? s_row_bytes - off : CHUNK;
        if (fpga_link_read(R_PORT, row + off, n) != ESP_OK) return false;
    }
    return true;
}

// a design found (at start, or reloaded): the link's clock, the I/Q swap, the channel's tuning
// and level, the channel on. Its registers start at their defaults after every load
static void setup_design(const uint8_t *id) {
    fpga_link_clock_for(id[2], id[3]);
    if (id[2] > 0 || id[3] >= 15) wr_control();
    set_nco();
    wr8(R_OFS, (uint8_t)s_ofs);
    wr8(R_CTRL, 0x01);
    // more channels (0.27): their row slots (once; fewer channels if PSRAM is short), then each one's tuning
    int nch = 1;
    uint8_t c = 0;
    if ((id[2] > 0 || id[3] >= 27) && fpga_link_read(R_CTRL, &c, 1) == ESP_OK) nch = ((c >> 4) & 7) + 1;
    if (nch > NCH_MAX) nch = NCH_MAX;
    for (int k = 1; k < nch; k++)
        if (!s_x[k].slots && !(s_x[k].slots = heap_caps_calloc(XSLOTS, sizeof(slot_t), MALLOC_CAP_SPIRAM))) {
            ESP_LOGW(TAG, "no PSRAM for FT8 channel %d's rows: %d channels", k, k);
            nch = k;
        }
    s_nch = nch;
    s_row_bytes = nch > 1 ? ROW_BYTES + 1 : ROW_BYTES;
    for (int k = 1; k < nch; k++) set_ch(k);
}

// the channel's samples waiting in the FPGA, into the ring
static void drain_iq(void) {
    xSemaphoreTake(s_iq_lock, portMAX_DELAY);
    uint8_t st[4];
    if (fpga_link_read(R_IQ_LEVEL, st, sizeof(st)) == ESP_OK) {
        // the queue off: the FPGA was reloaded (its registers back at their defaults; twice in a row, not a bad read)
        if (!(st[2] & 0x01)) {
            if (++s_iq_off_seen >= 2) {
                s_iq_off_seen = 0;
                s_fpga_resets++;
                s_lost_seen = false;
                uint8_t id[4] = { 0 };
                if (fpga_link_read(0x00, id, sizeof(id)) == ESP_OK && id[0] == 0x42 && id[1] == 0x33 && (id[2] > 0 || id[3] >= 5)) {
                    setup_design(id);
                    iq_on();
                    ESP_LOGW(TAG, "the FPGA was reloaded: FT8 channel set up again");
                } else {
                    // an older design (the one in its flash, after a reset): off until one with the channel is back
                    atomic_store(&s_active, false);
                    ESP_LOGW(TAG, "the FPGA lost its FT8 channel (design %u.%u)", id[2], id[3]);
                }
            }
            xSemaphoreGive(s_iq_lock);
            return;
        }
        s_iq_off_seen = 0;
        uint8_t lost = st[3];
        if (lost != s_iq_lost_last) {
            s_iq_dropped += (uint8_t)(lost - s_iq_lost_last);
            s_iq_next += (uint8_t)(lost - s_iq_lost_last);   // a gap: the samples after it keep their place
            s_iq_lost_last = lost;
        }
        int level = (st[0] & 0x0F) << 8 | st[1];
        fpga_link_port_take(2);
        uint8_t buf[CHUNK];
        while (level > 0) {
            int ns = level < CHUNK / IQ_BYTES ? level : CHUNK / IQ_BYTES;
            if (fpga_link_read(R_PORT, buf, ns * IQ_BYTES) != ESP_OK) { s_read_errors++; break; }
            for (int k = 0; k < ns; k++, s_iq_next++)
                memcpy(s_iq + (size_t)(s_iq_next & (IQ_RING - 1)) * IQ_BYTES, buf + k * IQ_BYTES, IQ_BYTES);
            level -= ns;
        }
        fpga_link_port_give();
    }
    xSemaphoreGive(s_iq_lock);
}

static bool probe(bool quiet);

// the lock: the channel's offset follows the VFO so the FT8 dial stays at s_lock_hz (the radio
// reports its dial by itself, a dial turned by hand included: nothing is asked)
static void follow_vfo(void) {
    int want = s_dial_offset_hz;
    bool out = false;
    uint32_t vfo = fpga_link_vfo_hz();    // CAT's, or the manual one while CAT gives none
    uint32_t lock = lock_now();
    if (lock && vfo) {
        int64_t off = (int64_t)lock - vfo;
        out = off < -LOCK_REACH_HZ || off > LOCK_REACH_HZ;
        if (!out) want = (int)off;
        else want = s_eff_offset_hz;
    }
    s_lock_out = out;
    if (want != s_eff_offset_hz) {
        s_eff_offset_hz = want;
        set_nco();
        ESP_LOGI(TAG, "FT8 channel at %+d Hz from the VFO%s", want, s_track_dial ? " (a track's dial)" : lock ? " (locked dial)" : "");
    }
    for (int k = 1; k < s_nch; k++) {                    // the other channels: on while their dial is in reach
        xch_t *x = &s_x[k];
        uint32_t d = x->dial;
        int64_t off = d && vfo ? (int64_t)d - vfo : 0;
        bool xout = d && vfo && (off < -LOCK_REACH_HZ || off > LOCK_REACH_HZ);
        bool on = d && vfo && !xout;
        x->out = xout;
        if (on != x->on || (on && off != x->off_hz)) {
            x->on = on;
            if (on) x->off_hz = (int)off;
            set_ch(k);
            if (on) ESP_LOGI(TAG, "FT8 channel %d at %+d Hz from the VFO", k, x->off_hz);
            else ESP_LOGI(TAG, "FT8 channel %d off%s", k, xout ? " (its dial out of reach)" : "");
        }
    }
}

static void reader_task(void *arg) {
    uint8_t *row = heap_caps_malloc(ROW_BYTES, MALLOC_CAP_INTERNAL);
    if (!row) row = heap_caps_malloc(ROW_BYTES, MALLOC_CAP_SPIRAM);
    if (!row) { ESP_LOGE(TAG, "no memory for the reader"); vTaskDelete(NULL); }
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(20));
        if (!atomic_load(&s_active)) {
            // an FPGA without the channel (the older design in its flash): look again, a newer one may be loaded
            static int wait;
            if (++wait >= 250) { wait = 0; probe(true); }
            continue;
        }
        // the clock may have jumped (NTP after boot): the align timer follows it
        int64_t now_ms = utc_us() / 1000;
        if (now_ms > s_next_align_ms + 2000 || s_next_align_ms - now_ms > 16000) {
            esp_timer_stop(s_align_timer);
            schedule_align();
        }
        follow_vfo();
        if (s_iq_ok) drain_iq();
        uint8_t st[4];
        if (fpga_link_read(R_AVAIL, st, sizeof(st)) != ESP_OK) continue;
        if (!s_lost_seen) { s_fpga_lost0 = st[1]; s_lost_seen = true; }
        s_fpga_lost = st[1];
        for (int k = 0; k < (st[0] & 7); k++) {
            fpga_link_port_take(1);
            bool ok = read_row(row);
            fpga_link_port_give();
            wr8(R_CTRL, 0x05);                // on, pop
            if (!ok) { s_read_errors++; continue; }
            s_rows_read++;
            uint8_t epoch = row[0], hop = row[1];
            int ch = s_nch > 1 ? row[ROW_BYTES] : 0;
            if (hop >= ROWS_MAX || ch >= s_nch) { s_rows_orphan++; continue; }
            if (!ch) {                                // the level offset: trimmed on the first channel's rows
                s_median_acc += median_of(row + 2, ROW_BINS);
                s_median_n++;
            } else s_x[ch].rows++;
            slot_t *slots = ch ? s_x[ch].slots : s_slots;
            int nslots = ch ? XSLOTS : SLOTS;
            bool placed = false;
            xSemaphoreTake(s_lock, portMAX_DELAY);
            for (int i = 0; i < nslots && !placed; i++) {
                slot_t *s = &slots[i];
                if (!s->win_ms || s->epoch != epoch) continue;
                memcpy(s->rows[hop], row + 2, ROW_BINS);
                if (!s->have[hop]) { s->have[hop] = true; s->n_have++; }
                placed = true;
            }
            xSemaphoreGive(s_lock);
            if (!placed) s_rows_orphan++;
        }
    }
}

bool fpga_ft8_active(void) { return atomic_load(&s_active); }

int fpga_ft8_fill(int64_t win_ms, ftx_waterfall_t *wf, int min_bin, int rows_wanted, int timeout_ms) {
    return fpga_ft8_fill_ch(0, win_ms, wf, min_bin, rows_wanted, timeout_ms);
}

int fpga_ft8_channels(void) { return atomic_load(&s_active) ? s_nch : 0; }
void fpga_ft8_set_channel_dial(int ch, uint32_t rf) { if (ch >= 1 && ch < NCH_MAX) s_x[ch].dial = rf; }
uint32_t fpga_ft8_channel_dial(int ch) {
    if (ch <= 0) return fpga_ft8_dial_rf_hz();
    return ch < s_nch && s_x[ch].on ? s_x[ch].dial : 0;
}
bool fpga_ft8_channel_out(int ch) { return ch <= 0 ? fpga_ft8_lock_out() : ch < s_nch && s_x[ch].out; }
bool fpga_ft8_in_reach(uint32_t dial) {
    uint32_t vfo = fpga_link_vfo_hz();
    if (!vfo || !dial) return true;                      // no VFO yet: nothing to rule out
    int64_t off = (int64_t)dial - vfo;
    return off >= -LOCK_REACH_HZ && off <= LOCK_REACH_HZ;
}

int fpga_ft8_fill_ch(int ch, int64_t win_ms, ftx_waterfall_t *wf, int min_bin, int rows_wanted, int timeout_ms) {
    if (!atomic_load(&s_active) || ch < 0 || ch >= s_nch) return 0;
    slot_t *slots = ch ? s_x[ch].slots : s_slots;
    int nslots = ch ? XSLOTS : SLOTS;
    if (rows_wanted > 2 * wf->max_blocks) rows_wanted = 2 * wf->max_blocks;
    int64_t until = esp_timer_get_time() + (int64_t)timeout_ms * 1000;
    slot_t *s = NULL;
    for (;;) {
        xSemaphoreTake(s_lock, portMAX_DELAY);
        s = NULL;
        for (int i = 0; i < nslots; i++) if (slots[i].win_ms == win_ms) s = &slots[i];
        bool done = s && s->have[rows_wanted - 1];
        if (done || esp_timer_get_time() > until) break;
        xSemaphoreGive(s_lock);
        vTaskDelay(pdMS_TO_TICKS(10));
    }
    // (the lock is held)
    int got = 0;
    if (s) {
        int last = -1;
        for (int r = 0; r < rows_wanted; r++) {
            int src = r;
            if (!s->have[r]) {
                src = last;                                       // the row before it
                for (int k = r + 1; src < 0 && k < rows_wanted; k++) if (s->have[k]) src = k;
            } else {
                got++;
                last = r;
            }
            int block = r / 2, ts = r % 2;
            uint8_t *dst = wf->mag + block * wf->block_stride + ts * wf->freq_osr * wf->num_bins;
            for (int fs = 0; fs < wf->freq_osr; fs++)
                for (int b = 0; b < wf->num_bins; b++) {
                    int j = 2 * (b + min_bin) + fs - 64;          // the row's bin
                    dst[fs * wf->num_bins + b] = (src >= 0 && j >= 0 && j < ROW_BINS) ? s->rows[src][j] : 0;
                }
        }
        wf->num_blocks = rows_wanted / 2;
    }
    xSemaphoreGive(s_lock);
    return got;
}

int fpga_ft8_iq(int64_t win_ms, float *re, float *im, int n, int timeout_ms) {
    if (!s_iq_ok) return 0;
    int64_t until = esp_timer_get_time() + (int64_t)timeout_ms * 1000;
    int64_t idx = -1;
    for (;;) {
        xSemaphoreTake(s_iq_lock, portMAX_DELAY);
        int64_t next = s_iq_next;
        idx = -1;
        for (int i = 0; i < IQ_MARKS && i < s_iq_mark_n; i++)
            if (s_iq_marks[i].win_ms == win_ms) idx = s_iq_marks[i].idx;
        xSemaphoreGive(s_iq_lock);
        if (idx < 0) return 0;
        if (idx + n <= next) break;
        if (esp_timer_get_time() > until) return 0;
        vTaskDelay(pdMS_TO_TICKS(20));
    }
    if (idx < s_iq_next - IQ_RING + IQ_FS) return 0;   // overwritten already
    for (int k = 0; k < n; k++) {
        const uint8_t *p = s_iq + (size_t)((idx + k) & (IQ_RING - 1)) * IQ_BYTES;
        int32_t vi = p[0] | p[1] << 8 | p[2] << 16, vq = p[3] | p[4] << 8 | p[5] << 16;
        if (vi & 0x800000) vi -= 0x1000000;
        if (vq & 0x800000) vq -= 0x1000000;
        re[k] = (float)vi;
        im[k] = (float)vq;
    }
    return n;
}

// The window's place in the sample count, and one sample by its number (fpga_demod.c finds the
// window in the FPGA's DDR3 by them)
int64_t fpga_ft8_iq_first(int64_t win_ms) {
    int64_t idx = -1;
    xSemaphoreTake(s_iq_lock, portMAX_DELAY);
    for (int i = 0; i < IQ_MARKS && i < s_iq_mark_n; i++)
        if (s_iq_marks[i].win_ms == win_ms) idx = s_iq_marks[i].idx;
    xSemaphoreGive(s_iq_lock);
    return idx;
}

int64_t fpga_ft8_iq_count(void) {
    xSemaphoreTake(s_iq_lock, portMAX_DELAY);
    int64_t n = s_iq_next;
    xSemaphoreGive(s_iq_lock);
    return n;
}

bool fpga_ft8_iq_at(int64_t k, int32_t *i, int32_t *q) {
    if (!s_iq_ok) return false;
    xSemaphoreTake(s_iq_lock, portMAX_DELAY);
    bool ok = k >= 0 && k < s_iq_next && k >= s_iq_next - IQ_RING + IQ_FS;
    if (ok) {
        const uint8_t *p = s_iq + (size_t)(k & (IQ_RING - 1)) * IQ_BYTES;
        int32_t vi = p[0] | p[1] << 8 | p[2] << 16, vq = p[3] | p[4] << 8 | p[5] << 16;
        *i = vi & 0x800000 ? vi - 0x1000000 : vi;
        *q = vq & 0x800000 ? vq - 0x1000000 : vq;
    }
    xSemaphoreGive(s_iq_lock);
    return ok;
}

// ── HTTP ──
static esp_err_t status_get(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");   // the web app, from its own origin
    char buf[1024];
    int have[SLOTS] = { 0 };
    int64_t win[SLOTS] = { 0 };
    xSemaphoreTake(s_lock, portMAX_DELAY);
    for (int i = 0; i < SLOTS; i++) { have[i] = s_slots[i].n_have; win[i] = s_slots[i].win_ms; }
    xSemaphoreGive(s_lock);
    int n = snprintf(buf, sizeof(buf),
                     "{\"active\":%s,\"lock_hz\":%" PRIu32 ",\"lock_out\":%s,\"offset_now_hz\":%d,\"dial_rf_hz\":%" PRIu32 ",\"dial_offset_hz\":%d,\"align_ms\":%.2f,\"target\":%d,\"ofs\":%d,\"median\":%d,"
                     "\"rows_read\":%" PRIu32 ",\"rows_orphan\":%" PRIu32 ",\"fpga_lost\":%u,\"aligns\":%" PRIu32
                     ",\"read_errors\":%" PRIu32 ",\"iq_swap\":%s,\"iq\":%s,\"iq_samples\":%" PRId64 ",\"iq_dropped\":%" PRIu32 ",\"fpga_resets\":%" PRIu32 ",\"windows\":[",
                     atomic_load(&s_active) ? "true" : "false", s_lock_hz, fpga_ft8_lock_out() ? "true" : "false",
                     s_eff_offset_hz, fpga_ft8_dial_rf_hz(), s_dial_offset_hz, s_align_ms, s_target, s_ofs, s_last_median,
                     s_rows_read, s_rows_orphan, (unsigned)(uint8_t)(s_fpga_lost - s_fpga_lost0), s_aligns, s_read_errors,
                     s_iq_swap ? "true" : "false",
                     s_iq_ok ? "true" : "false", s_iq_next, s_iq_dropped, s_fpga_resets);
    for (int i = 0; i < SLOTS; i++)
        n += snprintf(buf + n, sizeof(buf) - n, "%s{\"utc_s\":%" PRId64 ",\"rows\":%d}", i ? "," : "", win[i] / 1000, have[i]);
    // the channels past the first (design 0.27): a track's dial each
    n += snprintf(buf + n, sizeof(buf) - n, "],\"channels\":%d,\"more\":[", s_nch);
    for (int k = 1; k < s_nch && n < (int)sizeof(buf); k++)
        n += snprintf(buf + n, sizeof(buf) - n, "%s{\"ch\":%d,\"dial_rf_hz\":%" PRIu32 ",\"on\":%s,\"out\":%s,\"offset_hz\":%d,\"rows\":%" PRIu32 "}",
                      k > 1 ? "," : "", k, s_x[k].dial, s_x[k].on ? "true" : "false", s_x[k].out ? "true" : "false", s_x[k].off_hz, s_x[k].rows);
    if (n < (int)sizeof(buf)) snprintf(buf + n, sizeof(buf) - n, "]}");
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, buf);
}

// GET /fpga-ft8/wf[?utc=S]: a window's rows as they came from the FPGA, for
// decoding elsewhere: "FT8W", utc_s (int64 LE), rows (uint16), bins (uint16),
// then rows x 900 bytes (bins 64..963, 3.125 Hz; a missing row is zeros).
// Without utc: the newest window that has all its rows.
static esp_err_t wf_get(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");   // the web app, from its own origin
    char q[48] = { 0 }, v[24] = { 0 };
    int64_t want = 0;
    if (httpd_req_get_url_query_str(req, q, sizeof(q)) == ESP_OK && httpd_query_key_value(q, "utc", v, sizeof(v)) == ESP_OK)
        want = strtoll(v, NULL, 10) * 1000;
    uint8_t *copy = heap_caps_malloc(ROWS_MAX * ROW_BINS, MALLOC_CAP_SPIRAM);
    if (!copy) return httpd_resp_send_500(req);
    int64_t win = 0;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    const slot_t *best = NULL;
    for (int i = 0; i < SLOTS; i++) {
        const slot_t *s = &s_slots[i];
        if (!s->win_ms) continue;
        if (want ? s->win_ms == want : (s->n_have >= 186 && (!best || s->win_ms > best->win_ms))) best = s;
    }
    if (best) {
        win = best->win_ms;
        for (int r = 0; r < ROWS_MAX; r++) {
            if (best->have[r]) memcpy(copy + r * ROW_BINS, best->rows[r], ROW_BINS);
            else memset(copy + r * ROW_BINS, 0, ROW_BINS);
        }
    }
    xSemaphoreGive(s_lock);
    if (!best) { free(copy); return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "no such window"); }
    uint8_t h[16] = { 'F', 'T', '8', 'W' };
    int64_t utc_s = win / 1000;
    memcpy(h + 4, &utc_s, 8);
    uint16_t rows = ROWS_MAX, bins = ROW_BINS;
    memcpy(h + 12, &rows, 2);
    memcpy(h + 14, &bins, 2);
    httpd_resp_set_type(req, "application/octet-stream");
    esp_err_t err = httpd_resp_send_chunk(req, (const char *)h, sizeof(h));
    for (int off = 0; err == ESP_OK && off < ROWS_MAX * ROW_BINS; off += 4096) {
        int n = ROWS_MAX * ROW_BINS - off < 4096 ? ROWS_MAX * ROW_BINS - off : 4096;
        err = httpd_resp_send_chunk(req, (const char *)copy + off, n);
    }
    if (err == ESP_OK) httpd_resp_send_chunk(req, NULL, 0);
    free(copy);
    return err;
}

// GET /fpga-iq[?utc=S]: a window of the channel's samples, as the
// spectrogram saw them: "FT8Q", utc_s (int64 LE), samples (uint32), rate
// (uint32, 3200), then I, Q per sample (24-bit LE signed each). The channel's
// middle (0 Hz) is audio 1600 Hz of the FT8 dial. Without utc: the newest
// window that is complete.
static esp_err_t iq_get(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");   // the web app, from its own origin
    if (!s_iq_ok) return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "the FPGA design has no sample queue (0.5 and later)");
    char q[48] = { 0 }, v[24] = { 0 };
    int64_t want = 0;
    if (httpd_req_get_url_query_str(req, q, sizeof(q)) == ESP_OK && httpd_query_key_value(q, "utc", v, sizeof(v)) == ESP_OK)
        want = strtoll(v, NULL, 10) * 1000;
    const int n = 15 * IQ_FS;
    int64_t win = 0, idx = 0;
    xSemaphoreTake(s_iq_lock, portMAX_DELAY);
    int64_t next = s_iq_next;
    for (int i = 0; i < IQ_MARKS && i < s_iq_mark_n; i++) {
        int64_t w = s_iq_marks[i].win_ms, x = s_iq_marks[i].idx;
        if (x + n > next || x < next - IQ_RING + 2 * IQ_FS) continue;   // not complete, or about to be overwritten
        if (want ? w == want : w > win) { win = w; idx = x; }
    }
    xSemaphoreGive(s_iq_lock);
    if (!win) return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "no such window");
    uint8_t h[20] = { 'F', 'T', '8', 'Q' };
    int64_t utc_s = win / 1000;
    uint32_t nn = n, fs = IQ_FS;
    memcpy(h + 4, &utc_s, 8);
    memcpy(h + 12, &nn, 4);
    memcpy(h + 16, &fs, 4);
    httpd_resp_set_type(req, "application/octet-stream");
    esp_err_t err = httpd_resp_send_chunk(req, (const char *)h, sizeof(h));
    for (int k = 0; err == ESP_OK && k < n;) {
        int64_t at = (idx + k) & (IQ_RING - 1);
        int m = n - k;
        if (m > 1024) m = 1024;
        if (at + m > IQ_RING) m = IQ_RING - at;
        err = httpd_resp_send_chunk(req, (const char *)s_iq + at * IQ_BYTES, m * IQ_BYTES);
        k += m;
    }
    if (err == ESP_OK) httpd_resp_send_chunk(req, NULL, 0);
    return err;
}

static float json_num(const char *j, const char *key, float def) {
    char pat[40];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(j, pat);
    if (!p) return def;
    p = strchr(p + strlen(pat), ':');
    return p ? strtof(p + 1, NULL) : def;
}

static esp_err_t status_post(httpd_req_t *req) {
    char body[160] = { 0 };
    int len = httpd_req_recv(req, body, sizeof(body) - 1);
    if (len <= 0) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "body");
    s_dial_offset_hz = (int)json_num(body, "dial_offset_hz", s_dial_offset_hz);
    s_align_ms = json_num(body, "align_ms", s_align_ms);
    s_target = (int)json_num(body, "target", s_target);
    // the lock: {"lock":true} holds the FT8 dial where it is now, {"lock_hz":N} at N, {"lock":false} off
    if (json_flag(body, "lock") == 0) s_lock_hz = 0;
    else if (json_flag(body, "lock") == 1) {
        uint32_t vfo = fpga_link_vfo_hz();
        if (!vfo) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "no VFO (CAT or manual) to lock to");
        s_lock_hz = vfo + (uint32_t)s_eff_offset_hz;
    }
    if (json_flag(body, "iq_swap") == 1) s_iq_swap = true;
    else if (json_flag(body, "iq_swap") == 0) s_iq_swap = false;
    wr_control();
    float lk = json_num(body, "lock_hz", -1);
    if (lk >= 1000000 && lk <= 30000000) s_lock_hz = (uint32_t)lk;
    char v[16];
    snprintf(v, sizeof(v), "%" PRIu32, s_lock_hz);
    bridge_settings_set_str("ft8f_lock", v);
    snprintf(v, sizeof(v), "%d", s_dial_offset_hz);
    bridge_settings_set_str("ft8f_dial", v);
    snprintf(v, sizeof(v), "%.2f", s_align_ms);
    bridge_settings_set_str("ft8f_align", v);
    bridge_settings_set_str("ft8f_iqswap", s_iq_swap ? "1" : "0");
    if (!lock_now()) s_eff_offset_hz = s_dial_offset_hz;
    set_nco();
    return status_get(req);
}

// the FPGA's design: the FT8 channel set up when it has one (design 0.4 and later)
static bool probe(bool quiet) {
    uint8_t id[4] = { 0 };
    if (fpga_link_read(0x00, id, sizeof(id)) == ESP_OK && id[0] == 0x42 && id[1] == 0x33 && (id[2] > 0 || id[3] >= 4)) {
        setup_design(id);
        if (id[2] > 0 || id[3] >= 5) {
            if (!s_iq) s_iq = heap_caps_malloc((size_t)IQ_RING * IQ_BYTES, MALLOC_CAP_SPIRAM);
            if (s_iq) {
                iq_on();
                s_iq_ok = true;
            }
        }
        atomic_store(&s_active, true);
        ESP_LOGI(TAG, "FPGA FT8 channel on: dial offset %d Hz%s", s_dial_offset_hz, s_iq_swap ? ", I/Q swapped" : "");
        return true;
    }
    if (!quiet) ESP_LOGW(TAG, "no FPGA FT8 channel (design %u.%u): looking again every 5 s", id[2], id[3]);
    return false;
}

// the monitor's common-mode canceller: CONTROL bit 1, kept with the swap (both live in CONTROL)
void fpga_ft8_set_cmc(bool on) {
    s_cmc = on;
    bridge_settings_set_str("mon_cmc", on ? "1" : "0");
    if (atomic_load(&s_active)) wr_control();
}
bool fpga_ft8_cmc(void) { return s_cmc; }

void fpga_ft8_leds_busy(int what, int delta) {
    if (what >= 0 && what < 2) atomic_fetch_add(&s_led_busy[what], delta);
}
void fpga_ft8_leds_update(bool keyed) {
    int m = keyed ? 1 : atomic_load(&s_led_busy[0]) > 0 ? 2 : atomic_load(&s_led_busy[1]) > 0 ? 3 : 0;
    if (atomic_exchange(&s_led_mode, m) != m && atomic_load(&s_active)) wr_control();
}

void fpga_ft8_start(void) {
    s_lock = xSemaphoreCreateMutex();
    s_slots = heap_caps_calloc(SLOTS, sizeof(slot_t), MALLOC_CAP_SPIRAM);
    if (!s_slots) { ESP_LOGE(TAG, "no PSRAM for the rows"); return; }
    char v[16];
    if (bridge_settings_get_str("ft8f_dial", v, sizeof(v))) s_dial_offset_hz = atoi(v);
    if (bridge_settings_get_str("ft8f_align", v, sizeof(v))) s_align_ms = strtof(v, NULL);
    if (bridge_settings_get_str("ft8f_lock", v, sizeof(v))) s_lock_hz = (uint32_t)strtoul(v, NULL, 10);
    if (bridge_settings_get_str("ft8f_iqswap", v, sizeof(v))) s_iq_swap = v[0] == '1';
    if (bridge_settings_get_str("mon_cmc", v, sizeof(v))) s_cmc = v[0] == '1';
    s_eff_offset_hz = s_dial_offset_hz;
    s_iq_lock = xSemaphoreCreateMutex();
    probe(false);
    const esp_timer_create_args_t ta = { .callback = align_fire, .name = "ft8_align" };
    esp_timer_create(&ta, &s_align_timer);
    schedule_align();
    xTaskCreatePinnedToCore(reader_task, "fpga_ft8", 4096, NULL, 4, NULL, 0);
    httpd_uri_t uris[] = {
        { .uri = "/fpga-ft8", .method = HTTP_GET, .handler = status_get },
        { .uri = "/fpga-ft8", .method = HTTP_POST, .handler = status_post },
        { .uri = "/fpga-ft8/wf", .method = HTTP_GET, .handler = wf_get },
        { .uri = "/fpga-iq", .method = HTTP_GET, .handler = iq_get },
    };
    for (size_t i = 0; i < sizeof(uris) / sizeof(uris[0]); i++)
        if (ws_server_register_on(ws_server_get_httpd(), &uris[i]) != ESP_OK) ESP_LOGE(TAG, "could not register %s", uris[i].uri);
}

bool fpga_ft8_last_align(int64_t *win_ms, float *align_ms) {
    *win_ms = s_last_align_ms;
    *align_ms = s_align_ms;
    return s_last_align_ms != 0;
}
