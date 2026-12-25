#include "ft8_rx.h"
#include "task_util.h"

#include <ctype.h>
#include <math.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>

#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/stream_buffer.h"
#include "freertos/task.h"
#include "fpga_ft8.h"
#include "fpga_ldpc.h"
#include "fpga_demod.h"
#include "fpga_track.h"
#include "ft4_rx.h"
#include "ft8_deep.h"

#include <common/monitor.h>
#include <ft8/decode.h>
#include <ft8/encode.h>
#include <ft8/message.h>

#include "audio_monitor.h"
#include "bridge_settings.h"
#include "psk_report.h"
#include "time_sync.h"
#include "ws_server.h"
#include "json_flag.h"

static const char *TAG = "ft8_rx";

#define RATE_HZ        12000
#define WINDOW_SAMPLES (15 * RATE_HZ)
#define MAX_CANDIDATES 140
#define MIN_SCORE      10
#define LDPC_ITERS     25
#define MAX_MESSAGES   50
#define MAX_WINDOWS    40   // a benchmark run's
#define RX_KEEP        4    // windows GET /ft8/decodes reports
#define RX_DT_WINDOWS  8    // windows the mean DT covers
#define HEARD_MAX      128  // senders remembered
#define HEARD_S        600  // "heard in the last 10 minutes"
#define TASK_CORE      1
#define TASK_PRIO      2
#define NVS_RX_ON      "ft8_rx_on"
#define NVS_RX_SRC     "ft8_rx_src"

// 48 -> 12 kHz in the capture tap: windowed-sinc low-pass at 4.5 kHz.
#define DEC_FACTOR 4
#define DEC_TAPS   48
// Live samples waiting for the decoder task (12 kHz int16): room for a decode
// that runs into the next window. The deep decoder (10 s budget) after the
// quick one can hold the loop ~12 s, and 8 s of room lost ~4 s of the next
// window's audio; 18 s (432 KB) left the deep pass no PSRAM for its own
// ~1.15 MB. 10 s: with the FPGA as the source the audio is the fallback's.
#define LIVE_BUFFER_S 10
// The audio clock (the board's 24.576 MHz oscillator) and NTP drift apart; a
// window's end further off than this is pulled back by skipping or padding.
#define DRIFT_FIX_MS 30

typedef struct {
    float dt, hz;
    int16_t score;
    int8_t snr;            // estimated, dB in 2500 Hz (see snr_of)
    uint8_t via;           // which decode found it: VIA_QUICK (ft8_lib) or VIA_DEEP (ft8_deep)
    uint8_t hint;          // the deep decoder's hint match: an expected message, not decoded on its own
    char text[36];
} bench_msg_t;
enum { VIA_QUICK, VIA_DEEP };

typedef struct {
    int64_t window_utc_s;  // window start (live), 0 for a WAV
    int samples;           // fed to the decoder
    int candidates;
    int decoded;
    float stft_ms;         // spectrogram, all blocks (live: spread over the window)
    float stft_block_max_ms;
    float find_ms;         // candidate search
    float ldpc_ms;         // LDPC + unpacking of the candidates decoded
    int used;              // candidates decoded (the best `cands` of them)
    float done_at_s;       // live: decode finished, seconds after the window start
    float quick_at_s;      // live, with the deep decoder: ft8_lib's quick decode went out (0: no quick pass)
    unsigned dropped;      // live: 12 kHz samples lost to a full buffer
    float dt_sum;          // sum of the messages' DT
    int16_t drift_ms;      // live: the window's end against NTP, before correction
    bool loop;             // decoded from the TX loop: the bridge's own transmission
} bench_window_t;

typedef struct {
    bench_window_t w;
    int n;
    uint16_t track;        // the track on the FT8 channel then (tracks.h; 0: none, or the audio source)
    uint32_t dial;         // RF Hz: audio 0 of its messages (0: the audio source, the VFO's)
    bool pending;          // the quick decode's messages, the deep decoder's still to come
    bench_msg_t msgs[MAX_MESSAGES];
} rx_window_t;

// a window of an FT8 channel past the first (fpga_ft8.h, design 0.27): its dial and its messages
#define XCH_MAX 3
typedef struct {
    int64_t utc_s;
    uint32_t dial;         // RF Hz: audio 0 of its messages
    uint16_t track;        // the track on the channel then (0: none)
    int candidates, n;
    bench_msg_t msgs[MAX_MESSAGES];
} xwin_t;

typedef enum { ST_IDLE, ST_WAITING, ST_RUNNING, ST_DONE, ST_ERROR } bench_state_t;
static const char *const STATE_NAMES[] = { "idle", "waiting", "running", "done", "error" };
static const char *const RX_STATE_NAMES[] = { "off", "waiting_for_clock", "listening", "decoding", "no_audio", "benchmark" };

#define HASH_SIZE 256

// The large tables, in PSRAM: internal RAM is what the I2S DMA buffers need,
// and static arrays would land there (this build keeps .bss internal).
typedef struct {
    bench_window_t windows[MAX_WINDOWS];
    bench_msg_t msgs[MAX_MESSAGES];
    struct { char callsign[12]; uint32_t hash; } calls[HASH_SIZE];
    // decode_window() scratch: candidates best first, each one's result
    ftx_candidate_t cands[MAX_CANDIDATES];
    ftx_message_t out[MAX_CANDIDATES];
    bool ok[MAX_CANDIDATES];
    ftx_message_t seen[MAX_MESSAGES];
    bench_msg_t new_msgs[MAX_MESSAGES];
    // the receiver
    rx_window_t rx[RX_KEEP];  // ring, s_rx_head the newest
    xwin_t xw[XCH_MAX][RX_KEEP];   // the other FT8 channels' windows, rings as rx (s_xhead, s_xcount)
    struct {                  // per window, oldest first (s_hist_n of them)
        int64_t utc_s;
        uint8_t decoded, candidates, used;
        int16_t after_ms;     // decode finished after the window's end
        int16_t quick_ms;     // the quick decode went out (= after_ms without the deep decoder)
        int16_t dt_ms;        // mean DT less the nominal 0.5 s (0 when nothing decoded)
        int16_t drift_ms;
    } hist[FT8_RX_HIST];
    struct { char call[12]; int64_t at_s; } heard[HEARD_MAX];
    ft8_rx_window_t cb_window;  // what the window callback is handed
} rx_mem_t;
static rx_mem_t *s_mem;

static SemaphoreHandle_t s_lock;  // guards everything below that the HTTP side or the LCD reads
// The deep pass's PSRAM (~0.9 MB at its peak, with ~1.1 MB free): this receiver's or the FT4 one's
// (ft4_rx.c, ~0.7 MB), one at a time. A binary semaphore, not a mutex: a mutex held through the whole
// deep pass kept a priority it inherited meanwhile (FreeRTOS gives it back only with no mutex held),
// and at fpga_ft8's 4 the pass starved iq_dsp and IDLE1 into the task watchdog
static StaticSemaphore_t s_big_buf;
static SemaphoreHandle_t s_big;
void ft8_rx_big_take(void) { if (s_big) xSemaphoreTake(s_big, portMAX_DELAY); }
void ft8_rx_big_give(void) { if (s_big) xSemaphoreGive(s_big); }
// the benchmark
static bench_state_t s_state;
static char s_error[64];
static bool s_live;
static float s_end_s = 15;
static int s_windows_wanted;
static int s_num_windows;
static int s_num_msgs;
static size_t s_internal_min, s_psram_used;
static unsigned s_stack_min;
// decoder settings (benchmark and receiver)
static int s_cands_limit = 60;  // candidates decoded per window, best first
static int s_ldpc_iters = LDPC_ITERS;
static int s_cores = 2;          // decode workers: this task, plus one on core 0
// the receiver
static bool s_rx_on = true;
static ft8_rx_state_t s_rx_state = FT8_RX_WAIT_CLOCK;
static int64_t s_rx_window_ms;
static uint32_t s_rx_windows;
static int s_rx_head = -1, s_rx_count;
static int s_hist_n;

static atomic_bool s_stop;          // ends a benchmark live run
static atomic_bool s_rx_interrupt;  // ends the receiver's run (a benchmark, or turned off)
static atomic_bool s_job_pending;   // a benchmark run waits for the decoder
static TaskHandle_t s_task;
static int16_t *s_wav;  // PSRAM, a WAV run's samples
static int s_wav_len;
// The last complete live window (12 kHz), for GET /ft8-bench/wav: replayed
// with POST /ft8-bench, or decoded elsewhere, it compares like with like.
static int16_t *s_last;       // PSRAM, WINDOW_SAMPLES
static int16_t *s_capture;    // the window being captured
static atomic_bool s_last_ready;

// ── 48 -> 12 kHz tap (runs in the /audio source's capture task) ────────────

static float s_dec_coef[DEC_TAPS];
static float s_dec_hist[DEC_TAPS];
static int s_dec_pos, s_dec_phase;
static StreamBufferHandle_t s_live_sb;
static atomic_uint s_dropped;
// While the bridge transmits, the receiver takes the TX loop (the PCM1808's
// right channel) instead of the /audio source: it decodes its own signal.
static atomic_bool s_from_loop;
// The window the bridge transmits in (its UTC start, s), or -1: that window,
// and only it, is the loop's. Matched by its time, not by when the receiver
// happens to start it, which can be a few ms before the flag is cleared.
static _Atomic int64_t s_loop_window_s = -1;
// Where the receiver decodes each window (12.5-15 s): 15 for the whole
// window, 14 for an early decode that leaves time to answer in the next one.
static volatile float s_rx_end_s = 15;  // a word: written and read whole
#define WINDOW_CBS 3
static ft8_rx_window_cb_t s_window_cb[WINDOW_CBS];

void ft8_rx_set_end_s(float end_s) { s_rx_end_s = end_s < 12.5f ? 12.5f : end_s > 15 ? 15 : end_s; }
void ft8_rx_add_window_cb(ft8_rx_window_cb_t cb) {
    for (int i = 0; i < WINDOW_CBS; i++)
        if (!s_window_cb[i]) { s_window_cb[i] = cb; return; }
}
static void (*s_extra_cb)(const ft8_rx_extra_t *x);
EXT_RAM_BSS_ATTR static ft8_rx_extra_t s_extra;   // the decoder task's, handed to s_extra_cb
void ft8_rx_set_extra_cb(void (*cb)(const ft8_rx_extra_t *x)) { s_extra_cb = cb; }
static void call_window_cbs(const ft8_rx_window_t *w) {
    for (int i = 0; i < WINDOW_CBS && s_window_cb[i]; i++) s_window_cb[i](w);
}

static void dec_design(void) {
    const float fc = 4500.0f / 48000.0f;
    float sum = 0;
    for (int i = 0; i < DEC_TAPS; i++) {
        float m = i - (DEC_TAPS - 1) / 2.0f;
        float sinc = m == 0 ? 2 * fc : sinf(2 * (float)M_PI * fc * m) / ((float)M_PI * m);
        float w = 0.42f - 0.5f * cosf(2 * (float)M_PI * i / (DEC_TAPS - 1)) + 0.08f * cosf(4 * (float)M_PI * i / (DEC_TAPS - 1));
        s_dec_coef[i] = sinc * w;
        sum += s_dec_coef[i];
    }
    for (int i = 0; i < DEC_TAPS; i++) s_dec_coef[i] /= sum;
}

static void decimate_push(const int16_t *in, int n) {
    int16_t out[64];
    int k = 0;
    for (int i = 0; i < n; i++) {
        s_dec_hist[s_dec_pos] = in[i];
        s_dec_pos = (s_dec_pos + 1) % DEC_TAPS;
        if (++s_dec_phase < DEC_FACTOR) continue;
        s_dec_phase = 0;
        float acc = 0;
        for (int t = 0, p = s_dec_pos; t < DEC_TAPS; t++, p = (p + 1) % DEC_TAPS) acc += s_dec_hist[p] * s_dec_coef[t];
        out[k++] = (int16_t)(acc > 32767 ? 32767 : acc < -32768 ? -32768 : acc);
        if (k == 64) {
            if (xStreamBufferSend(s_live_sb, out, sizeof(out), 0) < sizeof(out)) atomic_fetch_add(&s_dropped, k);
            k = 0;
        }
    }
    if (k && xStreamBufferSend(s_live_sb, out, k * sizeof(int16_t), 0) < k * sizeof(int16_t)) atomic_fetch_add(&s_dropped, k);
}

static void live_tap(const int16_t *in, int n) { if (!atomic_load(&s_from_loop)) decimate_push(in, n); }
static void loop_tap(const int16_t *in, int n) { if (atomic_load(&s_from_loop)) decimate_push(in, n); }

void ft8_rx_listen_loop(bool on) { atomic_store(&s_from_loop, on); }
void ft8_rx_loop_window(int64_t window_utc_s) { atomic_store(&s_loop_window_s, window_utc_s); }

// ── Callsign hash table (as lib/ft8_lib/demo/decode_ft8.c) ─────────────────

static void hash_add(const char *callsign, uint32_t hash) {
    int i = (((hash >> 12) & 0x3FFu) * 23) % HASH_SIZE;
    for (int n = 0; n < HASH_SIZE && s_mem->calls[i].callsign[0]; n++, i = (i + 1) % HASH_SIZE) {
        if ((s_mem->calls[i].hash & 0x3FFFFFu) == hash && !strcmp(s_mem->calls[i].callsign, callsign)) {
            s_mem->calls[i].hash &= 0x3FFFFFu;  // seen again: age 0
            return;
        }
    }
    if (s_mem->calls[i].callsign[0]) return;  // full
    strncpy(s_mem->calls[i].callsign, callsign, 11);
    s_mem->calls[i].callsign[11] = '\0';
    s_mem->calls[i].hash = hash;
}

static bool hash_lookup(ftx_callsign_hash_type_t type, uint32_t hash, char *callsign) {
    uint8_t shift = type == FTX_CALLSIGN_HASH_10_BITS ? 12 : type == FTX_CALLSIGN_HASH_12_BITS ? 10 : 0;
    int i = (((hash >> (12 - shift)) & 0x3FFu) * 23) % HASH_SIZE;
    for (int n = 0; n < HASH_SIZE && s_mem->calls[i].callsign[0]; n++, i = (i + 1) % HASH_SIZE) {
        if (((s_mem->calls[i].hash & 0x3FFFFFu) >> shift) == hash) {
            strcpy(callsign, s_mem->calls[i].callsign);
            return true;
        }
    }
    callsign[0] = '\0';
    return false;
}

static void hash_age(void) {
    for (int i = 0; i < HASH_SIZE; i++) {
        if (!s_mem->calls[i].callsign[0]) continue;
        uint8_t age = (uint8_t)(s_mem->calls[i].hash >> 24);
        if (age > 10) s_mem->calls[i].callsign[0] = '\0';
        else s_mem->calls[i].hash = ((uint32_t)(age + 1) << 24) | (s_mem->calls[i].hash & 0x3FFFFFu);
    }
}

static ftx_callsign_hash_interface_t s_hash_if = { .lookup_hash = hash_lookup, .save_hash = hash_add };

// Calls kept in the callsign tables (ft8_auto.c sets them): my call and the QSOs' partners, so a
// message carrying one hashed (<PU7FTW> PI26SANTA RR73, PU7FTW <PI26SANTA> -10) still decodes by
// name. Saved again after each aging (an encode saves its calls), this table's and the FT4 one's.
static char s_keep[FT8_RX_KEEP][12];
static portMUX_TYPE s_keep_mux = portMUX_INITIALIZER_UNLOCKED;

void ft8_rx_keep_call(int slot, const char *call) {
    if (slot < 0 || slot >= FT8_RX_KEEP) return;
    taskENTER_CRITICAL(&s_keep_mux);
    strlcpy(s_keep[slot], call ? call : "", sizeof(s_keep[slot]));
    taskEXIT_CRITICAL(&s_keep_mux);
}

int ft8_rx_kept_calls(char out[][12]) {
    int n = 0;
    taskENTER_CRITICAL(&s_keep_mux);
    for (int i = 0; i < FT8_RX_KEEP; i++)
        if (s_keep[i][0]) memcpy(out[n++], s_keep[i], 12);
    taskEXIT_CRITICAL(&s_keep_mux);
    return n;
}

static void hash_keep(void) {
    char k[FT8_RX_KEEP][12];
    const int n = ft8_rx_kept_calls(k);
    for (int i = 0; i < n; i++) {
        char t[16];
        ftx_message_t m;
        snprintf(t, sizeof(t), "CQ %.11s", k[i]);
        ftx_message_encode(&m, &s_hash_if, t);
    }
}

bool ft8_rx_call_known(const char *call) {
    if (!s_mem || !call[0]) return false;
    for (int i = 0; i < HASH_SIZE; i++)
        if (s_mem->calls[i].callsign[0] && !strcmp(s_mem->calls[i].callsign, call)) return true;
    return false;
}

// ── Decoding ───────────────────────────────────────────────────────────────

static float ms_since(int64_t t0) { return (esp_timer_get_time() - t0) / 1000.0f; }

static int64_t utc_ms(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (int64_t)tv.tv_sec * 1000 + tv.tv_usec / 1000;
}

// A decode runs for seconds at a priority above the idle task; without a
// pause the task watchdog fires (IDLE starved). One tick every 50 ms of work,
// per task (last_yield is the caller's own).
static void breathe(int64_t *last_yield) {
    int64_t now = esp_timer_get_time();
    if (now - *last_yield < 50000) return;
    vTaskDelay(1);
    *last_yield = esp_timer_get_time();
}
static int64_t s_last_yield;  // the decoder task's

// The LDPC job both workers take candidates from.
static const ftx_waterfall_t *s_job_wf;
static int s_job_n;
static atomic_int s_job_next;
static TaskHandle_t s_helper;
static SemaphoreHandle_t s_helper_done;

static void decode_some(int64_t *last_yield) {
    int i;
    while ((i = atomic_fetch_add(&s_job_next, 1)) < s_job_n) {
        breathe(last_yield);
        ftx_decode_status_t status;
        s_mem->ok[i] = ftx_decode_candidate(s_job_wf, &s_mem->cands[i], s_ldpc_iters, &s_mem->out[i], &status);
    }
}

// The second worker, on core 0: ftx_decode_candidate() only reads the
// spectrogram, so the two can share a window's candidates.
// Or, when s_helper_fn is set, that (the deep decoder's second worker).
static void (*volatile s_helper_fn)(void *);
static void *volatile s_helper_arg;
static int64_t s_helper_last_yield;
static void helper_task(void *arg) {
    for (;;) {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        if (s_helper_fn) s_helper_fn(s_helper_arg);
        else decode_some(&s_helper_last_yield);
        xSemaphoreGive(s_helper_done);
    }
}

static int by_score(const void *a, const void *b) {
    return ((const ftx_candidate_t *)b)->score - ((const ftx_candidate_t *)a)->score;
}

static void track_memory(void) {
    size_t internal = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    if (!s_internal_min || internal < s_internal_min) s_internal_min = internal;
    unsigned stack = uxTaskGetStackHighWaterMark(NULL);
    if (!s_stack_min || stack < s_stack_min) s_stack_min = stack;
}

// The window's median spectrogram cell: the noise floor (0.5 dB steps).
static int median_cell(const ftx_waterfall_t *wf) {
    uint32_t hist[256] = { 0 };
    size_t cells = (size_t)wf->num_blocks * wf->block_stride;
    for (size_t i = 0; i < cells; i++) hist[wf->mag[i]]++;
    size_t acc = 0;
    int v = 0;
    while (v < 255 && acc + hist[v] < cells / 2) acc += hist[v++];
    return v;
}

// SNR of a decode (dB in 2500 Hz): ft8_deep.c's estimate, calibrated against jt9.
static int snr_of(const ftx_waterfall_t *wf, const ftx_candidate_t *c, const ftx_message_t *m, int noise) {
    return ft8d_snr(wf, c, m, noise);
}

static monitor_t *s_mon_f;   // the FPGA's spectrogram (the audio's: the caller's monitor)
static bool s_no_age;        // a decode of another FT8 channel: the callsign hashes age once a window, on the first's
static int s_xhead[XCH_MAX], s_xcount[XCH_MAX];

// Candidates and LDPC on the spectrogram the monitor holds; fills w, and
// s_mem->new_msgs with the messages (best first). Returns their number.
static int decode_window_(monitor_t *mon, bench_window_t *w) {
    ftx_candidate_t *cands = s_mem->cands;
    ftx_message_t *seen = s_mem->seen;
    bench_msg_t *msgs = s_mem->new_msgs;
    int num_seen = 0;

    int64_t t0 = esp_timer_get_time();
    int n = ftx_find_candidates(&mon->wf, MAX_CANDIDATES, cands, MIN_SCORE);
    w->find_ms = ms_since(t0);
    w->candidates = n;

    t0 = esp_timer_get_time();
    qsort(cands, n, sizeof(cands[0]), by_score);
    s_job_wf = &mon->wf;
    s_job_n = n < s_cands_limit ? n : s_cands_limit;
    atomic_store(&s_job_next, 0);
    bool helped = s_cores > 1 && s_helper;
    if (helped) xTaskNotifyGive(s_helper);
    decode_some(&s_last_yield);
    if (helped) xSemaphoreTake(s_helper_done, portMAX_DELAY);
    w->used = s_job_n;

    // Unpack in score order, one task (the callsign hash table is not shared).
    w->dt_sum = 0;
    int noise = median_cell(&mon->wf);
    for (int i = 0; i < s_job_n && num_seen < MAX_MESSAGES; i++) {
        if (!s_mem->ok[i]) continue;
        const ftx_candidate_t *c = &cands[i];
        const ftx_message_t msg = s_mem->out[i];
        bool dup = false;
        for (int j = 0; j < num_seen && !dup; j++)
            dup = seen[j].hash == msg.hash && !memcmp(seen[j].payload, msg.payload, sizeof(msg.payload));
        if (dup) continue;
        seen[num_seen] = msg;
        bench_msg_t *m = &msgs[num_seen++];
        m->via = VIA_QUICK;
        m->hint = 0;
        ftx_message_offsets_t offsets;
        char text[FTX_MAX_MESSAGE_LENGTH];
        if (ftx_message_decode(&msg, &s_hash_if, text, &offsets) != FTX_MESSAGE_RC_OK) strcpy(text, "?");
        strncpy(m->text, text, sizeof(m->text) - 1);
        m->text[sizeof(m->text) - 1] = '\0';
        m->hz = (mon->min_bin + c->freq_offset + (float)c->freq_sub / mon->wf.freq_osr) / mon->symbol_period;
        m->dt = (c->time_offset + (float)c->time_sub / mon->wf.time_osr) * mon->symbol_period;
        // ft8_lib's time is that of the 0.32 s FFT around the symbol, 0.16 s after
        // its start; the FPGA's rows are aligned to UTC exactly, so the true start
        // (the deep decoder's) is known: the same less 0.16 s
        if (mon == s_mon_f) m->dt -= 2 * 0.08f;
        m->score = c->score;
        m->snr = (int8_t)snr_of(&mon->wf, c, &msg, noise);
        w->dt_sum += m->dt;
    }
    w->ldpc_ms = ms_since(t0);
    w->decoded = num_seen;
    if (!s_no_age) { hash_age(); hash_keep(); }
    track_memory();
    return num_seen;
}
// the same, the FPGA's LED wave fast meanwhile
static int decode_window(monitor_t *mon, bench_window_t *w) {
    fpga_ft8_leds_busy(0, 1);
    int n = decode_window_(mon, w);
    fpga_ft8_leds_busy(0, -1);
    return n;
}

// ── The spectrogram's source: this side's audio, the FPGA's channel, or both ──
// "fpga": the FPGA computes the spectrogram (fpga_ft8.h); "ab": both are
// decoded, the window gets the union, and the counts are kept per source.
enum { SRC_AUDIO, SRC_FPGA, SRC_AB };
static const char *const SRC_NAMES[] = { "audio", "fpga", "ab" };
static int s_src = SRC_AUDIO;
static struct {
    uint32_t windows, audio, fpga, both, short_windows;
    int last_audio, last_fpga, last_both, last_rows;
} s_ab;

// The window's messages (s_mem->new_msgs) to the automation (ft8_auto),
// as soon as there are some: it answers in the slot that has just begun.
static bool s_notified;   // this window's went already (ft8_lib's quick decode, before the deep one)
static void notify_window(const bench_window_t *w, int n_msgs) {
    if (!s_window_cb[0]) return;
    ft8_rx_window_t *cb = &s_mem->cb_window;
    cb->utc_s = w->window_utc_s;
    cb->loop = w->loop;
    cb->late = false;
    cb->n = n_msgs < FT8_RX_CB_MSGS ? n_msgs : FT8_RX_CB_MSGS;
    for (int i = 0; i < cb->n; i++) {
        const bench_msg_t *m = &s_mem->new_msgs[i];
        strlcpy(cb->msgs[i].text, m->text, sizeof(cb->msgs[i].text));
        cb->msgs[i].dt = m->dt - 0.5f;
        cb->msgs[i].hz = m->hz;
        cb->msgs[i].snr = m->snr;
        cb->msgs[i].hint = m->hint;
    }
    call_window_cbs(cb);
}

// The deep decoder's own messages (those of s_mem->new_msgs[0..n) not in quick[0..nq)), as the window's late part.
static void notify_late(const bench_window_t *w, int n, const bench_msg_t *quick, int nq) {
    if (!s_window_cb[0]) return;
    ft8_rx_window_t *cb = &s_mem->cb_window;
    cb->utc_s = w->window_utc_s;
    cb->loop = w->loop;
    cb->late = true;
    cb->n = 0;
    for (int i = 0; i < n && cb->n < FT8_RX_CB_MSGS; i++) {
        const bench_msg_t *m = &s_mem->new_msgs[i];
        bool in = false;
        for (int k = 0; k < nq && !in; k++) in = !strcmp(quick[k].text, m->text);
        if (in) continue;
        strlcpy(cb->msgs[cb->n].text, m->text, sizeof(cb->msgs[cb->n].text));
        cb->msgs[cb->n].dt = m->dt - 0.5f;
        cb->msgs[cb->n].hz = m->hz;
        cb->msgs[cb->n].snr = m->snr;
        cb->msgs[cb->n].hint = m->hint;
        cb->n++;
    }
    if (cb->n) call_window_cbs(cb);
}

// ── The deep decoder on the FPGA's channel samples (ft8_deep.h) ──
// WSJT-X's way per candidate: the samples downsampled to the signal, fine
// time and frequency sync, symbol-exact DFTs, coherent 1-3 symbol metrics,
// then belief propagation, an a-priori CQ try and OSD. On 40 windows of
// 40 m it decoded 82% of what WSJT-X's jt9 -d 3 did on the same samples
// (ft8_lib on the spectrogram alone: about half).
#define NVS_RX_DEEP "ft8_rx_deep"
static bool s_deep = true;
// The two big buffers the FT8 deep pass (a window's I and Q) and the FT4 receiver (ft4_deep.c's
// slot spectrum and samples) take turns on, under ft8_rx_big_take: taken once at boot while the PSRAM
// is whole, as the TX audio's (ft8_tx.c). FT4 took and gave back its own ~0.5 MB of them every 7.5 s,
// and at times found no block for it ("no PSRAM for the FT4 decoder").
#define BIG_BUF_BYTES 240000
_Static_assert(15 * 3200 * sizeof(float) <= BIG_BUF_BYTES, "an FT8 window's I or Q fits");
static void *s_big_mem[2];
void *ft8_rx_big_buf(int i) { return i == 0 || i == 1 ? s_big_mem[i] : NULL; }
size_t ft8_rx_big_buf_bytes(void) { return BIG_BUF_BYTES; }
static ft8d_result_t *s_deep_res;         // PSRAM
static struct {
    uint32_t windows, msgs, bp, osd, ap, hint, hints, no_samples, no_memory, quick, quick_only;
    float last_ms, max_ms;
    char stages[160];
} s_dp;

// The deep decoder's expected messages (WSJT-X's a7): each window's
// messages, for the window 30 s later (the same stations, the next step of
// their QSOs, near the same frequency). Two windows, by the slot's parity.
#define MAX_HINTS 4096
typedef struct {
    int64_t utc_s;
    int n;
    bench_msg_t m[MAX_MESSAGES];
} hint_src_t;
static hint_src_t *s_hint_src;            // [2] (PSRAM)
static ft8d_hint_t *s_hints;              // MAX_HINTS (PSRAM)

static void hints_keep(int64_t win_ms, const bench_msg_t *m, int n) {
    if (!s_hint_src) s_hint_src = heap_caps_calloc(2, sizeof(hint_src_t), MALLOC_CAP_SPIRAM);
    if (!s_hint_src) return;
    hint_src_t *h = &s_hint_src[(win_ms / 15000) & 1];
    h->utc_s = win_ms / 1000;
    h->n = n < MAX_MESSAGES ? n : MAX_MESSAGES;
    memcpy(h->m, m, h->n * sizeof(bench_msg_t));
}

static int hints_for(int64_t win_ms) {
    if (!s_hint_src) return 0;
    const hint_src_t *h = &s_hint_src[(win_ms / 15000) & 1];
    if (h->utc_s != win_ms / 1000 - 30) return 0;
    if (!s_hints) s_hints = heap_caps_malloc(MAX_HINTS * sizeof(ft8d_hint_t), MALLOC_CAP_SPIRAM);
    if (!s_hints) return 0;
    int n = 0;
    for (int i = 0; i < h->n; i++) n += ft8d_hints_from(h->m[i].text, h->m[i].hz, h->m[i].dt, s_hints + n, MAX_HINTS - n);
    return n;
}

// a tick off every 300 ms of work, per task: the watchdog's IDLE task runs
static void deep_yield(void) {
    int64_t *last = xTaskGetCurrentTaskHandle() == s_helper ? &s_helper_last_yield : &s_last_yield;
    int64_t now = esp_timer_get_time();
    if (now - *last < 300000) return;
    vTaskDelay(1);
    *last = esp_timer_get_time();
}
static void deep_spawn(void (*fn)(void *), void *arg) {
    s_helper_arg = arg;
    s_helper_fn = fn;
    xTaskNotifyGive(s_helper);
}
static void deep_join(void) {
    xSemaphoreTake(s_helper_done, portMAX_DELAY);
    s_helper_fn = NULL;
}
static int64_t deep_now(void) { return esp_timer_get_time(); }

// Returns the messages, or -1 when the window's samples are not there.
static int decode_deep(monitor_t *mon, bench_window_t *w, int64_t win_ms) {
    const int n_iq = 15 * 3200;
    if (!s_deep_res) s_deep_res = heap_caps_malloc(MAX_MESSAGES * sizeof(ft8d_result_t), MALLOC_CAP_SPIRAM);
    if (!s_deep_res || !s_big_mem[0] || !s_big_mem[1]) { s_dp.no_memory++; return -1; }
    int64_t t0 = esp_timer_get_time();
    ft8_rx_big_take();                       // the buffers are FT4's meanwhile
    float *re = s_big_mem[0], *im = s_big_mem[1];
    if (fpga_ft8_iq(win_ms, re, im, n_iq, 1500) != n_iq) { ft8_rx_big_give(); s_dp.no_samples++; return -1; }
    ft8d_iq_t iq = { .re = re, .im = im, .n = n_iq, .fs_hz = 3200.0f, .f_mid_hz = 1600.0f };
    ft8d_cfg_t cfg = FT8D_DEFAULT;
    cfg.max_cands = MAX_CANDIDATES;          // the search's own limit; the decoder skips repeats
    cfg.cands0 = s_mem->cands;               // ft8_lib's quick decode searched this waterfall just now
    cfg.n_cands0 = w->candidates;
    cfg.n_hints = hints_for(win_ms);
    cfg.hints = cfg.n_hints ? s_hints : NULL;
    cfg.ldpc_iters = s_ldpc_iters;
    // it starts about 16.5 s into the cycle (the automation has ft8_lib's quick
    // decode by then): done by about 27 s, before the next window's decode
    cfg.budget_ms = 10000;
    cfg.dm_hw = fpga_demod_window(win_ms);   // the first pass on the FPGA's demodulator, its window found there
    ft8d_stats_t st;
    ft8d_yield = deep_yield;
    ft8d_now_us = deep_now;
    bool two = s_cores > 1 && s_helper;
    ft8d_spawn = two ? deep_spawn : NULL;
    ft8d_join = two ? deep_join : NULL;
    const bool on_fpga = cfg.dm_hw || (fpga_ldpc_present() && fpga_ldpc_use());   // the LED wave, slow
    if (on_fpga) fpga_ft8_leds_busy(1, 1);
    int n = ft8d_decode_iq(&mon->wf, &iq, &cfg, s_deep_res, MAX_MESSAGES, &st);
    if (on_fpga) fpga_ft8_leds_busy(1, -1);
    ft8_rx_big_give();
    bench_msg_t *msgs = s_mem->new_msgs;
    int num = 0;
    w->dt_sum = 0;
    for (int i = 0; i < n && num < MAX_MESSAGES; i++) {
        const ft8d_result_t *r = &s_deep_res[i];
        ftx_message_offsets_t offsets;
        char text[FTX_MAX_MESSAGE_LENGTH];
        if (ftx_message_decode(&r->msg, &s_hash_if, text, &offsets) != FTX_MESSAGE_RC_OK) continue;
        bench_msg_t *m = &msgs[num++];
        m->via = VIA_DEEP;
        m->hint = r->how == FT8D_HINT;
        strncpy(m->text, text, sizeof(m->text) - 1);
        m->text[sizeof(m->text) - 1] = '\0';
        m->hz = r->hz;
        m->dt = r->dt;                    // the start; less 0.5 s, WSJT-X's DT
        m->score = r->cand.score;
        m->snr = r->snr;                  // read before its subtraction (the waterfall now holds what is left)
        w->dt_sum += m->dt;
    }
    w->candidates = st.cands;
    w->used = st.cands;
    w->find_ms = 0;
    w->ldpc_ms = ms_since(t0);
    w->decoded = num;
    s_dp.windows++; s_dp.msgs += num; s_dp.bp += st.bp; s_dp.osd += st.osd; s_dp.ap += st.ap; s_dp.hint += st.hint;
    s_dp.hints = cfg.n_hints;
    s_dp.last_ms = w->ldpc_ms;
    if (w->ldpc_ms > s_dp.max_ms) s_dp.max_ms = w->ldpc_ms;
    snprintf(s_dp.stages, sizeof(s_dp.stages), "find %.0f fft %.0f ds %.0f sync %.0f bp %.0f osd %.0f sub %.0f wf %.0f; tried %d gated %d cut %d osd %d passes %d",
             st.ms_find, st.ms_fft, st.ms_ds, st.ms_sync, st.ms_bp, st.ms_osd, st.ms_sub, st.ms_rebuild, st.tried, st.gated, st.cut, st.osd_runs,
             st.passes_run);
    ESP_LOGI(TAG, "deep %lld: %d (bp %d, osd %d, ap %d, hint %d of %d) of %d candidates, %.0f ms (%s)", (long long)(win_ms / 1000), num, st.bp,
             st.osd, st.ap, st.hint, cfg.n_hints, st.cands, w->ldpc_ms, s_dp.stages);
    hash_age();
    hash_keep();
    track_memory();
    return num;
}

static void rx_publish_quick(const bench_window_t *w, int nq);

static int decode_sources(monitor_t *mon, bench_window_t *w, int64_t win_ms, float end_s, bool rx) {
    int src = rx ? s_src : SRC_AUDIO;
    if (src == SRC_AUDIO || !s_mon_f || !fpga_ft8_active()) return decode_window(mon, w);
    int rows_wanted = (int)(end_s / 0.08f);
    if (rows_wanted > 2 * s_mon_f->wf.max_blocks) rows_wanted = 2 * s_mon_f->wf.max_blocks;
    monitor_reset(s_mon_f);
    int rows = fpga_ft8_fill(win_ms, &s_mon_f->wf, s_mon_f->min_bin, rows_wanted, 2000);
    s_ab.last_rows = rows;
    if (rows < rows_wanted * 3 / 4) {          // the FPGA's rows did not come: this side's audio
        s_ab.short_windows++;
        ESP_LOGW(TAG, "FPGA spectrogram: %d of %d rows, decoding the audio", rows, rows_wanted);
        return decode_window(mon, w);
    }
    if (src == SRC_FPGA) {
        // the deep pass reads the whole window's samples itself, so it runs after an early quick decode
        // too (the automation's 14 s); only a benchmark's short windows are quick alone
        if (!s_deep || (!rx && end_s < 14.9f)) return decode_window(s_mon_f, w);
        // ft8_lib's own decode first (about a second): the automation gets it now,
        // then the deep decoder adds what it finds, a few seconds later
        int nq = decode_window(s_mon_f, w);
        w->quick_at_s = (float)(utc_ms() - win_ms) / 1000.0f;
        if (rx) { notify_window(w, nq); s_notified = true; rx_publish_quick(w, nq); }
        bench_msg_t *quick = heap_caps_malloc((nq ? nq : 1) * sizeof(bench_msg_t), MALLOC_CAP_SPIRAM);
        if (!quick) return nq;
        memcpy(quick, s_mem->new_msgs, nq * sizeof(bench_msg_t));
        bench_window_t wq = *w;
        int n = decode_deep(s_mon_f, w, win_ms);
        if (n < 0) {                              // no samples: the quick decode it is
            *w = wq;
            memcpy(s_mem->new_msgs, quick, nq * sizeof(bench_msg_t));
            free(quick);
            return nq;
        }
        if (rx) notify_late(w, n, quick, nq);
        for (int i = 0; i < nq && n < MAX_MESSAGES; i++) {   // ft8_lib's that the deep decoder missed
            bool in = false;
            for (int k = 0; k < n && !in; k++) in = !strcmp(s_mem->new_msgs[k].text, quick[i].text);
            if (!in) { s_mem->new_msgs[n++] = quick[i]; w->dt_sum += quick[i].dt; s_dp.quick_only++; }
        }
        free(quick);
        w->decoded = n;
        s_dp.quick += nq;
        hints_keep(win_ms, s_mem->new_msgs, n);
        return n;
    }
    bench_window_t wf = *w;
    int nf = decode_window(s_mon_f, &wf);
    bench_msg_t *fm = heap_caps_malloc((nf ? nf : 1) * sizeof(bench_msg_t), MALLOC_CAP_SPIRAM);
    if (!fm) return decode_window(mon, w);
    memcpy(fm, s_mem->new_msgs, nf * sizeof(bench_msg_t));
    int na = decode_window(mon, w), n = na, both = 0;
    for (int i = 0; i < nf; i++) {
        bool in_a = false;
        for (int k = 0; k < na && !in_a; k++) in_a = !strcmp(s_mem->new_msgs[k].text, fm[i].text);
        if (in_a) both++;
        else if (n < MAX_MESSAGES) { s_mem->new_msgs[n++] = fm[i]; w->dt_sum += fm[i].dt; }
    }
    free(fm);
    w->decoded = n;
    if (wf.candidates > w->candidates) w->candidates = wf.candidates;
    s_ab.windows++; s_ab.audio += na; s_ab.fpga += nf; s_ab.both += both;
    s_ab.last_audio = na; s_ab.last_fpga = nf; s_ab.last_both = both;
    ESP_LOGI(TAG, "A/B %lld: audio %d, FPGA %d, both %d (FPGA rows %d)", (long long)(win_ms / 1000), na, nf, both, rows);
    return n;
}

// One block (a symbol, 1920 samples) into the spectrogram, timed.
static void feed_block(monitor_t *mon, const float *block, bench_window_t *w) {
    int64_t t0 = esp_timer_get_time();
    monitor_process(mon, block);
    float ms = ms_since(t0);
    w->stft_ms += ms;
    if (ms > w->stft_block_max_ms) w->stft_block_max_ms = ms;
}

// ── Results ────────────────────────────────────────────────────────────────

static void bench_publish(const bench_window_t *w, int n_msgs) {
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (s_num_windows < MAX_WINDOWS) s_mem->windows[s_num_windows++] = *w;
    memcpy(s_mem->msgs, s_mem->new_msgs, n_msgs * sizeof(s_mem->msgs[0]));
    s_num_msgs = n_msgs;
    s_psram_used = heap_caps_get_total_size(MALLOC_CAP_SPIRAM) - heap_caps_get_free_size(MALLOC_CAP_SPIRAM);
    xSemaphoreGive(s_lock);
}

// The sender of a decoded message: the second word ("TO DE ..."), or for a CQ
// the first word after CQ with a digit in it ("CQ DX DE GRID"). NULL when
// there is none (a hashed <...> call, free text). out holds 12 bytes.
static const char *sender(const char *text, char *out) {
    char words[4][14];
    int n = 0;
    for (const char *p = text; *p && n < 4;) {
        while (*p == ' ') p++;
        int k = 0;
        while (*p && *p != ' ') {
            if (k < 13) words[n][k++] = *p;
            p++;
        }
        if (k) words[n++][k] = '\0';
    }
    int pick = -1;
    if (n >= 2 && !strcmp(words[0], "CQ")) {
        for (int i = 1; i < n && pick < 0; i++) if (strpbrk(words[i], "0123456789")) pick = i;
    } else if (n >= 2) {
        pick = 1;
    }
    if (pick < 0 || words[pick][0] == '<' || strlen(words[pick]) > 11 || strlen(words[pick]) < 3) return NULL;
    if (!strpbrk(words[pick], "0123456789")) return NULL;
    strcpy(out, words[pick]);
    return out;
}

static void heard_add(const char *call, int64_t now_s) {
    int oldest = 0;
    for (int i = 0; i < HEARD_MAX; i++) {
        if (!strcmp(s_mem->heard[i].call, call)) { s_mem->heard[i].at_s = now_s; return; }
        if (s_mem->heard[i].at_s < s_mem->heard[oldest].at_s) oldest = i;
    }
    strcpy(s_mem->heard[oldest].call, call);
    s_mem->heard[oldest].at_s = now_s;
}

static int heard_count(int64_t now_s) {
    int n = 0;
    for (int i = 0; i < HEARD_MAX; i++) if (s_mem->heard[i].call[0] && now_s - s_mem->heard[i].at_s <= HEARD_S) n++;
    return n;
}

// the window's FT8 channel 1: its track and dial now (the audio source: neither)
static void rx_source(rx_window_t *r) {
    uint16_t ch[4] = { 0 };
    bool fpga = s_src != SRC_AUDIO && fpga_ft8_active();
    r->track = fpga && fpga_track_ft8_channels(ch, 4) > 0 ? ch[0] : 0;
    r->dial = fpga ? fpga_ft8_dial_rf_hz() : 0;
}

// the quick decode's messages (s_mem->new_msgs), out to GET /ft8/decodes before the deep decoder's
// (rx_publish puts the whole window in their place a few seconds later); no figures, no stations yet
static void rx_publish_quick(const bench_window_t *w, int nq) {
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_rx_head = (s_rx_head + 1) % RX_KEEP;
    if (s_rx_count < RX_KEEP) s_rx_count++;
    rx_window_t *r = &s_mem->rx[s_rx_head];
    r->w = *w;
    r->w.decoded = nq;
    r->w.done_at_s = w->quick_at_s;
    r->n = nq;
    r->pending = true;
    rx_source(r);
    memcpy(r->msgs, s_mem->new_msgs, nq * sizeof(r->msgs[0]));
    xSemaphoreGive(s_lock);
}

static void rx_publish(const bench_window_t *w, int n_msgs) {
    xSemaphoreTake(s_lock, portMAX_DELAY);
    // the quick decode's entry for this window (rx_publish_quick): the whole window in its place
    if (!(s_rx_count && s_mem->rx[s_rx_head].pending && s_mem->rx[s_rx_head].w.window_utc_s == w->window_utc_s)) {
        s_rx_head = (s_rx_head + 1) % RX_KEEP;
        if (s_rx_count < RX_KEEP) s_rx_count++;
    }
    rx_window_t *r = &s_mem->rx[s_rx_head];
    r->w = *w;
    r->n = n_msgs;
    r->pending = false;
    rx_source(r);
    memcpy(r->msgs, s_mem->new_msgs, n_msgs * sizeof(r->msgs[0]));
    if (s_hist_n == FT8_RX_HIST) memmove(s_mem->hist, s_mem->hist + 1, (FT8_RX_HIST - 1) * sizeof(s_mem->hist[0]));
    else s_hist_n++;
    typeof(s_mem->hist[0]) *h = &s_mem->hist[s_hist_n - 1];
    h->utc_s = w->window_utc_s;
    h->decoded = (uint8_t)(n_msgs > 255 ? 255 : n_msgs);
    h->candidates = (uint8_t)(w->candidates > 255 ? 255 : w->candidates);
    h->used = (uint8_t)w->used;
    h->after_ms = (int16_t)lroundf((w->done_at_s - 15.0f) * 1000);
    h->quick_ms = w->quick_at_s > 0 ? (int16_t)lroundf((w->quick_at_s - 15.0f) * 1000) : h->after_ms;
    h->dt_ms = n_msgs ? (int16_t)lroundf((w->dt_sum / n_msgs - 0.5f) * 1000) : 0;
    h->drift_ms = w->drift_ms;
    s_rx_windows++;
    char call[12];
    if (!w->loop)  // the bridge's own TX is not a station heard
        for (int i = 0; i < n_msgs; i++) if (sender(r->msgs[i].text, call)) heard_add(call, w->window_utc_s);
    xSemaphoreGive(s_lock);
}

// The FT8 channels past the first (design 0.27, a track's dial each): ft8_lib's quick decode of the
// window just published, in turn (after the first channel's, so its automation is not held up)
static void decode_extra(int64_t win_ms) {
    int nch = fpga_ft8_channels();
    if (nch < 2 || !s_mon_f || s_src == SRC_AUDIO) return;
    for (int ch = 1; ch < nch && ch <= XCH_MAX; ch++) {
        uint32_t dial = fpga_ft8_channel_dial(ch);
        if (!dial || fpga_track_ft4_track(ch)) continue;    // off, or FT4's (ft4_rx.c)
        uint16_t trk[4] = { 0 };
        fpga_track_ft8_channels(trk, 4);
        int rows_wanted = (int)(s_rx_end_s / 0.08f);
        if (rows_wanted > 2 * s_mon_f->wf.max_blocks) rows_wanted = 2 * s_mon_f->wf.max_blocks;
        monitor_reset(s_mon_f);
        int rows = fpga_ft8_fill_ch(ch, win_ms, &s_mon_f->wf, s_mon_f->min_bin, rows_wanted, 500);
        if (rows < rows_wanted * 3 / 4) {
            ESP_LOGW(TAG, "FT8 channel %d: %d of %d rows, not decoded", ch + 1, rows, rows_wanted);
            continue;
        }
        bench_window_t w = { 0 };
        s_no_age = true;
        int n = decode_window(s_mon_f, &w);
        s_no_age = false;
        xSemaphoreTake(s_lock, portMAX_DELAY);
        int c = ch - 1;
        s_xhead[c] = (s_xhead[c] + 1) % RX_KEEP;
        xwin_t *x = &s_mem->xw[c][s_xhead[c]];
        x->utc_s = win_ms / 1000;
        x->dial = dial;
        x->track = ch < 4 ? trk[ch] : 0;
        x->candidates = w.candidates;
        x->n = n;
        memcpy(x->msgs, s_mem->new_msgs, n * sizeof(x->msgs[0]));
        if (s_xcount[c] < RX_KEEP) s_xcount[c]++;
        xSemaphoreGive(s_lock);
        for (int i = 0; i < n; i++)   // the quick decode only: no hint matches here
            psk_report_offer(ch, s_mem->new_msgs[i].text, s_mem->new_msgs[i].hz, s_mem->new_msgs[i].snr, win_ms / 1000);
        if (s_extra_cb) {
            s_extra.utc_s = win_ms / 1000;
            s_extra.ch = ch;
            s_extra.track = ch < 4 ? trk[ch] : 0;
            s_extra.dial = dial;
            s_extra.n = n < FT8_RX_CB_MSGS ? n : FT8_RX_CB_MSGS;
            for (int i = 0; i < s_extra.n; i++) {
                strlcpy(s_extra.msgs[i].text, s_mem->new_msgs[i].text, sizeof(s_extra.msgs[i].text));
                s_extra.msgs[i].hz = s_mem->new_msgs[i].hz;
                s_extra.msgs[i].snr = s_mem->new_msgs[i].snr;
            }
            s_extra_cb(&s_extra);
        }
        ESP_LOGI(TAG, "FT8 channel %d %lld: %d of %d candidates, %.0f ms", ch + 1, (long long)(win_ms / 1000), n,
                 w.candidates, w.find_ms + w.ldpc_ms);
    }
}

static void set_state(bench_state_t st, const char *err) {
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_state = st;
    snprintf(s_error, sizeof(s_error), "%s", err ? err : "");
    xSemaphoreGive(s_lock);
}

static void set_rx_state(ft8_rx_state_t st, int64_t window_ms) {
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_rx_state = st;
    s_rx_window_ms = window_ms;
    xSemaphoreGive(s_lock);
}

// ── Runs ───────────────────────────────────────────────────────────────────

static void run_wav(monitor_t *mon, float *block) {
    bench_window_t w = { 0 };
    int bs = mon->block_size;
    for (int pos = 0; pos + bs <= s_wav_len && pos + bs <= WINDOW_SAMPLES; pos += bs) {
        for (int i = 0; i < bs; i++) block[i] = s_wav[pos + i] / 32768.0f;
        breathe(&s_last_yield);
        feed_block(mon, block, &w);
        w.samples = pos + bs;
    }
    bench_publish(&w, decode_window(mon, &w));
}

static bool keep_running(bool rx) { return rx ? !atomic_load(&s_rx_interrupt) : !atomic_load(&s_stop); }

// Live windows from the next boundary on the NTP clock: `windows` of them
// (0: until stopped), for the receiver (rx) or a benchmark run. false when
// the audio stopped.
static bool run_live(monitor_t *mon, float *block, int windows, float end_s, bool rx) {
    int64_t start_ms = (utc_ms() / 15000 + 1) * 15000;
    if (rx) set_rx_state(FT8_RX_LISTENING, start_ms);
    else set_state(ST_WAITING, NULL);
    for (int64_t now = utc_ms(); now < start_ms; now = utc_ms()) {
        if (!keep_running(rx)) return true;
        if (start_ms - now > 30) vTaskDelay(pdMS_TO_TICKS(start_ms - now > 200 ? 100 : 10));
    }
    xStreamBufferReset(s_live_sb);
    atomic_store(&s_dropped, 0);
    audio_monitor_set_rx_tap(live_tap);
    audio_monitor_set_loop_tap(loop_tap);
    if (!rx) set_state(ST_RUNNING, NULL);

    int bs = mon->block_size;
    int fed_limit = (int)(end_s * RATE_HZ) / bs * bs;  // the receiver's is read per window
    int16_t chunk[256];
    int skip = 0, pad = 0;  // drift correction for the next window, samples
    for (int win = 0; (windows == 0 || win < windows) && keep_running(rx); win++) {
        int64_t win_ms = start_ms + 15000LL * win;
        int64_t win_us = esp_timer_get_time() - (int64_t)(utc_ms() - win_ms) * 1000;  // its start, monotonic clock
        if (rx) set_rx_state(FT8_RX_LISTENING, win_ms);
        bench_window_t w = { .window_utc_s = win_ms / 1000, .loop = false };
        if (rx) fed_limit = (int)(s_rx_end_s * RATE_HZ) / bs * bs;
        unsigned dropped0 = atomic_load(&s_dropped);
        int in_window = 0, fill = 0;
        bool decoded = false;
        int n_msgs = 0;
        // Samples arrive in real time; blocks go into the spectrogram as they fill.
        while (in_window < WINDOW_SAMPLES) {
            int16_t *src = chunk;
            size_t got;
            if (pad > 0) {  // the audio ran late: silence stands in for what it missed
                got = pad < (int)(sizeof(chunk) / 2) ? pad : sizeof(chunk) / 2;
                if ((int)got > WINDOW_SAMPLES - in_window) got = WINDOW_SAMPLES - in_window;
                memset(chunk, 0, got * sizeof(int16_t));
                pad -= got;
            } else {
                int want = WINDOW_SAMPLES - in_window;
                if (want > (int)(sizeof(chunk) / 2)) want = sizeof(chunk) / 2;
                got = xStreamBufferReceive(s_live_sb, chunk, want * sizeof(int16_t), pdMS_TO_TICKS(500)) / sizeof(int16_t);
                if (got == 0) {
                    audio_monitor_set_rx_tap(NULL);
                    audio_monitor_set_loop_tap(NULL);
                    return false;
                }
                if (skip > 0) {  // the audio ran early: these belong to the window before
                    int k = skip < (int)got ? skip : (int)got;
                    skip -= k;
                    src += k;
                    got -= k;
                }
            }
            for (size_t i = 0; i < got; i++, in_window++) {
                s_capture[in_window] = src[i];
                if (in_window >= fed_limit) continue;  // past end_s: not decoded
                block[fill++] = src[i] / 32768.0f;
                if (fill == bs) {
                    feed_block(mon, block, &w);
                    w.samples += bs;
                    fill = 0;
                }
            }
            if (!decoded && in_window >= fed_limit) {
                // Decode now (early with end_s < 15), while the rest of the window buffers.
                if (rx) set_rx_state(FT8_RX_DECODING, win_ms);
                w.loop = w.window_utc_s == atomic_load(&s_loop_window_s);  // known by now: set before T
                n_msgs = decode_sources(mon, &w, win_ms, rx ? s_rx_end_s : end_s, rx);
                w.done_at_s = (esp_timer_get_time() - win_us) / 1e6f;
                decoded = true;
                if (rx && !s_notified) notify_window(&w, n_msgs);  // to the automation now: the next window has just begun
                s_notified = false;
                if (rx) set_rx_state(FT8_RX_LISTENING, win_ms + 15000);
            }
        }
        // Where the window's last sample really fell: now, less what still waits in the buffer.
        int backlog = (int)(xStreamBufferBytesAvailable(s_live_sb) / sizeof(int16_t)) + pad - skip;
        int drift = (int)(utc_ms() - backlog * 1000LL / RATE_HZ - (win_ms + 15000));
        w.drift_ms = (int16_t)drift;
        if (drift < -DRIFT_FIX_MS) skip += -drift * RATE_HZ / 1000;
        else if (drift > DRIFT_FIX_MS) pad += drift * RATE_HZ / 1000;

        w.dropped = atomic_load(&s_dropped) - dropped0;
        xSemaphoreTake(s_lock, portMAX_DELAY);
        int16_t *t = s_last;
        s_last = s_capture;
        s_capture = t;
        xSemaphoreGive(s_lock);
        atomic_store(&s_last_ready, true);
        if (rx) rx_publish(&w, n_msgs);
        else bench_publish(&w, n_msgs);
        if (rx) decode_extra(win_ms);
        monitor_reset(mon);
    }
    audio_monitor_set_rx_tap(NULL);
    audio_monitor_set_loop_tap(NULL);
    return true;
}

static void decoder_task(void *arg) {
    monitor_config_t cfg = { .f_min = 200, .f_max = 3000, .sample_rate = RATE_HZ, .time_osr = 2, .freq_osr = 2,
                             .protocol = FTX_PROTOCOL_FT8 };
    monitor_t mon;
    monitor_init(&mon, &cfg);
    float *block = heap_caps_malloc(mon.block_size * sizeof(float), MALLOC_CAP_SPIRAM);
    s_capture = heap_caps_malloc(WINDOW_SAMPLES * sizeof(int16_t), MALLOC_CAP_SPIRAM);
    s_last = heap_caps_malloc(WINDOW_SAMPLES * sizeof(int16_t), MALLOC_CAP_SPIRAM);
    s_mon_f = heap_caps_malloc(sizeof(monitor_t), MALLOC_CAP_SPIRAM);
    if (s_mon_f) monitor_init(s_mon_f, &cfg);
    if (!mon.wf.mag || !block || !s_capture || !s_last) {
        ESP_LOGE(TAG, "out of PSRAM — FT8 decoding disabled");
        set_rx_state(FT8_RX_OFF, 0);
        vTaskDelete(NULL);
    }
    for (;;) {
        if (atomic_load(&s_job_pending)) {
            // A benchmark run: the receiver waits.
            set_rx_state(FT8_RX_BENCH, 0);
            monitor_reset(&mon);
            set_state(ST_RUNNING, NULL);
            if (s_live) {
                if (!run_live(&mon, block, s_windows_wanted, s_end_s, false))
                    set_state(ST_ERROR, "no audio (check /audio-source)");
            } else {
                run_wav(&mon, block);
            }
            xSemaphoreTake(s_lock, portMAX_DELAY);
            if (s_state != ST_ERROR) s_state = ST_DONE;
            xSemaphoreGive(s_lock);
            free(s_wav);
            s_wav = NULL;
            atomic_store(&s_job_pending, false);
            continue;
        }
        atomic_store(&s_rx_interrupt, false);
        if (!s_rx_on) {
            set_rx_state(FT8_RX_OFF, 0);
            ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
            continue;
        }
        if (!time_sync_ok()) {
            set_rx_state(FT8_RX_WAIT_CLOCK, 0);
            ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(1000));
            continue;
        }
        monitor_reset(&mon);
        if (!run_live(&mon, block, 0, 15, true)) {
            set_rx_state(FT8_RX_NO_AUDIO, 0);
            ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(5000));
        }
    }
}

bool ft8_rx_find(int64_t window_utc_s, const char *text, float *dt, float *hz, bool *loop) {
    bool found = false;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    for (int k = 0; k < s_rx_count && !found; k++) {
        const rx_window_t *r = &s_mem->rx[(s_rx_head - k + RX_KEEP) % RX_KEEP];
        if (r->w.window_utc_s != window_utc_s) continue;
        if (loop) *loop = r->w.loop;
        for (int i = 0; i < r->n && !found; i++) {
            if (strcmp(r->msgs[i].text, text)) continue;
            *dt = r->msgs[i].dt - 0.5f;
            *hz = r->msgs[i].hz;
            found = true;
        }
    }
    xSemaphoreGive(s_lock);
    return found;
}

int64_t ft8_rx_last_decoded_utc_s(void) {
    int64_t t = 0;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    for (int i = s_hist_n - 1; i >= 0 && !t; i--) if (s_mem->hist[i].decoded) t = s_mem->hist[i].utc_s;
    xSemaphoreGive(s_lock);
    return t;
}

static int cmp_float(const void *a, const void *b) {
    float x = *(const float *)a, y = *(const float *)b;
    return x < y ? -1 : x > y;
}

float ft8_rx_median_dt(int *count) {
    float *v = heap_caps_malloc(RX_KEEP * MAX_MESSAGES * sizeof(float), MALLOC_CAP_SPIRAM);
    int n = 0;
    if (v) {
        xSemaphoreTake(s_lock, portMAX_DELAY);
        for (int k = 0; k < s_rx_count; k++) {
            const rx_window_t *r = &s_mem->rx[(s_rx_head - k + RX_KEEP) % RX_KEEP];
            if (r->w.loop) continue;
            for (int i = 0; i < r->n; i++) v[n++] = r->msgs[i].dt - 0.5f;
        }
        xSemaphoreGive(s_lock);
    }
    float med = 0;
    if (n) { qsort(v, n, sizeof(float), cmp_float); med = n % 2 ? v[n / 2] : (v[n / 2 - 1] + v[n / 2]) / 2; }
    free(v);
    *count = n;
    return med;
}

float ft8_rx_mean_dt(bool *ok) {
    ft8_rx_snap_t *s = heap_caps_malloc(sizeof(*s), MALLOC_CAP_SPIRAM);
    if (!s) { *ok = false; return 0; }
    ft8_rx_snapshot(s);
    *ok = s->dt_ok;
    float v = s->mean_dt;
    free(s);
    return v;
}

void ft8_rx_snapshot(ft8_rx_snap_t *out) {
    memset(out, 0, sizeof(*out));
    if (!s_lock || !s_mem) { out->state = FT8_RX_OFF; return; }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    out->state = s_rx_state;
    out->window_ms = s_rx_window_ms;
    out->windows = s_rx_windows;
    if (s_rx_count) {
        const rx_window_t *r = &s_mem->rx[s_rx_head];
        out->last_decoded = r->w.decoded;
        out->last_candidates = r->w.candidates;
        out->last_used = r->w.used;
        out->last_after_s = r->w.done_at_s - 15.0f;
        out->n_msgs = r->n < FT8_RX_SNAP_MSGS ? r->n : FT8_RX_SNAP_MSGS;
        for (int i = 0; i < out->n_msgs; i++) strlcpy(out->msgs[i], r->msgs[i].text, sizeof(out->msgs[i]));
        float sum = 0;
        int n = 0;
        for (int k = 0; k < s_rx_count && k < RX_DT_WINDOWS; k++) {
            const rx_window_t *x = &s_mem->rx[(s_rx_head - k + RX_KEEP) % RX_KEEP];
            if (x->w.loop) continue;  // our own TX measures our timing, not the band's
            sum += x->w.dt_sum;
            n += x->w.decoded;
        }
        out->dt_ok = n > 0;
        out->mean_dt = n ? sum / n - 0.5f : 0;
        out->stations = heard_count(r->w.window_utc_s);
    }
    out->hist_n = s_hist_n;
    for (int i = 0; i < s_hist_n; i++) out->hist_decoded[i] = s_mem->hist[i].decoded;
    xSemaphoreGive(s_lock);
}

// ── HTTP ───────────────────────────────────────────────────────────────────

static esp_err_t send_json(httpd_req_t *req, const char *status, const char *body, size_t len) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    httpd_resp_set_type(req, "application/json");
    if (status) httpd_resp_set_status(req, status);
    return httpd_resp_send(req, body, len);
}

static void json_text(char *out, size_t cap, const char *s) {
    size_t o = 0;
    for (; *s && o + 2 < cap; s++) {
        if (*s == '"' || *s == '\\') out[o++] = '\\';
        out[o++] = (*s >= 32 && *s < 127) ? *s : '?';
    }
    out[o] = '\0';
}

static size_t json_messages(char *b, size_t o, size_t cap, const bench_msg_t *msgs, int n) {
    for (int i = 0; i < n && o < cap; i++) {
        char text[80];
        json_text(text, sizeof(text), msgs[i].text);
        o += snprintf(b + o, cap - o, "%s{\"dt\":%.2f,\"hz\":%.0f,\"score\":%d,\"snr\":%d,\"via\":\"%s\",\"text\":\"%s\"}", i ? "," : "",
                      msgs[i].dt, msgs[i].hz, msgs[i].score, msgs[i].snr, msgs[i].via == VIA_DEEP ? "deep" : "quick", text);
    }
    return o;
}

static esp_err_t bench_get(httpd_req_t *req) {
    const size_t cap = 12 * 1024;
    char *b = heap_caps_malloc(cap, MALLOC_CAP_SPIRAM);
    if (!b) return httpd_resp_send_500(req);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    size_t o = snprintf(b, cap,
        "{\"state\":\"%s\",\"error\":\"%s\",\"source\":\"%s\",\"end_s\":%.1f,\"cands\":%d,\"iters\":%d,\"cores\":%d,\"windows_wanted\":%d,"
        "\"clock_ok\":%s,\"internal_free_min\":%u,\"psram_used\":%u,\"stack_free_min\":%u,\"windows\":[",
        STATE_NAMES[s_state], s_error, s_live ? "live" : "wav", s_end_s, s_cands_limit, s_ldpc_iters, s_cores, s_windows_wanted,
        time_sync_ok() ? "true" : "false", (unsigned)s_internal_min, (unsigned)s_psram_used, s_stack_min);
    for (int i = 0; i < s_num_windows && o < cap; i++) {
        const bench_window_t *w = &s_mem->windows[i];
        o += snprintf(b + o, cap - o,
            "%s{\"utc\":%lld,\"samples\":%d,\"candidates\":%d,\"used\":%d,\"decoded\":%d,\"stft_ms\":%.1f,"
            "\"stft_block_max_ms\":%.2f,\"find_ms\":%.1f,\"ldpc_ms\":%.1f,\"done_at_s\":%.2f,\"dropped\":%u}",
            i ? "," : "", (long long)w->window_utc_s, w->samples, w->candidates, w->used, w->decoded, w->stft_ms,
            w->stft_block_max_ms, w->find_ms, w->ldpc_ms, w->done_at_s, w->dropped);
    }
    if (o < cap) o += snprintf(b + o, cap - o, "],\"messages\":[");
    o = json_messages(b, o, cap, s_mem->msgs, s_num_msgs);
    if (o < cap) o += snprintf(b + o, cap - o, "]}");
    xSemaphoreGive(s_lock);
    esp_err_t r = o < cap ? send_json(req, NULL, b, o) : httpd_resp_send_500(req);
    free(b);
    return r;
}

// GET /ft8/decodes — the receiver's last windows, newest first.
// Its reply buffer is set aside (PSRAM): at the deep pass's peak a 24 KB malloc failed (the HTTP server
// runs one task, so one buffer serves)
EXT_RAM_BSS_ATTR static char s_rx_reply[48 * 1024];
static esp_err_t rx_get(httpd_req_t *req) {
    const size_t cap = sizeof s_rx_reply;
    char *b = s_rx_reply;
    ft8_rx_snap_t snap;
    ft8_rx_snapshot(&snap);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    size_t o = snprintf(b, cap,
        "{\"on\":%s,\"state\":\"%s\",\"clock_ok\":%s,\"windows\":%lu,\"stations_10min\":%d,\"mean_dt\":",
        s_rx_on ? "true" : "false", RX_STATE_NAMES[s_rx_state], time_sync_ok() ? "true" : "false",
        (unsigned long)s_rx_windows, snap.stations);
    o += snap.dt_ok ? snprintf(b + o, cap - o, "%.2f", snap.mean_dt) : snprintf(b + o, cap - o, "null");
    o += snprintf(b + o, cap - o, ",\"deep\":{\"on\":%s,\"windows\":%lu,\"messages\":%lu,\"bp\":%lu,\"osd\":%lu,\"ap\":%lu,\"hint\":%lu,\"hints\":%lu,"
                  "\"no_samples\":%lu,\"no_memory\":%lu,\"quick\":%lu,\"quick_only\":%lu,\"last_ms\":%.0f,\"max_ms\":%.0f,\"stages\":\"%s\"}",
                  s_deep ? "true" : "false", (unsigned long)s_dp.windows, (unsigned long)s_dp.msgs, (unsigned long)s_dp.bp,
                  (unsigned long)s_dp.osd, (unsigned long)s_dp.ap, (unsigned long)s_dp.hint, (unsigned long)s_dp.hints, (unsigned long)s_dp.no_samples, (unsigned long)s_dp.no_memory, (unsigned long)s_dp.quick, (unsigned long)s_dp.quick_only, s_dp.last_ms, s_dp.max_ms, s_dp.stages);
    o += snprintf(b + o, cap - o, ",\"cands\":%d,\"cores\":%d,\"source\":\"%s\",\"fpga_active\":%s,"
                  "\"ab\":{\"windows\":%lu,\"audio\":%lu,\"fpga\":%lu,\"both\":%lu,\"short_windows\":%lu,"
                  "\"last\":{\"audio\":%d,\"fpga\":%d,\"both\":%d,\"fpga_rows\":%d}},\"recent\":[",
                  s_cands_limit, s_cores, SRC_NAMES[s_src], fpga_ft8_active() ? "true" : "false",
                  (unsigned long)s_ab.windows, (unsigned long)s_ab.audio, (unsigned long)s_ab.fpga, (unsigned long)s_ab.both,
                  (unsigned long)s_ab.short_windows, s_ab.last_audio, s_ab.last_fpga, s_ab.last_both, s_ab.last_rows);
    for (int k = 0; k < s_rx_count && o < cap; k++) {
        const rx_window_t *r = &s_mem->rx[(s_rx_head - k + RX_KEEP) % RX_KEEP];
        const bench_window_t *w = &r->w;
        o += snprintf(b + o, cap - o,
            "%s{\"utc\":%lld,\"candidates\":%d,\"used\":%d,\"decoded\":%d,\"find_ms\":%.0f,\"ldpc_ms\":%.0f,"
            "\"done_at_s\":%.2f,\"quick_at_s\":%.2f,\"dropped\":%u,\"drift_ms\":%d,\"loop\":%s,"
            "\"mode\":\"ft8\",\"ch\":1,\"track\":%u,\"dial_rf_hz\":%lu,\"pending\":%s,\"messages\":[",
            k ? "," : "", (long long)w->window_utc_s, w->candidates, w->used, w->decoded, w->find_ms, w->ldpc_ms,
            w->done_at_s, w->quick_at_s > 0 ? w->quick_at_s : w->done_at_s, w->dropped, w->drift_ms, w->loop ? "true" : "false",
            r->track, (unsigned long)r->dial, r->pending ? "true" : "false");
        o = json_messages(b, o, cap, r->msgs, r->n);
        if (o < cap) o += snprintf(b + o, cap - o, "]}");
    }
    // The last FT8_RX_HIST windows' figures, oldest first, as rows:
    // [utc, decoded, candidates, used, after_ms, dt_ms, drift_ms, quick_ms]
    // the other FT8 channels (design 0.27): "ch" as the tracks' states number them (2, 3)
    if (o < cap) o += snprintf(b + o, cap - o, "],\"channels\":[");
    int first = 1;
    for (int c = 0; c < XCH_MAX && o < cap; c++) {
        if (!s_xcount[c]) continue;
        o += snprintf(b + o, cap - o, "%s{\"ch\":%d,\"recent\":[", first ? "" : ",", c + 2);
        first = 0;
        for (int k = 0; k < s_xcount[c] && o < cap; k++) {
            const xwin_t *x = &s_mem->xw[c][(s_xhead[c] - k + RX_KEEP) % RX_KEEP];
            o += snprintf(b + o, cap - o, "%s{\"utc\":%lld,\"mode\":\"ft8\",\"ch\":%d,\"track\":%u,\"dial_rf_hz\":%lu,\"candidates\":%d,\"decoded\":%d,\"messages\":[",
                          k ? "," : "", (long long)x->utc_s, c + 2, x->track, (unsigned long)x->dial, x->candidates, x->n);
            o = json_messages(b, o, cap, x->msgs, x->n);
            if (o < cap) o += snprintf(b + o, cap - o, "]}");
        }
        if (o < cap) o += snprintf(b + o, cap - o, "]}");
    }
    o = ft4_rx_channels_json(b, o, cap, &first);         // the FT4 channels' slots ("mode":"ft4")
    if (o < cap) o += snprintf(b + o, cap - o, "],\"history\":[");
    for (int i = 0; i < s_hist_n && o < cap; i++) {
        const typeof(s_mem->hist[0]) *h = &s_mem->hist[i];
        o += snprintf(b + o, cap - o, "%s[%lld,%u,%u,%u,%d,%d,%d,%d]", i ? "," : "", (long long)h->utc_s, h->decoded,
                      h->candidates, h->used, h->after_ms, h->dt_ms, h->drift_ms, h->quick_ms);
    }
    if (o < cap) o += snprintf(b + o, cap - o, "]}");
    xSemaphoreGive(s_lock);
    return o < cap ? send_json(req, NULL, b, o) : httpd_resp_send_500(req);
}

bool ft8_rx_is_on(void) { return s_rx_on; }
void ft8_rx_use_fpga(void) {
    bool was = s_rx_on;
    if (s_src != 1) { s_src = 1; bridge_settings_set_str(NVS_RX_SRC, SRC_NAMES[1]); }
    if (!was) {
        s_rx_on = true;
        bridge_settings_set_str(NVS_RX_ON, "1");
        atomic_store(&s_rx_interrupt, false);
        xTaskNotifyGive(s_task);
    }
}

// POST /ft8/rx — {"on":true|false}, saved.
static esp_err_t rx_post(httpd_req_t *req) {
    char body[64] = { 0 };
    httpd_req_recv(req, body, req->content_len < sizeof(body) - 1 ? req->content_len : sizeof(body) - 1);
    bool on = s_rx_on;
    bool any = false;
    if (json_flag(body, "on") == 1) { on = true; any = true; }
    else if (json_flag(body, "on") == 0) { on = false; any = true; }
    for (int i = 0; i < 3; i++) {
        char pat[32];
        snprintf(pat, sizeof(pat), "\"source\":\"%s\"", SRC_NAMES[i]);
        if (strstr(body, pat)) {
            s_src = i;
            bridge_settings_set_str(NVS_RX_SRC, SRC_NAMES[i]);
            any = true;
        }
    }
    if (json_flag(body, "deep") >= 0) {
        s_deep = json_flag(body, "deep") == 1;
        bridge_settings_set_str(NVS_RX_DEEP, s_deep ? "1" : "0");
        any = true;
    }
    if (!any) return send_json(req, "400 Bad Request", "{\"error\":\"send {\\\"on\\\":true|false} or {\\\"source\\\":\\\"audio|fpga|ab\\\"}\"}", 79);
    s_rx_on = on;
    bridge_settings_set_str(NVS_RX_ON, on ? "1" : "0");
    atomic_store(&s_rx_interrupt, !on);
    xTaskNotifyGive(s_task);
    return rx_get(req);
}

// GET /ft8-bench/wav — the last complete live window, a 12 kHz mono WAV.
static esp_err_t bench_wav(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    if (!atomic_load(&s_last_ready)) return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "no live window yet");
    uint32_t data = WINDOW_SAMPLES * 2;
    uint8_t h[44] = { 'R', 'I', 'F', 'F' };
    uint32_t v[] = { 36 + data, 0, 0, 16, 1 | (1 << 16), RATE_HZ, RATE_HZ * 2, 2 | (16 << 16), 0, data };
    memcpy(h + 4, &v[0], 4);
    memcpy(h + 8, "WAVEfmt ", 8);
    memcpy(h + 16, &v[3], 4);
    memcpy(h + 20, &v[4], 4);
    memcpy(h + 24, &v[5], 4);
    memcpy(h + 28, &v[6], 4);
    memcpy(h + 32, &v[7], 4);
    memcpy(h + 36, "data", 4);
    memcpy(h + 40, &v[9], 4);
    httpd_resp_set_type(req, "audio/wav");
    if (httpd_resp_send_chunk(req, (const char *)h, sizeof(h)) != ESP_OK) return ESP_FAIL;
    // A copy, so a live run can keep swapping buffers meanwhile.
    int16_t *copy = heap_caps_malloc(data, MALLOC_CAP_SPIRAM);
    if (!copy) return httpd_resp_send_chunk(req, NULL, 0);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    memcpy(copy, s_last, data);
    xSemaphoreGive(s_lock);
    esp_err_t r = ESP_OK;
    for (uint32_t o = 0; o < data && r == ESP_OK; o += 8192)
        r = httpd_resp_send_chunk(req, (const char *)copy + o, data - o < 8192 ? data - o : 8192);
    free(copy);
    if (r == ESP_OK) r = httpd_resp_send_chunk(req, NULL, 0);
    return r;
}

static bool query_param(httpd_req_t *req, const char *key, char *out, size_t cap) {
    char q[96];
    return httpd_req_get_url_query_str(req, q, sizeof(q)) == ESP_OK && httpd_query_key_value(q, key, out, cap) == ESP_OK;
}

// The samples of a 12 kHz mono 16-bit WAV in buf, or NULL.
static const int16_t *wav_samples(const uint8_t *buf, size_t len, int *count) {
    if (len < 12 || memcmp(buf, "RIFF", 4) || memcmp(buf + 8, "WAVE", 4)) return NULL;
    bool fmt_ok = false;
    for (size_t p = 12; p + 8 <= len;) {
        uint32_t sz = buf[p + 4] | buf[p + 5] << 8 | buf[p + 6] << 16 | (uint32_t)buf[p + 7] << 24;
        const uint8_t *d = buf + p + 8;
        if (!memcmp(buf + p, "fmt ", 4) && sz >= 16 && p + 8 + 16 <= len) {
            uint16_t format = d[0] | d[1] << 8, channels = d[2] | d[3] << 8, bits = d[14] | d[15] << 8;
            uint32_t rate = d[4] | d[5] << 8 | d[6] << 16 | (uint32_t)d[7] << 24;
            fmt_ok = format == 1 && channels == 1 && bits == 16 && rate == RATE_HZ;
        } else if (!memcmp(buf + p, "data", 4)) {
            if (!fmt_ok) return NULL;
            size_t n = sz < len - p - 8 ? sz : len - p - 8;
            *count = (int)(n / 2);
            return (const int16_t *)d;
        }
        p += 8 + sz + (sz & 1);
    }
    return NULL;
}

static void reset_results(void) {
    s_num_windows = 0;
    s_num_msgs = 0;
    s_internal_min = 0;
    s_stack_min = 0;
    s_error[0] = '\0';
}

// Hands the decoder a benchmark run: the receiver stops after its window.
static void start_job(void) {
    atomic_store(&s_stop, false);
    atomic_store(&s_job_pending, true);
    atomic_store(&s_rx_interrupt, true);
    xTaskNotifyGive(s_task);
}

static esp_err_t bench_post(httpd_req_t *req) {
    char v[16];
    if (query_param(req, "stop", v, sizeof(v))) {
        atomic_store(&s_stop, true);
        return bench_get(req);
    }
    if (atomic_load(&s_job_pending)) return send_json(req, "409 Conflict", "{\"error\":\"a run is in progress\"}", 33);
    // Decoder settings, for either mode: cands=1-140, iters=1-50, cores=1|2.
    if (query_param(req, "cands", v, sizeof(v)) && atoi(v) >= 1 && atoi(v) <= MAX_CANDIDATES) s_cands_limit = atoi(v);
    if (query_param(req, "iters", v, sizeof(v)) && atoi(v) >= 1 && atoi(v) <= 50) s_ldpc_iters = atoi(v);
    if (query_param(req, "cores", v, sizeof(v)) && (atoi(v) == 1 || atoi(v) == 2)) s_cores = atoi(v);

    if (query_param(req, "live", v, sizeof(v))) {
        int n = atoi(v);
        float end_s = 15;
        char e[16];
        if (query_param(req, "end_s", e, sizeof(e))) end_s = strtof(e, NULL);
        if (n < 1 || n > MAX_WINDOWS || end_s < 12.5f || end_s > 15)
            return send_json(req, "400 Bad Request", "{\"error\":\"live is 1-40, end_s 12.5-15\"}", 39);
        xSemaphoreTake(s_lock, portMAX_DELAY);
        reset_results();
        s_live = true;
        s_windows_wanted = n;
        s_end_s = end_s;
        s_state = ST_WAITING;
        xSemaphoreGive(s_lock);
    } else {
        if (req->content_len < 44 || req->content_len > 44 + WINDOW_SAMPLES * 2 + 1024)
            return send_json(req, "400 Bad Request", "{\"error\":\"send a 12 kHz mono 16-bit WAV, up to 15 s\"}", 52);
        uint8_t *buf = heap_caps_malloc(req->content_len, MALLOC_CAP_SPIRAM);
        if (!buf) return httpd_resp_send_500(req);
        size_t got = 0;
        while (got < req->content_len) {
            int r = httpd_req_recv(req, (char *)buf + got, req->content_len - got);
            if (r == HTTPD_SOCK_ERR_TIMEOUT) continue;
            if (r <= 0) { free(buf); return ESP_FAIL; }
            got += r;
        }
        int count = 0;
        const int16_t *samples = wav_samples(buf, got, &count);
        if (!samples || count < RATE_HZ) {
            free(buf);
            return send_json(req, "400 Bad Request", "{\"error\":\"send a 12 kHz mono 16-bit WAV, up to 15 s\"}", 52);
        }
        // Keep only the samples (aligned for int16 reads).
        int16_t *wav = heap_caps_malloc(count * sizeof(int16_t), MALLOC_CAP_SPIRAM);
        if (wav) memcpy(wav, samples, count * sizeof(int16_t));
        free(buf);
        if (!wav) return httpd_resp_send_500(req);
        xSemaphoreTake(s_lock, portMAX_DELAY);
        reset_results();
        s_wav = wav;
        s_live = false;
        s_wav_len = count;
        s_windows_wanted = 1;
        s_end_s = 15;
        s_state = ST_RUNNING;
        xSemaphoreGive(s_lock);
    }
    start_job();
    return bench_get(req);
}

void ft8_rx_start(void) {
    s_lock = xSemaphoreCreateMutex();
    s_big = xSemaphoreCreateBinaryStatic(&s_big_buf);
    xSemaphoreGive(s_big);
    for (int i = 0; i < 2; i++) s_big_mem[i] = heap_caps_malloc(BIG_BUF_BYTES, MALLOC_CAP_SPIRAM);
    if (!s_big_mem[0] || !s_big_mem[1]) ESP_LOGE(TAG, "no PSRAM for the deep passes' buffers: quick decodes only");
    s_mem = heap_caps_calloc(1, sizeof(*s_mem), MALLOC_CAP_SPIRAM);
    dec_design();
    size_t sb_bytes = LIVE_BUFFER_S * RATE_HZ * sizeof(int16_t);
    uint8_t *store = heap_caps_malloc(sb_bytes + 1, MALLOC_CAP_SPIRAM);
    StaticStreamBuffer_t *ctl = heap_caps_malloc(sizeof(StaticStreamBuffer_t), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    if (!s_lock || !s_mem || !store || !ctl) { ESP_LOGE(TAG, "out of memory — FT8 decoding disabled"); return; }
    s_live_sb = xStreamBufferCreateStatic(sb_bytes, sizeof(int16_t), store, ctl);
    char on[4];
    if (bridge_settings_get_str(NVS_RX_ON, on, sizeof(on))) s_rx_on = on[0] == '1';
    {
        char src[8];
        if (bridge_settings_get_str(NVS_RX_SRC, src, sizeof(src)))
            for (int i = 0; i < 3; i++) if (!strcmp(src, SRC_NAMES[i])) s_src = i;
        if (bridge_settings_get_str(NVS_RX_DEEP, src, sizeof(src))) s_deep = src[0] == '1';
    }
    s_helper_done = xSemaphoreCreateBinary();
    if (!s_helper_done || task_create_caps(helper_task, "ft8_help", 12 * 1024, NULL, 1, &s_helper, 0,
                                                          MALLOC_CAP_SPIRAM) != pdPASS) {
        ESP_LOGW(TAG, "no core 0 helper: decoding on one core");
        s_helper = NULL;
    }
    // 48 KB: ft8_lib's monitor_process() keeps two nfft-sized arrays on the
    // stack (~31 KB at 12 kHz), on top of the LDPC decoder's.
    if (task_create_caps(decoder_task, "ft8_rx", 48 * 1024, NULL, TASK_PRIO, &s_task, TASK_CORE,
                                        MALLOC_CAP_SPIRAM) != pdPASS) {
        ESP_LOGE(TAG, "could not start the decoder task");
        return;
    }
    httpd_handle_t server = ws_server_get_httpd();
    const httpd_uri_t uris[] = {
        { .uri = "/ft8/decodes", .method = HTTP_GET, .handler = rx_get },
        { .uri = "/ft8/rx", .method = HTTP_POST, .handler = rx_post },
        { .uri = "/ft8-bench", .method = HTTP_GET, .handler = bench_get },
        { .uri = "/ft8-bench", .method = HTTP_POST, .handler = bench_post },
        { .uri = "/ft8-bench/wav", .method = HTTP_GET, .handler = bench_wav },
    };
    for (size_t i = 0; i < sizeof(uris) / sizeof(uris[0]); i++)
        if (ws_server_register_on(server, &uris[i]) != ESP_OK) ESP_LOGE(TAG, "could not register %s", uris[i].uri);
    ESP_LOGI(TAG, "FT8 receiver %s", s_rx_on ? "on" : "off");
}

bool ft8_rx_source_fpga(void) { return s_src != SRC_AUDIO && s_mon_f && fpga_ft8_active(); }
