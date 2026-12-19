// Bridge-side I/Q processing — see iq_dsp.h.
#include "iq_dsp.h"
#include "ws_server.h"

#include <inttypes.h>
#include <math.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/param.h>
#include <sys/time.h>
#include "dsps_fft2r.h"
#include "dsps_fir.h"
#include "dsps_wind_hann.h"
#include "esp_heap_caps.h"
#include "esp_memory_utils.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/stream_buffer.h"
#include "freertos/task.h"

#include "bridge_config.h"
#include "bridge_settings.h"
#include "time_sync.h"
#include "ws_fanout.h"

static const char *TAG = "iq_dsp";

#define BLOCK_FRAMES     960                     // 10 ms at 96 kHz, 20 ms at 48 kHz
#define IN_BUFFER_FRAMES (IQ_DSP_FS_MAX_HZ / 5)  // 200 ms of input slack at 192 kHz
#define FFT_MAX          4096
#define PB_FRAME_MS      50
#define RAW_FRAME_FRAMES (BLOCK_FRAMES * 5)      // one /iq-raw message: 50 ms at 96 kHz
#define RAW_QUEUE        24                      // messages waiting for Wi-Fi: ~1.2 s of stall before /iq-raw drops one
#define RAW_DRAIN_STALL_US 300000
#define RAW_SENDS_PER_WORK 4                     // then the httpd task serves other requests before going on
#define IQ_DSP_TASK_CORE 1
#define IQ_DSP_TASK_PRIO 3

// Which ADC (or the synthetic test signal) feeds the streams; sets the input rate too.
typedef iq_dsp_source_t iq_source_t;
static const char *const SRC_NAMES[] = { "none", "test", "wm8782", "pcm1808" };
static _Atomic int s_wm_fs = IQ_DSP_FS_HZ;  // measured by the WM8782 reader
static int fs_for(iq_source_t s) { return s == IQ_DSP_SRC_PCM1808 ? 48000 : s == IQ_DSP_SRC_WM8782 ? atomic_load(&s_wm_fs) : IQ_DSP_FS_HZ; }
// Corrections applied to the wideband I/Q before the spectrum and the passband
// shift, same meaning as the web app's (useIQBridge.ts IQCorrection).
typedef enum { CORR_NONE = 0, CORR_SWAP, CORR_NEGATE_I, CORR_NEGATE_Q } iq_corr_t;
static const char *const CORR_NAMES[] = { "none", "swap", "negateI", "negateQ" };
// DC removal: one-pole tracker per channel, corner ~7.6 Hz at 96 kHz (the web
// app uses 0.001 at 48 kHz, the same corner).
#define DC_ALPHA 0.0005f

typedef struct {
    iq_source_t source;
    int32_t center_hz;
    int pb_rate;
    int fft_size;
    int rows_per_s;
    int db_floor;
    int db_span;
    iq_corr_t correction;
    bool dc_removal;
    int pb_gain_db;           // the passband's output gain (a quiet band sits in the low bits otherwise)
} iq_cfg_t;

static iq_cfg_t s_cfg = {
    .source = IQ_DSP_SRC_WM8782, .center_hz = 0, .pb_rate = 12000, .fft_size = 4096,
    .rows_per_s = 10, .db_floor = -130, .db_span = 120, .correction = CORR_NONE, .dc_removal = false,
    .pb_gain_db = 0,
};
static SemaphoreHandle_t s_cfg_mutex;
static _Atomic bool s_cfg_changed = true;

static StreamBufferHandle_t s_in;
static ws_fanout_t s_spec_out;
static httpd_handle_t s_server;
static QueueHandle_t s_raw_q;         // raw_msg_t *, PSRAM, oldest first
static _Atomic int s_raw_fd = -1;     // the one /iq-raw client
static _Atomic bool s_raw_work_queued;
static _Atomic int64_t s_raw_drain_us;  // the drain's last run
static _Atomic uint32_t s_raw_dropped;
static int s_raw_fill;
static int64_t s_raw_t0_us;
static _Atomic uint32_t s_raw_frames;
static int s_raw_bytes = 2;  // per sample on /iq-raw: 2 (16 bits + a shift per message) or 3 (?bits=24)
static bool s_raw_i_only;    // ?iq=i: I alone, half the rate
static _Atomic uint32_t s_in_dropped, s_rows, s_pb_frames;
static _Atomic uint32_t s_load_permille;  // DSP time per second of input, x1000

// ── Working state (DSP task only) ───────────────────────────────────────────

static float *s_fft;      // complex interleaved, FFT_MAX*2
static float *s_win;      // FFT_MAX
static float *s_pow;      // FFT_MAX accumulated power
static uint8_t *s_row;    // FFT_MAX
static int s_fft_fill, s_avg_done, s_avg_count;
static float s_win_gain2;  // (sum of window)^2 — a full-scale tone reads 0 dBFS

static float *s_mix_i, *s_mix_q, *s_dec_i, *s_dec_q;   // scratch, shared by the passbands in turn
static float s_dc_i, s_dc_q;
static iq_cfg_t s_live;  // the config the working state was built for

// The passbands: one per /iq-passband client, each with its own centre, rate and
// gain, so two pages listen to two signals. A client sets its own with a text
// message on its socket ({"center_hz":N,"pb_rate":R,"pb_gain_db":G}, any subset);
// until it does, it follows /iq-config's (the web app's way). A passband
// without a client costs nothing.
#define PB_CLIENTS 2
typedef struct {
    ws_fanout_t out;                 // its one client
    _Atomic bool changed;            // its settings changed (httpd task): the DSP task applies them
    bool own;                        // under s_cfg_mutex: the client's own settings, not /iq-config's
    int32_t want_center;             // under s_cfg_mutex, when own
    int want_rate, want_gain;
    // the DSP task's
    int32_t center;
    int rate, gain, decim, taps, fill, frame_len;
    float scale, nco_re, nco_im, step_re, step_im;
    fir_f32_t fir_i, fir_q;
    float *coeffs, *delay_i, *delay_q;
    const char *volatile mem;        // where its FIR landed: "internal", "psram" or "none"
    int16_t *buf;
    uint32_t seq;
} pb_chan_t;
static pb_chan_t s_pb[PB_CLIENTS];
static int s_fs = IQ_DSP_FS_HZ;  // input rate of s_live.source
static _Atomic int s_cfg_source = IQ_DSP_SRC_WM8782;  // read lock-free by the producers

// Windowed-sinc (Blackman) low-pass for decimation by `decim`: flat to
// 0.4 x the output rate, -74 dB from 0.6 x, so nothing folds back into the
// 0..0.4 x band. Taps = 5.5 x fs / transition, rounded up to a multiple of 4
// (the S3-optimized FIR needs that).
// Internal RAM is tight on this board (the I2S DMA rings live there), so a
// filter that doesn't fit takes PSRAM: slower per tap, but it runs.
// The first passband tries internal RAM (the one /iq-config set alone before); the
// second goes to PSRAM: internal RAM is what Wi-Fi and the I2S DMA need.
static float *fir_alloc(int taps, bool internal) {
    float *p = internal ? heap_caps_aligned_calloc(16, taps, sizeof(float), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT) : NULL;
    return p ? p : heap_caps_aligned_calloc(16, taps, sizeof(float), MALLOC_CAP_SPIRAM);
}

static void design_fir(pb_chan_t *p, int decim) {
    float fs_out = (float)s_fs / decim;
    float transition = 0.2f * fs_out;
    int taps = (int)ceilf(5.5f * s_fs / transition);
    taps = (taps + 3) & ~3;
    const bool internal = p == &s_pb[0];
    heap_caps_free(p->coeffs); heap_caps_free(p->delay_i); heap_caps_free(p->delay_q);
    p->coeffs = fir_alloc(taps, internal);
    p->delay_i = fir_alloc(taps, internal);
    p->delay_q = fir_alloc(taps, internal);
    if (!p->coeffs || !p->delay_i || !p->delay_q) {
        // Not even PSRAM: this passband stays off until the next redesign.
        ESP_LOGE(TAG, "FIR (%d taps): out of memory — passband %d off", taps, (int)(p - s_pb));
        heap_caps_free(p->coeffs); heap_caps_free(p->delay_i); heap_caps_free(p->delay_q);
        p->coeffs = p->delay_i = p->delay_q = NULL;
        p->taps = 0;
        p->decim = decim;
        p->mem = "none";
        return;
    }
    float fc = 0.5f * fs_out / s_fs;  // cutoff, cycles/sample
    float sum = 0;
    for (int n = 0; n < taps; n++) {
        float m = n - (taps - 1) / 2.0f;
        float sinc = m == 0 ? 2 * fc : sinf(2 * (float)M_PI * fc * m) / ((float)M_PI * m);
        float w = 0.42f - 0.5f * cosf(2 * (float)M_PI * n / (taps - 1)) + 0.08f * cosf(4 * (float)M_PI * n / (taps - 1));
        p->coeffs[n] = sinc * w;
        sum += p->coeffs[n];
    }
    for (int n = 0; n < taps; n++) p->coeffs[n] /= sum;  // unity gain at DC
    p->mem = esp_ptr_internal(p->coeffs) && esp_ptr_internal(p->delay_i) && esp_ptr_internal(p->delay_q) ? "internal" : "psram";
    if (internal && p->mem[0] == 'p') ESP_LOGW(TAG, "FIR (%d taps) in PSRAM: internal RAM is short", taps);
    dsps_fird_init_f32(&p->fir_i, p->coeffs, p->delay_i, taps, decim);
    dsps_fird_init_f32(&p->fir_q, p->coeffs, p->delay_q, taps, decim);
    p->taps = taps;
    p->decim = decim;
}

// A passband's settings, now: its client's own, or /iq-config's (DSP task; redesign: the input rate changed).
static void pb_apply(pb_chan_t *p, const iq_cfg_t *c, bool redesign) {
    xSemaphoreTake(s_cfg_mutex, portMAX_DELAY);
    int32_t center = p->own ? p->want_center : c->center_hz;
    int rate = p->own ? p->want_rate : c->pb_rate, gain = p->own ? p->want_gain : c->pb_gain_db;
    xSemaphoreGive(s_cfg_mutex);
    if (center > s_fs / 2) center = s_fs / 2;
    if (center < -s_fs / 2) center = -s_fs / 2;
    int decim = s_fs / rate;
    if (redesign || decim != p->decim) design_fir(p, decim);
    if (redesign) { p->nco_re = 1.0f; p->nco_im = 0.0f; }
    if (rate != p->rate) p->fill = 0;
    p->center = center;
    p->rate = rate;
    p->gain = gain;
    p->frame_len = rate * PB_FRAME_MS / 1000;
    if (p->fill >= p->frame_len) p->fill = 0;
    double w = -2.0 * M_PI * center / s_fs;  // shift center down to 0 Hz
    p->step_re = (float)cos(w);
    p->step_im = (float)sin(w);
    p->scale = 32767.0f * powf(10.0f, gain / 20.0f);
}

static void apply_config(void) {
    xSemaphoreTake(s_cfg_mutex, portMAX_DELAY);
    iq_cfg_t c = s_cfg;
    xSemaphoreGive(s_cfg_mutex);

    if (c.fft_size != s_live.fft_size || !s_win) {
        dsps_wind_hann_f32(s_win, c.fft_size);
        float sum = 0;
        for (int i = 0; i < c.fft_size; i++) sum += s_win[i];
        s_win_gain2 = sum * sum;
    }
    bool new_source = c.source != s_live.source || !s_win || fs_for(c.source) != s_fs;  // or a new WM8782 rate
    if (new_source) {
        // A different ADC, possibly at a different rate: start from clean state.
        s_fs = fs_for(c.source);
        xStreamBufferReset(s_in);
        s_dc_i = s_dc_q = 0;
    }
    if (c.center_hz > s_fs / 2) c.center_hz = s_fs / 2;
    if (c.center_hz < -s_fs / 2) c.center_hz = -s_fs / 2;
    float ffts_per_s = (float)s_fs / c.fft_size;
    s_avg_count = MAX(1, (int)lroundf(ffts_per_s / c.rows_per_s));
    s_fft_fill = s_avg_done = 0;
    memset(s_pow, 0, FFT_MAX * sizeof(float));

    for (int i = 0; i < PB_CLIENTS; i++) {   // the ones that follow /iq-config, and all on a new rate
        if (new_source || ws_fanout_count(&s_pb[i].out) || !s_pb[i].coeffs) pb_apply(&s_pb[i], &c, new_source);
        atomic_store(&s_pb[i].changed, false);
    }
    s_live = c;
    ESP_LOGI(TAG, "source=%s (%d Hz) center=%" PRId32 " Hz passband %d Hz (decim %d, %d taps), FFT %d x avg %d = %.1f rows/s",
             SRC_NAMES[c.source], s_fs, c.center_hz, c.pb_rate, s_pb[0].decim, s_pb[0].taps,
             c.fft_size, s_avg_count, ffts_per_s / s_avg_count);
}

typedef struct __attribute__((packed)) {
    char magic[4];
    uint32_t seq, fs;
    uint16_t bins;
    int16_t db_floor;
    uint16_t db_span, reserved;
} spec_hdr_t;

typedef struct __attribute__((packed)) {
    char magic[4];
    uint32_t seq, fs;
    int32_t center_hz;
} pb_hdr_t;

typedef struct __attribute__((packed)) {
    char magic[4];
    uint32_t seq, fs, in_dropped;
    int64_t utc_us;
    uint16_t frames;
    uint8_t bytes_per_sample, flags;
    uint8_t shift_i, shift_q;  // 2-byte samples: the 24-bit value is the sample << shift
    uint16_t reserved;
} raw_hdr_t;
#define RAW_FLAG_CLOCK_SYNCED 1
#define RAW_FLAG_I_ONLY       2

// The raw stream: the converter's samples as they came (before the DC removal
// and the I/Q corrections). Kept as 24-bit values until a message is full,
// then sent as packed 24-bit or as 16 bits with a shift per channel chosen
// from the message's peak (block floating point: at 96 kHz 384 KB/s instead
// of 576, and the step stays far below the band noise).
static int32_t *s_raw_acc;  // RAW_FRAME_FRAMES I/Q pairs, 24-bit values

static uint8_t raw_shift(const int32_t *v, int n) {
    int32_t peak = 0;
    for (int k = 0; k < n; k += 2) { int32_t a = v[k] < 0 ? -v[k] : v[k]; if (a > peak) peak = a; }
    uint8_t sh = 0;
    while (sh < 8 && (peak + (sh ? 1 << (sh - 1) : 0)) >> sh > 32767) sh++;
    return sh;
}

typedef struct { int fd; size_t len; uint8_t data[]; } raw_msg_t;

// One httpd work item at a time drains the queue (httpd_queue_work's own
// queue is a few items deep: one item per message would fail under load).
// A queued item can also vanish without an error (the control socket is UDP
// and drops what does not fit), so raw_feed() queues another when the drain
// has not run for RAW_DRAIN_STALL_US; a second drain finds nothing and returns.
static void raw_drain(void *arg) {
    atomic_store(&s_raw_drain_us, esp_timer_get_time());
    for (int sent = 0;;) {
        raw_msg_t *m;
        while (sent < RAW_SENDS_PER_WORK && xQueueReceive(s_raw_q, &m, 0) == pdTRUE) {
            if (m->fd == atomic_load(&s_raw_fd)) {
                httpd_ws_frame_t frame = { .type = HTTPD_WS_TYPE_BINARY, .payload = m->data, .len = m->len };
                if (httpd_ws_send_frame_async(s_server, m->fd, &frame) != ESP_OK) ESP_LOGD(TAG, "iq-raw: send failed");
            }
            free(m);
            sent++;
            atomic_store(&s_raw_drain_us, esp_timer_get_time());
        }
        if (uxQueueMessagesWaiting(s_raw_q) == 0) {
            atomic_store(&s_raw_work_queued, false);
            // a message that arrived in between, with nobody queued for it
            if (uxQueueMessagesWaiting(s_raw_q) == 0 || atomic_exchange(&s_raw_work_queued, true)) return;
        }
        if (sent >= RAW_SENDS_PER_WORK) {
            if (httpd_queue_work(s_server, raw_drain, NULL) != ESP_OK) atomic_store(&s_raw_work_queued, false);
            return;
        }
    }
}

static void raw_feed(const int32_t *raw, int len, int64_t t_first_us) {
    int fd = atomic_load(&s_raw_fd);
    if (fd < 0 || !s_raw_acc) { s_raw_fill = 0; return; }
    if (s_raw_fill == 0) s_raw_t0_us = t_first_us;
    int32_t *a = s_raw_acc + 2 * s_raw_fill;
    for (int n = 0; n < 2 * len; n++) a[n] = raw[n] >> 8;
    s_raw_fill += len;
    if (s_raw_fill < RAW_FRAME_FRAMES) return;
    const int frames = s_raw_fill, bytes = s_raw_bytes;
    const bool i_only = s_raw_i_only;
    const int step = i_only ? 2 : 1;  // through s_raw_acc's interleaved I, Q
    s_raw_fill = 0;
    raw_hdr_t h = { .magic = {'I', 'Q', 'R', '1'}, .seq = atomic_fetch_add(&s_raw_frames, 1), .fs = (uint32_t)s_fs,
                    .in_dropped = atomic_load(&s_in_dropped), .utc_us = s_raw_t0_us, .frames = (uint16_t)frames,
                    .bytes_per_sample = (uint8_t)bytes,
                    .flags = (time_sync_ok() ? RAW_FLAG_CLOCK_SYNCED : 0) | (i_only ? RAW_FLAG_I_ONLY : 0) };
    size_t len_out = sizeof(h) + (size_t)frames * (i_only ? 1 : 2) * bytes;
    raw_msg_t *m = heap_caps_malloc(sizeof(raw_msg_t) + len_out, MALLOC_CAP_SPIRAM);
    if (!m) { atomic_fetch_add(&s_raw_dropped, 1); return; }
    m->fd = fd;
    m->len = len_out;
    uint8_t *p = m->data + sizeof(h);
    if (bytes == 3) {
        for (int n = 0; n < 2 * frames; n += step) {
            uint32_t v = (uint32_t)s_raw_acc[n];
            *p++ = (uint8_t)v; *p++ = (uint8_t)(v >> 8); *p++ = (uint8_t)(v >> 16);
        }
    } else {
        h.shift_i = raw_shift(s_raw_acc, 2 * frames);
        h.shift_q = i_only ? 0 : raw_shift(s_raw_acc + 1, 2 * frames - 1);
        for (int n = 0; n < 2 * frames; n += step) {
            int sh = (n & 1) ? h.shift_q : h.shift_i;
            int32_t v = sh ? (s_raw_acc[n] + (1 << (sh - 1))) >> sh : s_raw_acc[n];
            v = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
            *p++ = (uint8_t)v; *p++ = (uint8_t)((uint32_t)v >> 8);
        }
    }
    memcpy(m->data, &h, sizeof(h));
    if (xQueueSend(s_raw_q, &m, 0) != pdTRUE) {  // the client is over a second behind
        free(m);
        atomic_fetch_add(&s_raw_dropped, 1);
        return;
    }
    bool queued = atomic_exchange(&s_raw_work_queued, true);
    if (queued && esp_timer_get_time() - atomic_load(&s_raw_drain_us) < RAW_DRAIN_STALL_US) return;
    if (!queued) atomic_store(&s_raw_drain_us, esp_timer_get_time());  // the stall clock starts now
    if (httpd_queue_work(s_server, raw_drain, NULL) != ESP_OK) atomic_store(&s_raw_work_queued, false);  // the next message tries again
}

static void emit_row(void) {
    const int n = s_live.fft_size;
    const float norm = 1.0f / (s_avg_count * s_win_gain2);
    const float scale = 255.0f / s_live.db_span;
    for (int k = 0; k < n; k++) {
        int src = (k + n / 2) & (n - 1);  // lowest frequency first
        float db = 10.0f * log10f(s_pow[src] * norm + 1e-20f);
        float v = (db - s_live.db_floor) * scale;
        s_row[k] = v <= 0 ? 0 : v >= 255 ? 255 : (uint8_t)v;
    }
    spec_hdr_t h = { .magic = {'I', 'Q', 'S', '1'}, .seq = atomic_fetch_add(&s_rows, 1), .fs = (uint32_t)s_fs,
                     .bins = (uint16_t)n, .db_floor = (int16_t)s_live.db_floor, .db_span = (uint16_t)s_live.db_span };
    ws_fanout_send(&s_spec_out, &h, sizeof(h), s_row, n);
}

// The status display's overview (iq_dsp_overview): a few columns of maxima,
// kept under a spinlock (written on core 1, read on core 0).
#define OVERVIEW_COLS 96
static float s_ov[OVERVIEW_COLS];
static int s_ov_fs;
static int64_t s_ov_at;
static portMUX_TYPE s_ov_lock = portMUX_INITIALIZER_UNLOCKED;

static void update_overview(void) {
    const int n = s_live.fft_size;
    const float norm = 1.0f / (s_avg_count * s_win_gain2);
    float col[OVERVIEW_COLS];
    for (int c = 0; c < OVERVIEW_COLS; c++) {
        int k0 = c * n / OVERVIEW_COLS, k1 = (c + 1) * n / OVERVIEW_COLS;
        float m = 0;
        for (int k = k0; k < k1; k++) {
            float p = s_pow[(k + n / 2) & (n - 1)];
            if (p > m) m = p;
        }
        col[c] = 10.0f * log10f(m * norm + 1e-20f);
    }
    portENTER_CRITICAL(&s_ov_lock);
    memcpy(s_ov, col, sizeof(col));
    s_ov_fs = s_fs;
    s_ov_at = esp_timer_get_time();
    portEXIT_CRITICAL(&s_ov_lock);
}

int iq_dsp_overview(float *db, int cols, int32_t *center_hz) {
    float col[OVERVIEW_COLS];
    portENTER_CRITICAL(&s_ov_lock);
    memcpy(col, s_ov, sizeof(col));
    int fs = s_ov_fs;
    int64_t at = s_ov_at;
    portEXIT_CRITICAL(&s_ov_lock);
    if (center_hz) *center_hz = s_live.center_hz;
    if (!fs || esp_timer_get_time() - at > 2000000) return 0;
    for (int c = 0; c < cols; c++) {  // resample to the caller's width, keeping maxima
        int a = c * OVERVIEW_COLS / cols, b = (c + 1) * OVERVIEW_COLS / cols;
        if (b <= a) b = a + 1;
        float m = -200;
        for (int k = a; k < b && k < OVERVIEW_COLS; k++) if (col[k] > m) m = col[k];
        db[c] = m;
    }
    return fs;
}

static void spectrum_feed(const float *i_in, const float *q_in, int len) {
    const int n = s_live.fft_size;
    for (int k = 0; k < len; k++) {
        s_fft[2 * s_fft_fill] = i_in[k] * s_win[s_fft_fill];
        s_fft[2 * s_fft_fill + 1] = q_in[k] * s_win[s_fft_fill];
        if (++s_fft_fill < n) continue;
        s_fft_fill = 0;
        dsps_fft2r_fc32(s_fft, n);
        dsps_bit_rev_fc32(s_fft, n);
        for (int b = 0; b < n; b++) s_pow[b] += s_fft[2 * b] * s_fft[2 * b] + s_fft[2 * b + 1] * s_fft[2 * b + 1];
        if (++s_avg_done < s_avg_count) continue;
        if (ws_fanout_count(&s_spec_out) > 0) emit_row();
        update_overview();
        s_avg_done = 0;
        memset(s_pow, 0, n * sizeof(float));
    }
}

static void passband_feed(pb_chan_t *p, const float *i_in, const float *q_in, int len) {
    if (!p->coeffs || !p->buf) return;  // the FIR didn't fit (design_fir)
    // Mix down: (i + jq) * nco, nco advancing by e^(j w) per sample.
    float re = p->nco_re, im = p->nco_im;
    const float sr = p->step_re, si = p->step_im;
    for (int k = 0; k < len; k++) {
        s_mix_i[k] = i_in[k] * re - q_in[k] * im;
        s_mix_q[k] = i_in[k] * im + q_in[k] * re;
        float nr = re * sr - im * si;
        im = re * si + im * sr;
        re = nr;
    }
    float mag = sqrtf(re * re + im * im);  // keep the oscillator on the unit circle
    p->nco_re = re / mag;
    p->nco_im = im / mag;

    int outs = dsps_fird_f32(&p->fir_i, s_mix_i, s_dec_i, len / p->decim);
    dsps_fird_f32(&p->fir_q, s_mix_q, s_dec_q, len / p->decim);
    const float sc = p->scale;
    for (int k = 0; k < outs; k++) {
        float vi = s_dec_i[k] * sc, vq = s_dec_q[k] * sc;
        p->buf[2 * p->fill] = (int16_t)(vi > 32767 ? 32767 : vi < -32768 ? -32768 : vi);
        p->buf[2 * p->fill + 1] = (int16_t)(vq > 32767 ? 32767 : vq < -32768 ? -32768 : vq);
        if (++p->fill < p->frame_len) continue;
        p->fill = 0;
        atomic_fetch_add(&s_pb_frames, 1);
        pb_hdr_t h = { .magic = {'I', 'Q', 'P', '1'}, .seq = p->seq++, .fs = (uint32_t)p->rate, .center_hz = p->center };
        ws_fanout_send(&p->out, &h, sizeof(h), p->buf, p->frame_len * 2 * sizeof(int16_t));
    }
}

static void dsp_task(void *arg) {
    int32_t *raw = heap_caps_malloc(BLOCK_FRAMES * 2 * sizeof(int32_t), MALLOC_CAP_SPIRAM);
    float *fi = heap_caps_malloc(BLOCK_FRAMES * sizeof(float), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    float *fq = heap_caps_malloc(BLOCK_FRAMES * sizeof(float), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    if (!raw || !fi || !fq) {
        ESP_LOGE(TAG, "DSP task: out of memory");
        vTaskDelete(NULL);
    }
    int64_t busy_us = 0, window_start = esp_timer_get_time();
    for (;;) {
        // A receive returns early with whatever is already buffered (the
        // WM8782 writes 5 ms chunks), so gather a whole block; only a timeout
        // with nothing more arriving means an idle source.
        const size_t block_bytes = BLOCK_FRAMES * 2 * sizeof(int32_t);
        size_t got = 0;
        while (got < block_bytes) {
            size_t n = xStreamBufferReceive(s_in, (uint8_t *)raw + got, block_bytes - got, pdMS_TO_TICKS(200));
            if (n == 0) break;
            got += n;
        }
        if (atomic_exchange(&s_cfg_changed, false)) { apply_config(); s_raw_fill = 0; }
        for (int i = 0; i < PB_CLIENTS; i++)
            if (atomic_exchange(&s_pb[i].changed, false)) pb_apply(&s_pb[i], &s_live, false);
        if (got < block_bytes) { s_raw_fill = 0; continue; }  // idle source
        {
            // The block's first sample, in UTC: now, less what still waits in the input buffer and the block itself.
            struct timeval tv;
            gettimeofday(&tv, NULL);
            int64_t behind = (int64_t)(xStreamBufferBytesAvailable(s_in) / (2 * sizeof(int32_t)) + BLOCK_FRAMES);
            raw_feed(raw, BLOCK_FRAMES, (int64_t)tv.tv_sec * 1000000 + tv.tv_usec - behind * 1000000 / s_fs);
        }
        int64_t t0 = esp_timer_get_time();
        const float k = 1.0f / 2147483648.0f;
        for (int n = 0; n < BLOCK_FRAMES; n++) { fi[n] = raw[2 * n] * k; fq[n] = raw[2 * n + 1] * k; }
        if (s_live.dc_removal) {
            for (int n = 0; n < BLOCK_FRAMES; n++) {
                s_dc_i += DC_ALPHA * (fi[n] - s_dc_i);
                s_dc_q += DC_ALPHA * (fq[n] - s_dc_q);
                fi[n] -= s_dc_i;
                fq[n] -= s_dc_q;
            }
        }
        float *ci = fi, *cq = fq;  // after the swap correction, I and Q trade places
        switch (s_live.correction) {
            case CORR_SWAP: ci = fq; cq = fi; break;
            case CORR_NEGATE_I: for (int n = 0; n < BLOCK_FRAMES; n++) fi[n] = -fi[n]; break;
            case CORR_NEGATE_Q: for (int n = 0; n < BLOCK_FRAMES; n++) fq[n] = -fq[n]; break;
            default: break;
        }
        spectrum_feed(ci, cq, BLOCK_FRAMES);
        for (int i = 0; i < PB_CLIENTS; i++)                  // only the passbands with a client
            if (ws_fanout_count(&s_pb[i].out)) passband_feed(&s_pb[i], ci, cq, BLOCK_FRAMES);
        int64_t t1 = esp_timer_get_time();
        busy_us += t1 - t0;
        if (t1 - window_start >= 1000000) {
            atomic_store(&s_load_permille, (uint32_t)(busy_us * 1000 / (t1 - window_start)));
            busy_us = 0;
            window_start = t1;
        }
    }
}

// ── Input ───────────────────────────────────────────────────────────────────

void iq_dsp_feed(iq_dsp_source_t src, const int32_t *iq, size_t frames) {
    if (!s_in || src != (iq_dsp_source_t)atomic_load(&s_cfg_source)) return;
    size_t bytes = frames * 2 * sizeof(int32_t);
    if (xStreamBufferSend(s_in, iq, bytes, 0) != bytes) atomic_fetch_add(&s_in_dropped, (uint32_t)frames);
}

// Synthetic 96 kHz I/Q in 10 ms blocks: three complex tones plus noise.
static void test_source_task(void *arg) {
    static const struct { float hz, dbfs; } tones[] = { { 5000, -20 }, { -12000, -40 }, { 20300, -60 } };
    enum { NT = sizeof(tones) / sizeof(tones[0]) };
    float re[NT], im[NT], sre[NT], sim[NT], amp[NT];
    for (int t = 0; t < NT; t++) {
        re[t] = 1; im[t] = 0;
        sre[t] = cosf(2 * (float)M_PI * tones[t].hz / IQ_DSP_FS_HZ);
        sim[t] = sinf(2 * (float)M_PI * tones[t].hz / IQ_DSP_FS_HZ);
        amp[t] = powf(10, tones[t].dbfs / 20);
    }
    const float noise = powf(10, -100 / 20.0f) * 1.7f;  // uniform ±a has rms a/√3; I and Q each
    int32_t *blk = heap_caps_malloc(BLOCK_FRAMES * 2 * sizeof(int32_t), MALLOC_CAP_SPIRAM);
    if (!blk) {
        ESP_LOGE(TAG, "test source: out of memory");
        vTaskDelete(NULL);
    }
    // Noise from xorshift32: esp_random() waits on the hardware RNG and, called
    // twice per sample, made this task slower than real time (it then never
    // slept and the task watchdog fired).
    uint32_t rng = esp_random() | 1;
    TickType_t wake = xTaskGetTickCount();
    for (;;) {
        vTaskDelayUntil(&wake, pdMS_TO_TICKS(10));
        if (xTaskGetTickCount() - wake > pdMS_TO_TICKS(50)) wake = xTaskGetTickCount();  // fell behind: skip, never spin
        if (atomic_load(&s_cfg_source) != IQ_DSP_SRC_TEST) continue;
        for (int n = 0; n < BLOCK_FRAMES; n++) {
            float i = 0, q = 0;
            for (int t = 0; t < NT; t++) {
                i += amp[t] * re[t];
                q += amp[t] * im[t];
                float nr = re[t] * sre[t] - im[t] * sim[t];
                im[t] = re[t] * sim[t] + im[t] * sre[t];
                re[t] = nr;
            }
            rng ^= rng << 13; rng ^= rng >> 17; rng ^= rng << 5;
            i += noise * ((int32_t)rng / 2147483648.0f);
            rng ^= rng << 13; rng ^= rng >> 17; rng ^= rng << 5;
            q += noise * ((int32_t)rng / 2147483648.0f);
            blk[2 * n] = (int32_t)(i * 2147483392.0f) & (int32_t)0xFFFFFF00;      // 24-bit, left-justified
            blk[2 * n + 1] = (int32_t)(q * 2147483392.0f) & (int32_t)0xFFFFFF00;
        }
        for (int t = 0; t < NT; t++) { float m = sqrtf(re[t] * re[t] + im[t] * im[t]); re[t] /= m; im[t] /= m; }
        iq_dsp_feed(IQ_DSP_SRC_TEST, blk, BLOCK_FRAMES);
    }
}

// ── HTTP / WebSocket ────────────────────────────────────────────────────────

static esp_err_t ws_join(httpd_req_t *req, ws_fanout_t *f) {
    if (req->method != HTTP_GET) {
        httpd_ws_frame_t frame = { 0 };  // clients only listen; drain whatever they send
        esp_err_t err = httpd_ws_recv_frame(req, &frame, 0);
        if (err == ESP_OK && frame.len > 0 && frame.len <= 256) {
            uint8_t buf[256];
            frame.payload = buf;
            err = httpd_ws_recv_frame(req, &frame, frame.len);
        }
        return err;
    }
    int fd = httpd_req_to_sockfd(req);
    if (!ws_fanout_add(f, fd)) {
        ESP_LOGW(TAG, "%s: client limit reached — refusing fd=%d", f->name, fd);
        return ESP_FAIL;
    }
    ESP_LOGI(TAG, "%s: client connected (fd=%d)", f->name, fd);
    return ESP_OK;
}
static esp_err_t spectrum_ws(httpd_req_t *req) { return ws_join(req, &s_spec_out); }
static const char *json_val(const char *j, const char *key);

// A client's own settings, from a text message on its socket (httpd task).
static void pb_settings(int fd, const char *j) {
    pb_chan_t *p = NULL;
    for (int i = 0; i < PB_CLIENTS && !p; i++) if (ws_fanout_has(&s_pb[i].out, fd)) p = &s_pb[i];
    if (!p) return;
    const char *v;
    xSemaphoreTake(s_cfg_mutex, portMAX_DELAY);
    if (!p->own) { p->want_center = s_cfg.center_hz; p->want_rate = s_cfg.pb_rate; p->want_gain = s_cfg.pb_gain_db; p->own = true; }
    int half = fs_for(s_cfg.source) / 2;
    if ((v = json_val(j, "center_hz"))) { int x = atoi(v); if (x >= -half && x <= half) p->want_center = x; }
    if ((v = json_val(j, "pb_rate"))) { int x = atoi(v); if (x == 6000 || x == 12000 || x == 24000) p->want_rate = x; }
    if ((v = json_val(j, "pb_gain_db"))) { int x = atoi(v); if (x >= 0 && x <= 48) p->want_gain = x; }
    xSemaphoreGive(s_cfg_mutex);
    atomic_store(&p->changed, true);
}

static esp_err_t passband_ws(httpd_req_t *req) {
    int fd = httpd_req_to_sockfd(req);
    if (req->method == HTTP_GET) {
        for (int i = 0; i < PB_CLIENTS; i++) {
            if (ws_fanout_count(&s_pb[i].out)) continue;
            xSemaphoreTake(s_cfg_mutex, portMAX_DELAY);
            s_pb[i].own = false;           // /iq-config's until it sends its own
            xSemaphoreGive(s_cfg_mutex);
            if (!ws_fanout_add(&s_pb[i].out, fd)) continue;
            atomic_store(&s_pb[i].changed, true);
            ESP_LOGI(TAG, "iq-passband: client connected (fd=%d, passband %d)", fd, i);
            return ESP_OK;
        }
        ESP_LOGW(TAG, "iq-passband: %d clients already — refusing fd=%d", PB_CLIENTS, fd);
        return ESP_FAIL;
    }
    httpd_ws_frame_t frame = { 0 };
    esp_err_t err = httpd_ws_recv_frame(req, &frame, 0);
    if (err == ESP_OK && frame.len > 0 && frame.len < 256) {
        char buf[256];
        frame.payload = (uint8_t *)buf;
        err = httpd_ws_recv_frame(req, &frame, frame.len);
        if (err == ESP_OK && frame.type == HTTPD_WS_TYPE_TEXT) { buf[frame.len] = 0; pb_settings(fd, buf); }
    }
    return err;
}
static esp_err_t raw_ws(httpd_req_t *req) {
    if (req->method != HTTP_GET) return ws_join(req, NULL);  // drain what the client sends
    if (!s_raw_acc || !s_raw_q) return ESP_FAIL;  // I/Q processing off, or no memory
    int fd = httpd_req_to_sockfd(req), none = -1;
    char q[32], v[8];
    int bytes = (httpd_req_get_url_query_str(req, q, sizeof(q)) == ESP_OK &&
                 httpd_query_key_value(q, "bits", v, sizeof(v)) == ESP_OK && !strcmp(v, "24")) ? 3 : 2;
    if (!atomic_compare_exchange_strong(&s_raw_fd, &none, fd)) {
        ESP_LOGW(TAG, "iq-raw: one client at a time — refusing fd=%d", fd);
        return ESP_FAIL;
    }
    s_raw_bytes = bytes;
    s_raw_i_only = httpd_req_get_url_query_str(req, q, sizeof(q)) == ESP_OK &&
                   httpd_query_key_value(q, "iq", v, sizeof(v)) == ESP_OK && !strcmp(v, "i");
    ESP_LOGI(TAG, "iq-raw: client connected (fd=%d, %d-bit%s)", fd, s_raw_bytes == 3 ? 24 : 16, s_raw_i_only ? ", I only" : "");
    return ESP_OK;
}

void iq_dsp_on_client_close(int sockfd) {
    ws_fanout_remove(&s_spec_out, sockfd);
    for (int i = 0; i < PB_CLIENTS; i++)
        if (ws_fanout_remove(&s_pb[i].out, sockfd)) {
            xSemaphoreTake(s_cfg_mutex, portMAX_DELAY);
            s_pb[i].own = false;
            xSemaphoreGive(s_cfg_mutex);
        }
    int fd = sockfd;
    atomic_compare_exchange_strong(&s_raw_fd, &fd, -1);
}

// The synthetic source's task starts only when that source is picked: its
// stack is 4 KB of internal RAM the real converters do not need otherwise.
static volatile bool s_test_task_started;
static void test_source_needed(int src) {
    if (src != IQ_DSP_SRC_TEST || s_test_task_started || !s_in) return;
    s_test_task_started = true;
    xTaskCreatePinnedToCore(test_source_task, "iq_test_src", 4096, NULL, IQ_DSP_TASK_PRIO, NULL, IQ_DSP_TASK_CORE);
}

#define NVS_ENABLED "iq_dsp_on"
static bool s_enabled = true;

static void restart_cb(void *arg) { esp_restart(); }

bool iq_dsp_enabled(void) { return s_enabled; }

static esp_err_t config_get(httpd_req_t *req) {
    xSemaphoreTake(s_cfg_mutex, portMAX_DELAY);
    iq_cfg_t c = s_cfg;
    xSemaphoreGive(s_cfg_mutex);
    int pb_clients = 0;
    uint32_t pb_dropped = 0;
    char pbs[300];
    int pn = 0;
    for (int i = 0; i < PB_CLIENTS; i++) {
        pb_chan_t *p = &s_pb[i];
        pb_dropped += p->out.dropped;
        if (!ws_fanout_count(&p->out)) continue;
        xSemaphoreTake(s_cfg_mutex, portMAX_DELAY);
        bool own = p->own;
        int32_t center = own ? p->want_center : c.center_hz;
        int rate = own ? p->want_rate : c.pb_rate, gain = own ? p->want_gain : c.pb_gain_db;
        xSemaphoreGive(s_cfg_mutex);
        pn += snprintf(pbs + pn, sizeof(pbs) - pn, "%s{\"own\":%s,\"center_hz\":%" PRId32 ",\"pb_rate\":%d,\"pb_gain_db\":%d,\"fir_memory\":\"%s\"}",
                       pb_clients++ ? "," : "", own ? "true" : "false", center, rate, gain, p->mem);
    }
    pbs[pn] = 0;
    char body[900];
    int n = snprintf(body, sizeof(body),
        "{\"fs\":%d,\"source\":\"%s\",\"center_hz\":%" PRId32 ",\"pb_rate\":%d,\"pb_gain_db\":%d,\"fft_size\":%d,\"rows_per_s\":%d,"
        "\"db_floor\":%d,\"db_span\":%d,\"iq_correction\":\"%s\",\"dc_removal\":%s,\"dsp_load_pct\":%.1f,\"input_dropped\":%" PRIu32 ",\"rows\":%" PRIu32 ","
        "\"pb_frames\":%" PRIu32 ",\"spectrum_clients\":%d,\"passband_clients\":%d,\"client_frames_dropped\":%" PRIu32 ",\"raw_clients\":%d,\"raw_frames\":%" PRIu32 ",\"raw_frames_dropped\":%" PRIu32 ",\"fir_memory\":\"%s\",\"passbands\":[%s],\"enabled\":%s}",
        fs_for(c.source), SRC_NAMES[c.source], c.center_hz, c.pb_rate, c.pb_gain_db, c.fft_size, c.rows_per_s,
        c.db_floor, c.db_span, CORR_NAMES[c.correction], c.dc_removal ? "true" : "false", atomic_load(&s_load_permille) / 10.0, atomic_load(&s_in_dropped), atomic_load(&s_rows),
        atomic_load(&s_pb_frames), ws_fanout_count(&s_spec_out), pb_clients,
        s_spec_out.dropped + pb_dropped, atomic_load(&s_raw_fd) >= 0 ? 1 : 0, atomic_load(&s_raw_frames), atomic_load(&s_raw_dropped), s_pb[0].mem, pbs, s_enabled ? "true" : "false");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, body, n);
}

static const char *json_val(const char *j, const char *key) {
    char pat[24];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(j, pat);
    if (!p || !(p = strchr(p + strlen(pat), ':'))) return NULL;
    while (*++p == ' ') {}
    return p;
}

static esp_err_t config_post(httpd_req_t *req) {
    char body[256] = { 0 };
    int len = httpd_req_recv(req, body, MIN(req->content_len, sizeof(body) - 1));
    // The CORS header is set once, by whichever response goes out: a second
    // copy makes browsers reject the response (config_get() sets its own).
    if (len <= 0) {
        httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "empty body");
    }
    const char *en = strstr(body, "\"enabled\":");
    if (en) {
        // On or off at the next boot (the buffers are claimed before the converters'): saved, then a restart.
        const char *p = en + strlen("\"enabled\":");
        while (*p == ' ') p++;
        bool want = !strncmp(p, "true", 4);
        bridge_settings_set_str(NVS_ENABLED, want ? "1" : "0");
        if (want != s_enabled) {
            static esp_timer_handle_t t;
            const esp_timer_create_args_t a = { .callback = restart_cb, .name = "iq_restart" };
            if (!t) esp_timer_create(&a, &t);
            esp_timer_start_once(t, 700 * 1000);
            ESP_LOGW(TAG, "I/Q processing %s: restarting", want ? "on" : "off");
        }
        httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
        httpd_resp_set_type(req, "application/json");
        char r[64];
        int n = snprintf(r, sizeof(r), "{\"enabled\":%s,\"reboot_required\":%s}", want ? "true" : "false",
                         want != s_enabled ? "true" : "false");
        return httpd_resp_send(req, r, n);
    }
    xSemaphoreTake(s_cfg_mutex, portMAX_DELAY);
    iq_cfg_t c = s_cfg;
    xSemaphoreGive(s_cfg_mutex);
    const char *v;
    const char *err = NULL;
    bool source_given = false, corr_given = false;
    if ((v = json_val(body, "source"))) {
        int found = -1;
        for (int i = 0; i < 4; i++) {
            size_t l = strlen(SRC_NAMES[i]);
            if (v[0] == '"' && strncmp(v + 1, SRC_NAMES[i], l) == 0 && v[1 + l] == '"') found = i;
        }
        if (found < 0) err = "source must be wm8782, pcm1808, test or none";
        else { c.source = (iq_source_t)found; source_given = true; }
    }
    if ((v = json_val(body, "center_hz"))) {
        int x = atoi(v), half = fs_for(c.source) / 2;
        if (x < -half || x > half) err = "center_hz must be within ±fs/2";
        else c.center_hz = x;
    }
    if ((v = json_val(body, "pb_rate"))) {
        int x = atoi(v);
        if (x != 6000 && x != 12000 && x != 24000) err = "pb_rate must be 6000, 12000 or 24000";
        else c.pb_rate = x;
    }
    if ((v = json_val(body, "pb_gain_db"))) {
        int x = atoi(v);
        if (x < 0 || x > 48) err = "pb_gain_db must be 0-48";
        else c.pb_gain_db = x;
    }
    if ((v = json_val(body, "fft_size"))) {
        int x = atoi(v);
        if (x != 1024 && x != 2048 && x != 4096) err = "fft_size must be 1024, 2048 or 4096";
        else c.fft_size = x;
    }
    if ((v = json_val(body, "rows_per_s"))) {
        int x = atoi(v);
        if (x < 1 || x > 30) err = "rows_per_s must be 1..30";
        else c.rows_per_s = x;
    }
    if ((v = json_val(body, "db_floor"))) {
        int x = atoi(v);
        if (x < -160 || x > 0) err = "db_floor must be -160..0";
        else c.db_floor = x;
    }
    if ((v = json_val(body, "db_span"))) {
        int x = atoi(v);
        if (x < 20 || x > 160) err = "db_span must be 20..160";
        else c.db_span = x;
    }
    if ((v = json_val(body, "iq_correction"))) {
        int found = -1;
        for (int i = 0; i < 4; i++) {
            size_t l = strlen(CORR_NAMES[i]);
            if (v[0] == '"' && strncmp(v + 1, CORR_NAMES[i], l) == 0 && v[1 + l] == '"') found = i;
        }
        if (found < 0) err = "iq_correction must be none, swap, negateI or negateQ";
        else c.correction = (iq_corr_t)found;
        corr_given = found >= 0;
    }
    if ((v = json_val(body, "dc_removal"))) c.dc_removal = strncmp(v, "true", 4) == 0;
    if (err) {
        httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, err);
    }
    xSemaphoreTake(s_cfg_mutex, portMAX_DELAY);
    s_cfg = c;
    xSemaphoreGive(s_cfg_mutex);
    atomic_store(&s_cfg_source, (int)c.source);
    test_source_needed((int)c.source);
    atomic_store(&s_cfg_changed, true);
    if (source_given) bridge_settings_set_str("iq_src", SRC_NAMES[c.source]);
    if (corr_given) bridge_settings_set_str("iq_corr", CORR_NAMES[c.correction]);
    return config_get(req);
}

iq_dsp_source_t iq_dsp_get_source(void) { return (iq_dsp_source_t)atomic_load(&s_cfg_source); }
const char *iq_dsp_source_name(iq_dsp_source_t src) { return (unsigned)src < 4 ? SRC_NAMES[src] : "none"; }
int iq_dsp_source_rate_hz(iq_dsp_source_t src) { return fs_for(src); }

void iq_dsp_set_wm8782_rate(int hz) {
    if (atomic_exchange(&s_wm_fs, hz) == hz) return;
    ESP_LOGI(TAG, "WM8782 now at %d Hz", hz);
    if (atomic_load(&s_cfg_source) == IQ_DSP_SRC_WM8782) atomic_store(&s_cfg_changed, true);
}

bool iq_dsp_parse_source(const char *name, iq_dsp_source_t *out) {
    for (int i = 0; i < 4; i++) if (strcmp(name, SRC_NAMES[i]) == 0) { *out = (iq_dsp_source_t)i; return true; }
    return false;
}

bool iq_dsp_set_source(iq_dsp_source_t src) {
    if ((unsigned)src >= 4 || !s_cfg_mutex) return false;
    xSemaphoreTake(s_cfg_mutex, portMAX_DELAY);
    s_cfg.source = src;
    xSemaphoreGive(s_cfg_mutex);
    atomic_store(&s_cfg_source, (int)src);
    atomic_store(&s_cfg_changed, true);
    test_source_needed((int)src);
    return bridge_settings_set_str("iq_src", SRC_NAMES[src]);
}

// The routes, registered whether the DSP runs or not: with it off (POST
// /iq-config {"enabled":false}) /iq-config still answers, to turn it back on.
static void register_routes(httpd_handle_t server) {
    httpd_uri_t uris[] = {
        { .uri = "/iq-spectrum", .method = HTTP_GET, .handler = spectrum_ws, .is_websocket = true },
        { .uri = "/iq-passband", .method = HTTP_GET, .handler = passband_ws, .is_websocket = true },
        { .uri = "/iq-raw", .method = HTTP_GET, .handler = raw_ws, .is_websocket = true },
        { .uri = "/iq-config", .method = HTTP_GET, .handler = config_get },
        { .uri = "/iq-config", .method = HTTP_POST, .handler = config_post },
    };
    for (size_t i = 0; i < sizeof(uris) / sizeof(uris[0]); i++) ESP_ERROR_CHECK(ws_server_register_on(server, &uris[i]));
}

void iq_dsp_start(httpd_handle_t server) {
    s_cfg_mutex = xSemaphoreCreateMutex();
    char saved[12];
    iq_dsp_source_t src;
    if (bridge_settings_get_str("iq_src", saved, sizeof(saved)) && iq_dsp_parse_source(saved, &src)) {
        s_cfg.source = src;
        atomic_store(&s_cfg_source, (int)src);
    }
    if (bridge_settings_get_str("iq_corr", saved, sizeof(saved)))   // the tap's I/Q correction (a mirrored tap: swap)
        for (int i = 0; i < 4; i++) if (strcmp(saved, CORR_NAMES[i]) == 0) s_cfg.correction = (iq_corr_t)i;
    ws_fanout_init(&s_spec_out, "iq-spectrum", server);
    for (int i = 0; i < PB_CLIENTS; i++) {
        ws_fanout_init_max(&s_pb[i].out, "iq-passband", server, 1);
        s_pb[i].nco_re = 1.0f;
        s_pb[i].mem = "none";
    }
    s_server = server;
    char on[4];
    if (bridge_settings_get_str(NVS_ENABLED, on, sizeof(on)) && on[0] == '0') {
        // Off: none of the ~36 KB of internal RAM below (buffers, FIR, two task
        // stacks) is taken; the streams stay silent, the LCD's spectrum empty.
        s_enabled = false;
        register_routes(server);
        ESP_LOGW(TAG, "I/Q processing off (POST /iq-config {\"enabled\":true} turns it on, after a restart)");
        return;
    }

    // The FFT, window, mixer and FIR buffers sit in internal RAM (touched per
    // sample); the power sum, output row, passband frame and the input slack
    // buffer in PSRAM (touched once per row/frame, sequentially).
    const uint32_t caps = MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT;
    const uint32_t ext = MALLOC_CAP_SPIRAM;
    // FFT and window in PSRAM: 48 KB of internal RAM is worth more as I2S DMA
    // rings for the three converters, and both are walked sequentially.
    s_fft = heap_caps_aligned_calloc(16, FFT_MAX * 2, sizeof(float), ext);
    s_win = heap_caps_aligned_calloc(16, FFT_MAX, sizeof(float), ext);
    s_pow = heap_caps_calloc(FFT_MAX, sizeof(float), ext);
    s_row = heap_caps_malloc(FFT_MAX, ext);
    s_mix_i = heap_caps_aligned_calloc(16, BLOCK_FRAMES, sizeof(float), caps);
    s_mix_q = heap_caps_aligned_calloc(16, BLOCK_FRAMES, sizeof(float), caps);
    s_dec_i = heap_caps_aligned_calloc(16, BLOCK_FRAMES, sizeof(float), caps);
    s_dec_q = heap_caps_aligned_calloc(16, BLOCK_FRAMES, sizeof(float), caps);
    bool pb_ok = true;
    for (int i = 0; i < PB_CLIENTS; i++)
        pb_ok &= (s_pb[i].buf = heap_caps_malloc(24000 * PB_FRAME_MS / 1000 * 2 * sizeof(int16_t), ext)) != NULL;
    s_raw_acc = heap_caps_malloc(RAW_FRAME_FRAMES * 2 * sizeof(int32_t), ext);  // no /iq-raw without these; the rest runs on
    s_raw_q = xQueueCreate(RAW_QUEUE, sizeof(raw_msg_t *));
    size_t in_bytes = IN_BUFFER_FRAMES * 2 * sizeof(int32_t);
    uint8_t *in_store = heap_caps_malloc(in_bytes + 1, MALLOC_CAP_SPIRAM);
    StaticStreamBuffer_t *in_ctl = heap_caps_malloc(sizeof(StaticStreamBuffer_t), caps);
    if (!s_fft || !s_win || !s_pow || !s_row || !s_mix_i || !s_mix_q || !s_dec_i || !s_dec_q || !pb_ok || !in_store || !in_ctl) {
        ESP_LOGE(TAG, "out of memory — I/Q processing disabled");
        return;
    }
    s_in = xStreamBufferCreateStatic(in_bytes, BLOCK_FRAMES * 2 * sizeof(int32_t), in_store, in_ctl);
    if (dsps_fft2r_init_fc32(NULL, FFT_MAX) != ESP_OK) {
        ESP_LOGE(TAG, "FFT init failed — I/Q processing disabled");
        return;
    }
    s_live.fft_size = 0;  // force the window build on the first apply_config()
    s_live.source = IQ_DSP_SRC_NONE;  // and the source setup
    // Build the working state now, before the converters, the status LCD and
    // the rest claim internal RAM: the passband FIR is the DSP's one internal
    // allocation that can grow, and it runs fastest there.
    apply_config();
    atomic_store(&s_cfg_changed, false);
    xTaskCreatePinnedToCore(dsp_task, "iq_dsp", 6144, NULL, IQ_DSP_TASK_PRIO, NULL, IQ_DSP_TASK_CORE);
    test_source_needed(atomic_load(&s_cfg_source));  // a saved "test" source

    register_routes(server);
    ESP_LOGI(TAG, "free internal RAM after start: %u KB", (unsigned)(heap_caps_get_free_size(caps) >> 10));
    ESP_LOGI(TAG, "ready: ws://<bridge>/iq-spectrum, /iq-passband, /iq-raw; GET/POST /iq-config (source wm8782 by default; pcm1808, test or none)");
}
