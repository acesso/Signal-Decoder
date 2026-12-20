#include "ft8_tx.h"
#include "task_util.h"

#include <math.h>
#include <stdatomic.h>
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>

#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_rom_crc.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#include <ft8/constants.h>
#include <ft8/encode.h>
#include <ft8/message.h>

#include "audio_monitor.h"
#include "bridge_settings.h"
#include "bridge_state.h"
#include "cat_bridge.h"
#include "fpga_ft8.h"
#include "fpga_link.h"
#include "ft4_rx.h"
#include "fpga_track.h"
#include "tracks.h"
#include "ft8_rx.h"
#include "time_sync.h"
#include "tx_control.h"
#include "ws_server.h"
#include "json_flag.h"

static const char *TAG = "ft8_tx";

#define RATE_HZ        TX_BUFFER_SAMPLE_RATE_HZ
#define AMPLITUDE      (0.9f * 32767)
#define AUDIO_AT_MS    500          // FT8 and FT4 start 0.5 s into the slot (DT 0)
#define AUDIO_LEAD_MS  100          // the DAC queue ahead of the converter
#define PREP_MS        1200         // a request needs this long before its slot
// The two modes: slot, symbols, the hard stop (un-keyed by then whatever happens), how late a slot
// may have begun (a reply to an early decode) and by when a late start still un-keys
typedef struct { const char *name; int slot_ms, nn, hard_stop_ms, late_max_ms, slot_end_ms; float bt, sym_s; } mode_par_t;
static const mode_par_t MODES[2] = {
    [FT8_TX_FT8] = { "FT8", 15000, FT8_NN, 13300, 1500, 14800, 2.0f, FT8_SYMBOL_PERIOD },  // 12.64 s of audio
    [FT8_TX_FT4] = { "FT4", 7500, FT4_NN, 5900, 700, 7300, 1.0f, FT4_SYMBOL_PERIOD },      // 5.04 s
};
#define GFSK_K         5.336446f    // pi * sqrt(2 / ln 2)
#define NO_AUDIO_MIC   8            // a TA mic peak under this: no audio reached the radio
#define GATED_EDGE_PCT 3            // more gating than this: the carrier dropped out (txReport.ts)
#define NVS_CALL       "ft8_call"
#define NVS_GRID       "ft8_grid"
#define NVS_TRK8       "tx_trk8"      // the TX track per mode (tracks.h id), 0: by the channels
#define NVS_TRK4       "tx_trk4"
#define NVS_SPLIT_RX   "ft8_split_rx" // the receive dial while a split TX has the dial hopped, else 0
#define HOP_READBACK_MS 1000        // the radio reads back a new dial in ~0.1 s
#define SPLIT_REACH_HZ 48000        // a split TX dial within the I/Q span of the receive dial (the same band)

typedef enum { TX_IDLE, TX_SCHEDULED, TX_KEYING, TX_SENDING, TX_FINISHING, TX_DONE, TX_FAILED } tx_state_t;
static const char *const TX_STATE_NAMES[] = { "idle", "scheduled", "keying", "sending", "finishing", "done", "failed" };

static SemaphoreHandle_t s_lock;
static TaskHandle_t s_task;
static char s_call[12], s_grid[8];

// The job and its result (under s_lock)
static tx_state_t s_state;
static int s_mode;                // FT8_TX_FT8 or FT8_TX_FT4
static char s_msg[40];
static int s_hz;
static bool s_dry;
static bool s_manage_diag;        // this job switches diagnostic mode on and off itself
static int64_t s_window_ms;
static char s_error[96];
static bool s_ptt_confirmed, s_rx_confirmed;
static bool s_ta_seen;
static int s_ta[5];               // mic peak, envelope peak, clip %, envelope avg, gated %
static bool s_own_found;
static float s_own_dt, s_own_hz;
static int64_t s_audio_late_ms;   // audio start against its target
static uint32_t s_tx_dial;        // the dial it keyed on
static bool s_split;              // the dial hopped there from the receive dial
// The newest TA report said no audio reached the radio (as in loop mode,
// where the PCM5102A feeds the PCM1808 instead of the radio): on air is
// refused until a transmission (a dry run) shows audio again.
static bool s_no_audio_block;

static const char *ta_verdict(const int ta[5]) {
    if (ta[0] < NO_AUDIO_MIC) return "no_audio";
    if (ta[4] > GATED_EDGE_PCT) return "gated";
    return "ok";
}

static atomic_bool s_stop;

// What tx_task runs when notified: an FT8 transmission (ft8_tx_send), a TUNE by
// hand (POST /tune), or the end of a voice over cut by its watchdog.
enum { JOB_FT8, JOB_TUNE, JOB_VOICE_END };
static atomic_int s_job;

// What the radio said (frame observer, any task)
static atomic_bool s_radio_tx;    // TX0 seen, RX0 not since
static atomic_int s_radio_mode;   // MD digit, -1 unknown
static atomic_int s_radio_diag;   // DG 0/1, -1 unknown
static atomic_int s_radio_tune;   // TU 0/1 (CW tune flag), -1 unknown
static atomic_int s_radio_drive;  // DR 0..8, -1 unknown
static atomic_bool s_service;     // a TUNE or a TX level calibration runs
static atomic_uint s_ta_seq;
static int s_ta_last[5];

static int64_t utc_ms(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (int64_t)tv.tv_sec * 1000 + tv.tv_usec / 1000;
}

static void on_frame(bool from_radio, const char *f, size_t len) {
    if (!from_radio || len < 2) return;
    if (len >= 3 && !strncmp(f, "TX", 2) && f[2] >= '0' && f[2] <= '9') atomic_store(&s_radio_tx, true);
    else if (len >= 3 && !strncmp(f, "RX", 2) && f[2] >= '0' && f[2] <= '9') atomic_store(&s_radio_tx, false);
    else if (len == 3 && !strncmp(f, "MD", 2)) atomic_store(&s_radio_mode, f[2] - '0');
    else if (len == 3 && !strncmp(f, "DG", 2)) atomic_store(&s_radio_diag, f[2] - '0');
    else if (len == 3 && !strncmp(f, "TU", 2)) atomic_store(&s_radio_tune, f[2] - '0');
    else if (len == 3 && !strncmp(f, "DR", 2)) atomic_store(&s_radio_drive, f[2] - '0');
    else if (len > 2 && !strncmp(f, "TA", 2)) {
        char b[48];
        size_t n = len - 2 < sizeof(b) - 1 ? len - 2 : sizeof(b) - 1;
        memcpy(b, f + 2, n);
        b[n] = '\0';
        int v[5];
        if (sscanf(b, "%d,%d,%d,%d,%d", &v[0], &v[1], &v[2], &v[3], &v[4]) == 5) {
            memcpy(s_ta_last, v, sizeof(v));
            atomic_fetch_add(&s_ta_seq, 1);
        }
    }
}

static void cat(const char *cmd) { cat_bridge_write((const uint8_t *)cmd, strlen(cmd)); }

static void set_state(tx_state_t st) {
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_state = st;
    xSemaphoreGive(s_lock);
}

static void fail(const char *why) {
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_state = TX_FAILED;
    strlcpy(s_error, why, sizeof(s_error));
    xSemaphoreGive(s_lock);
    ESP_LOGW(TAG, "%s", why);
}

static void sleep_until_utc(int64_t t_ms) {
    for (int64_t now = utc_ms(); now < t_ms && !atomic_load(&s_stop); now = utc_ms()) {
        int64_t d = t_ms - now;
        vTaskDelay(pdMS_TO_TICKS(d > 40 ? (d > 200 ? 100 : d - 20) : 1) ?: 1);
    }
}

// ── Encoding ───────────────────────────────────────────────────────────────

static bool no_lookup(ftx_callsign_hash_type_t t, uint32_t h, char *c) { c[0] = '\0'; return false; }
static void no_save(const char *c, uint32_t h) {}
static ftx_callsign_hash_interface_t s_no_hash = { .lookup_hash = no_lookup, .save_hash = no_save };

// The message's sender, as the receiver counts it (ft8_rx.c sender()).
static bool sender_is(const char *text, const char *call) {
    char w[4][14];
    int n = 0;
    for (const char *p = text; *p && n < 4;) {
        while (*p == ' ') p++;
        int k = 0;
        while (*p && *p != ' ') { if (k < 13) w[n][k++] = *p; p++; }
        if (k) w[n++][k] = '\0';
    }
    if (n < 2) return false;
    if (!strcmp(w[0], "CQ")) {
        for (int i = 1; i < n; i++) if (strpbrk(w[i], "0123456789")) return !strcmp(w[i], call);
        return false;
    }
    return !strcmp(w[1], call);
}

// GFSK as lib/ft8_lib/demo/gen_ft8.c (synth_gfsk), at RATE_HZ, into out
// (nn symbols of nsps samples). Its per-sample phase step (gen_ft8's dphi
// array, 829 KB of floats for FT8) is summed per sample instead: the symbols whose
// 3-symbol pulse covers it, and the first and last tones extended past the ends.
static int mode_nsps(int mode) { return (int)(0.5f + RATE_HZ * MODES[mode].sym_s); }
static int synth_samples_of(int mode) { return MODES[mode].nn * mode_nsps(mode); }

// The message's tones for the mode: NULL, or why not
static const char *encode_tones(int mode, const char *msg, uint8_t *tones) {
    ftx_message_t m;
    if (ftx_message_encode(&m, &s_no_hash, msg) != FTX_MESSAGE_RC_OK)
        return "not a message this encoder knows (standard messages only)";
    if (mode == FT8_TX_FT4) ft4_encode(m.payload, tones);
    else ft8_encode(m.payload, tones);
    return NULL;
}

// The 3-symbol GFSK pulse per mode, made once (PSRAM): FT8 30 KB, FT4 9 KB.
static float *s_pulse[2];

static bool pulse_init(int mode) {
    if (s_pulse[mode]) return true;
    const float BT = MODES[mode].bt;
    const int nsps = mode_nsps(mode);
    float *pulse = heap_caps_malloc(3 * nsps * sizeof(float), MALLOC_CAP_SPIRAM);
    if (!pulse) return false;
    for (int i = 0; i < 3 * nsps; i++) {
        float t = i / (float)nsps - 1.5f;
        pulse[i] = (erff(GFSK_K * BT * (t + 0.5f)) - erff(GFSK_K * BT * (t - 0.5f))) / 2;
    }
    s_pulse[mode] = pulse;
    return true;
}

// Samples k0..k0+n-1 of the message (nn symbols of nsps samples), the phase carried in *phi
// (0 at k0 = 0): made as the slot plays, so a slot holds the tones and not 404 KB of samples.
static void synth_range(int mode, const uint8_t *tones, float f0, int k0, int n, int16_t *out, float *phi_io) {
    const int NN = MODES[mode].nn;
    const int nsps = mode_nsps(mode);
    const int nwave = NN * nsps;
    const float *pulse = s_pulse[mode];
    const float dphi_peak = 2 * (float)M_PI / nsps;  // modulation index 1
    const float dphi_f0 = 2 * (float)M_PI * f0 / RATE_HZ;
    const int nramp = nsps / 8;
    float phi = *phi_io;
    for (int j = 0; j < n; j++) {
        const int k = k0 + j;
        if (k >= nwave) { out[j] = 0; continue; }
        float env = k < nramp ? (1 - cosf((float)M_PI * k / nramp)) / 2
                  : k >= nwave - nramp ? (1 - cosf((float)M_PI * (nwave - 1 - k) / nramp)) / 2 : 1;
        out[j] = (int16_t)lroundf(AMPLITUDE * env * sinf(phi));
        // gen_ft8's dphi[i], i = k + nsps: symbol s adds pulse[i - s * nsps] while 0 <= i - s * nsps < 3 * nsps
        const int i = k + nsps;
        float d = dphi_f0;
        int s_lo = i >= 3 * nsps ? (i - 3 * nsps) / nsps + 1 : 0;
        int s_hi = i / nsps < NN - 1 ? i / nsps : NN - 1;
        for (int s = s_lo; s <= s_hi; s++) d += dphi_peak * tones[s] * pulse[i - s * nsps];
        if (i < 2 * nsps) d += dphi_peak * pulse[i + nsps] * tones[0];
        if (i >= NN * nsps) d += dphi_peak * pulse[i - NN * nsps] * tones[NN - 1];
        phi = fmodf(phi + d, 2 * (float)M_PI);
    }
    *phi_io = phi;
}

// ── The TX slots ───────────────────────────────────────────────────────────
// The bridge's messages go out of the four TX audio slots (GET /tx-status, the bridge page), held
// encoded: the tones and the audio Hz, the samples made as the slot plays, so all four fit in
// PSRAM. A message gets a slot as soon as it is known (ft8_tx_prepare: the answer queue's replies),
// and its transmission plays it from there. A new message takes, in turn: an empty slot, then the
// one sent longest ago, then (a transmission, or over a staged one 5 minutes old) a staged one;
// never the one playing or the next one (the scheduled transmission's). The same message at another
// Hz or on another track is re-encoded where it is.
#define POOL_STALE_MS (5 * 60 * 1000)
#define TONES_MAX (FT4_NN > FT8_NN ? FT4_NN : FT8_NN)
typedef struct {
    int mode;
    int hz;
    char msg[40];
    uint8_t tones[TONES_MAX];
    int64_t used_ms;     // filled, or last played
} enc_t;
EXT_RAM_BSS_ATTR static enc_t s_enc[TX_SLOT_COUNT];
EXT_RAM_BSS_ATTR static track_t s_pool_tracks[TRACKS_MAX];
static SemaphoreHandle_t s_pool_mu;
static float s_gen_phi;  // the playing slot's phase: one slot plays at a time
static int s_slot = -1;  // the scheduled transmission's slot (s_lock)

static void gen(int slot, size_t pos, int16_t *out, size_t n) {
    const enc_t *e = &s_enc[slot];
    if (pos == 0) s_gen_phi = 0;
    synth_range(e->mode, e->tones, (float)e->hz, (int)pos, (int)n, out, &s_gen_phi);
}

static const char *mode_label(int mode) { return mode == FT8_TX_FT4 ? "BRIDGE FT4" : "BRIDGE FT8"; }

// The track a transmission of mode goes out on (s_pool_mu held): the chosen TX track, else the one
// on the FPGA channel whose dial it uses, else one of the mode whose dial it is; 0 for none.
static uint16_t tx_track_of(int mode) {
    uint16_t id = ft8_tx_track(mode);
    if (id) return id;
    uint32_t dial = ft8_tx_dial_for(mode);
    if (!dial) return 0;
    const bool ft4 = mode == FT8_TX_FT4;
    if (ft8_rx_source_fpga()) {
        uint16_t ch_trk[4] = { 0 };
        int nch = fpga_track_ft8_channels(ch_trk, 4);
        for (int ch = ft4 ? 1 : 0; ch < (ft4 ? nch : (nch > 0 ? 1 : 0)); ch++) {
            if (fpga_ft8_channel_out(ch) || fpga_ft8_channel_dial(ch) != dial) continue;
            uint16_t t = ft4 ? fpga_track_ft4_track(ch) : ch_trk[ch];
            if (t) return t;
        }
    }
    int n = tracks_copy(s_pool_tracks, TRACKS_MAX);
    for (int i = 0; i < n; i++)
        if (!strcmp(s_pool_tracks[i].type, ft4 ? "ft4" : "ft8") && s_pool_tracks[i].lo == dial) return s_pool_tracks[i].id;
    return 0;
}

// Fills slot with the message (s_pool_mu held, the slot not playing): false when it would not take it.
static bool pool_fill(int slot, int mode, const char *msg, int hz, const uint8_t *tones, uint16_t track) {
    enc_t *e = &s_enc[slot];
    e->mode = mode;
    e->hz = hz;
    strlcpy(e->msg, msg, sizeof(e->msg));
    memcpy(e->tones, tones, MODES[mode].nn);
    e->used_ms = utc_ms();
    uint32_t h = esp_rom_crc32_le((uint32_t)hz * 2 + (uint32_t)mode, tones, MODES[mode].nn);
    return audio_monitor_tx_slot_encoded(slot, (uint32_t)synth_samples_of(mode), h, gen, msg, mode_label(mode), (uint32_t)hz, track);
}

// The message in a slot: its slot, or -1 and why (NULL: no slot free for a message staged ahead,
// it is encoded when it goes). send: for a transmission now, made the next slot.
static int pool_put(int mode, const char *msg, int hz, bool send, const char **why) {
    uint8_t tones[TONES_MAX];
    *why = encode_tones(mode, msg, tones);
    if (*why) return -1;
    xSemaphoreTake(s_pool_mu, portMAX_DELAY);
    if (!pulse_init(mode)) { xSemaphoreGive(s_pool_mu); *why = "out of PSRAM"; return -1; }
    uint16_t track = tx_track_of(mode);
    audio_monitor_tx_status_t st;
    audio_monitor_tx_get_status(&st);
    const int64_t now = utc_ms();
    int pick = -1, rank = 9;
    int64_t oldest = 0;
    bool same = false;
    for (int i = 0; i < TX_SLOT_COUNT; i++) {
        const audio_monitor_tx_slot_status_t *ss = &st.slots[i];
        const enc_t *e = &s_enc[i];
        const bool busy = (st.playing && i == st.playing_slot) || i == st.next_slot;
        if (ss->encoded && e->mode == mode && !strcmp(e->msg, msg)) {
            if (e->hz == hz && ss->track == track) { pick = i; same = true; break; }   // there as it is
            if (!busy) { pick = i; rank = -1; break; }                                  // re-encoded where it is
        }
        if (busy) continue;
        int r = !ss->ready ? 0 : ss->plays ? 1 : ss->encoded && (send || now - e->used_ms > POOL_STALE_MS) ? 2 : send && !ss->encoded ? 3 : 9;
        int64_t t = ss->encoded ? e->used_ms : 0;
        if (r < rank || (r == rank && r < 9 && t < oldest)) { pick = i; rank = r; oldest = t; }
    }
    if (pick >= 0 && rank == 9 && !same) pick = -1;
    bool ok = pick >= 0;
    if (ok && same) s_enc[pick].used_ms = now;
    else if (ok) ok = pool_fill(pick, mode, msg, hz, tones, track);
    if (ok && send) audio_monitor_tx_set_next(pick);
    xSemaphoreGive(s_pool_mu);
    if (!ok) {
        *why = send ? "no TX slot free (one plays, one waits)" : NULL;
        return -1;
    }
    if (!same) ESP_LOGI(TAG, "slot %d: %s \"%s\" at %d Hz, track %u%s", pick, MODES[mode].name, msg, hz, track, send ? " (next)" : "");
    return pick;
}

int ft8_tx_prepare(int mode, const char *msg, int hz) {
    if (mode != FT8_TX_FT4) mode = FT8_TX_FT8;
    if (!s_pool_mu || hz < 200 || hz > 2900) return -1;
    const char *why;
    return pool_put(mode, msg, hz, false, &why);
}

// ── The transmission ───────────────────────────────────────────────────────

// Refusals that are a passing condition, not a fault: automation skips that
// transmission and carries on (ft8_tx_refusal_passing).
static const char R_DT[] = "the band's median DT is beyond 0.5 s: check the clock";
static const char R_OTHER[] = "something else is transmitting";
static const char R_BUSY[] = "a transmission is in progress";
static const char R_LATE[] = "too late for that window";
#define DT_MIN_MESSAGES 10  // the DT check needs this many messages to mean anything

// The operator's rule: never RF in two consecutive slots, so a key-down at least
// FT8_TX_RF_QUIET_MS after the last RF key-up. FT8 after FT8: the next window
// is refused (1.7 s after a 13.3 s key-up), the one after allowed (16.7 s), as
// the 20 s between key-downs before FT4; FT4 after FT4: every other 7.5 s slot;
// FT4 after FT8: not in the next window's first slot. FT8 and FT4 messages,
// manual sends, voice and the TUNE carrier all count; dry runs (diagnostic
// mode, no RF) do not.
static const char R_RATE[] = "never in consecutive slots: 7 s of quiet after a transmission";
static volatile int64_t s_last_rf_ms;  // UTC ms the last RF transmission keyed (the log line)
static volatile int64_t s_rf_end_ms;   // and un-keyed (while keyed: when it will be at the latest)
static volatile bool s_rf_keyed;       // an RF key-down not un-keyed yet

static void rf_keydown(int64_t end_by_ms) {
    s_last_rf_ms = utc_ms();
    s_rf_end_ms = end_by_ms;
    s_rf_keyed = true;
}
static bool rf_ok_at(int64_t keydown_ms) { return keydown_ms - s_rf_end_ms >= FT8_TX_RF_QUIET_MS; }
bool ft8_tx_rf_ok_at(int64_t keydown_ms) { return rf_ok_at(keydown_ms); }

static const char R_OWNER[] = "TX control is with the web app (POST /tx-control)";

bool ft8_tx_refusal_passing(const char *why) {
    return why == R_DT || why == R_OTHER || why == R_BUSY || why == R_LATE || why == R_RATE;
}

static esp_timer_handle_t s_hard_stop;
// No timer asks the radio anything: it reports its dial by itself, and the
// mode and diagnostic mode are asked when a transmission or QSO starts.

// Un-keys regardless of the task: the 13.3 s backstop.
static void hard_stop(void *arg) {
    audio_monitor_tx_stop(NULL);
    cat("RX;");
}

static bool wait_for(atomic_bool *flag, bool want, int timeout_ms, const char *resend) {
    int64_t end = esp_timer_get_time() + timeout_ms * 1000LL;
    int64_t next = esp_timer_get_time() + 150000;
    while (esp_timer_get_time() < end) {
        if (atomic_load(flag) == want) return true;
        if (resend && esp_timer_get_time() >= next) { cat(resend); next += 150000; }
        vTaskDelay(pdMS_TO_TICKS(10));
    }
    return atomic_load(flag) == want;
}

static bool wait_diag(int want, int timeout_ms) {
    for (int t = 0; t < timeout_ms; t += 20) {
        if (atomic_load(&s_radio_diag) == want) return true;
        vTaskDelay(pdMS_TO_TICKS(20));
    }
    return false;
}

static void unkey(void) {
    cat("RX;");
    for (int i = 0; i < 15 && !wait_for(&s_radio_tx, false, 200, NULL); i++) cat("RX;");
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_rx_confirmed = !atomic_load(&s_radio_tx);
    xSemaphoreGive(s_lock);
    if (s_rf_keyed && !atomic_load(&s_radio_tx)) { s_rf_end_ms = utc_ms(); s_rf_keyed = false; }
    if (atomic_load(&s_radio_tx)) ESP_LOGE(TAG, "the radio did not confirm RX0 after 3 s");
}

// ── Split: receive off the FT8 dial, transmit on it ────────────────────────
// The FPGA receiver wants the radio's dial away from the FT8 sub-band (the
// zero-IF noise near the dial), the transmitter wants it on the FT8 dial (TX =
// dial + audio). A split transmission moves the dial to
// the FT8 channel's dial before keying and back after key-up, each move read
// back from the radio (the web app's Fake Split, on the bridge). The receive
// side keeps the receive dial meanwhile (fpga_link_vfo_hold), and the receive
// dial is saved first: a reboot mid-transmission puts it back (tx_task).
static volatile uint32_t s_split_rx;  // the receive dial while the dial is hopped, else 0

static bool near(uint32_t f, uint32_t at) { return f >= at - 10 && f <= at + 10; }
static bool is_ft8_dial(uint32_t f) { return near(f, 7074000) || near(f, 21074000); }
static bool is_ft4_dial(uint32_t f) { return near(f, 7047500) || near(f, 21140000); }
static bool is_mode_dial(int mode, uint32_t f) { return mode == FT8_TX_FT4 ? is_ft4_dial(f) : is_ft8_dial(f); }

uint32_t ft8_tx_rx_dial(void) {
    uint32_t rx = s_split_rx;
    if (rx) return rx;
    bridge_state_t bs;
    bridge_state_get(&bs);
    return bs.last_vfo_hz;
}

// Any frequency. A chosen TX track (ft8_tx_set_track): its FT8 channel's dial, nothing else. Else
// the receive dial (the radio's), or with the FPGA as the receiver the channel the
// mode decodes on, its dial within 48 kHz of the receive dial (split): FT8 channel 1, FT4 an FT4
// track's channel (2 or 3). A channel on a usual dial (7.074, 21.074; FT4 7.0475, 21.140) first.
// The decodes' audio Hz count from that dial, so an answer goes out where its call was heard.
static volatile uint16_t s_tx_trk[2];   // the TX track per mode, 0: none chosen
static volatile uint16_t s_qso_trk[2];  // a QSO's own track (its CQ heard there), before the TX track

static uint16_t saved_track(int mode) {
    uint16_t id = s_tx_trk[mode == FT8_TX_FT4];
    track_t t;
    return id && tracks_find(id, &t) ? id : 0;   // a deleted track: none
}

uint16_t ft8_tx_track(int mode) {
    uint16_t q = s_qso_trk[mode == FT8_TX_FT4];
    track_t t;
    if (q && tracks_find(q, &t) && !strcmp(t.type, mode == FT8_TX_FT4 ? "ft4" : "ft8")) return q;
    return saved_track(mode);
}

void ft8_tx_set_qso_track(int mode, uint16_t id) {
    if (s_qso_trk[mode == FT8_TX_FT4] == id) return;
    s_qso_trk[mode == FT8_TX_FT4] = id;
    ESP_LOGI(TAG, "%s QSO track: %u", MODES[mode == FT8_TX_FT4].name, id);
}
uint16_t ft8_tx_qso_track(int mode) { return s_qso_trk[mode == FT8_TX_FT4]; }

const char *ft8_tx_set_track(int mode, uint16_t id) {
    track_t t;
    if (id && !tracks_find(id, &t)) return "no such track";
    if (id && strcmp(t.type, mode == FT8_TX_FT4 ? "ft4" : "ft8")) return mode == FT8_TX_FT4 ? "not an FT4 track" : "not an FT8 track";
    s_tx_trk[mode == FT8_TX_FT4] = id;
    char v[8];
    snprintf(v, sizeof v, "%u", id);
    bridge_settings_set_str(mode == FT8_TX_FT4 ? NVS_TRK4 : NVS_TRK8, v);
    return NULL;
}

// The chosen track's dial: its FT8 channel's, within the split's reach; 0 and why not
static uint32_t track_dial(int mode, uint16_t id, uint32_t rx, const char **why) {
    *why = NULL;
    int ch = fpga_track_channel_of(id);
    if (!ft8_rx_source_fpga()) { *why = "the TX track needs the FPGA receiver (FT8 source fpga)"; return 0; }
    if (ch < 0 || (mode == FT8_TX_FT4 && fpga_track_ft4_track(ch) != id)) {
        *why = mode == FT8_TX_FT4 ? "the TX track has no FT8 channel: decode it on the S3 (channels 2 and 3)"
                                  : "the TX track has no FT8 channel: decode it on the S3 or the FPGA";
        return 0;
    }
    uint32_t dial = fpga_ft8_channel_dial(ch);
    int64_t d = (int64_t)dial - rx;
    if (!dial || fpga_ft8_channel_out(ch) || d < -SPLIT_REACH_HZ || d > SPLIT_REACH_HZ) {
        *why = "the TX track is out of reach (more than 48 kHz from the receive dial)";
        return 0;
    }
    return dial;
}

const char *ft8_tx_dial_err(int mode) {
    uint32_t rx = ft8_tx_rx_dial();
    if (!rx) return "no receive dial known yet (the radio reports its VFO)";
    uint16_t id = ft8_tx_track(mode);
    const char *why = NULL;
    if (id) track_dial(mode, id, rx, &why);
    return why;
}

uint32_t ft8_tx_dial_for(int mode) {
    uint32_t rx = ft8_tx_rx_dial();
    if (!rx) return 0;
    uint16_t id = ft8_tx_track(mode);
    if (id) { const char *why; return track_dial(mode, id, rx, &why); }
    if (is_mode_dial(mode, rx) || !ft8_rx_source_fpga()) return rx;
    const bool ft4 = mode == FT8_TX_FT4;
    uint32_t any = 0;
    for (int ch = ft4 ? 1 : 0; ch <= (ft4 ? 2 : 0); ch++) {
        if (fpga_ft8_channel_out(ch)) continue;
        uint32_t dial = fpga_ft8_channel_dial(ch);
        int64_t d = (int64_t)dial - rx;
        if (!dial || d < -SPLIT_REACH_HZ || d > SPLIT_REACH_HZ) continue;
        if (is_mode_dial(mode, dial)) return dial;
        if (!any && (!ft4 || fpga_track_ft4_track(ch))) any = dial;
    }
    return any ? any : rx;
}
uint32_t ft8_tx_dial_for_tx(void) { return ft8_tx_dial_for(FT8_TX_FT8); }

// The dial to hz, read back from the radio.
static bool hop_to(uint32_t hz) {
    char cmd[24];
    snprintf(cmd, sizeof(cmd), "FA%011lu;FA;", (unsigned long)hz);
    cat(cmd);
    for (int t = 0; t < HOP_READBACK_MS; t += 20) {
        vTaskDelay(pdMS_TO_TICKS(20));
        bridge_state_t bs;
        bridge_state_get(&bs);
        if (bs.last_vfo_hz == hz) return true;
        if (t == 400) cat("FA;");
    }
    return false;
}

// Back to the receive dial; the receive side follows CAT again either way.
static void split_end(void) {
    uint32_t rx = s_split_rx;
    if (!rx) return;
    bool back = false;
    for (int i = 0; i < 3 && !back; i++) back = hop_to(rx);
    s_split_rx = 0;
    fpga_link_vfo_hold(0);
    if (back) {
        bridge_settings_set_str(NVS_SPLIT_RX, "0");
        ESP_LOGI(TAG, "split: dial back on %lu Hz", (unsigned long)rx);
    } else ESP_LOGE(TAG, "split: the radio did not read back the receive dial %lu Hz", (unsigned long)rx);
}

// The dial to tx for a transmission (nothing when it is there): NULL, or why not (the dial back where it was).
static const char *split_begin(uint32_t tx) {
    bridge_state_t bs;
    bridge_state_get(&bs);
    uint32_t rx = bs.last_vfo_hz;
    if (!tx || rx == tx) return NULL;
    char v[12];
    snprintf(v, sizeof(v), "%lu", (unsigned long)rx);
    bridge_settings_set_str(NVS_SPLIT_RX, v);
    fpga_link_vfo_hold(rx);
    s_split_rx = rx;
    if (hop_to(tx)) {
        ESP_LOGI(TAG, "split: dial %lu -> %lu Hz for the transmission", (unsigned long)rx, (unsigned long)tx);
        return NULL;
    }
    split_end();
    return "split: the radio did not read back the TX dial: nothing keyed";
}

static void transmit(void) {
    const int64_t T = s_window_ms;
    const mode_par_t *mp = &MODES[s_mode];
    const bool ft8 = s_mode == FT8_TX_FT8;   // the receiver decodes the TX loop: FT8 only
    uint32_t tx_dial = ft8_tx_dial_for(s_mode);
    bool split = tx_dial && tx_dial != ft8_tx_rx_dial();
    sleep_until_utc(T - (split ? 1500 : 800));
    if (atomic_load(&s_stop)) { fail("stopped before keying"); return; }
    audio_monitor_tx_status_t st;
    audio_monitor_tx_get_status(&st);
    if (st.playing || atomic_load(&s_radio_tx)) { fail("something else is transmitting"); return; }
    if (s_dry && s_manage_diag) {
        cat("DG1;");
        if (!wait_diag(1, 600)) { fail("the radio did not confirm diagnostic mode (DG1): nothing keyed"); return; }
    }
    if (s_dry && atomic_load(&s_radio_diag) != 1) { fail("not in diagnostic mode: a dry run keys nothing"); return; }
    if (!s_dry && !rf_ok_at(T)) { fail(R_RATE); return; }
    if (!tx_dial) { const char *e = ft8_tx_dial_err(s_mode); fail(e ? e : "no dial to transmit on"); goto undiag; }
    const char *hop = split_begin(tx_dial);
    if (hop) { fail(hop); goto undiag; }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_tx_dial = tx_dial;
    s_split = split;
    xSemaphoreGive(s_lock);
    set_state(TX_KEYING);
    sleep_until_utc(T - 30);
    if (ft8) { ft8_rx_loop_window(T / 1000); ft8_rx_listen_loop(true); }
    sleep_until_utc(T);
    if (atomic_load(&s_stop)) {
        if (ft8) { ft8_rx_listen_loop(false); ft8_rx_loop_window(-1); }
        fail("stopped before keying");
        goto undiag;
    }

    // A late start (an answer to an early decode) keys now; its audio, and so
    // its hard stop, move with it, but it is always off by WINDOW_END_MS.
    int64_t late = utc_ms() - T;
    late = late > 0 ? late : 0;
    int64_t stop_at = T + mp->hard_stop_ms + late;
    if (stop_at > T + mp->slot_end_ms) stop_at = T + mp->slot_end_ms;
    cat("TX;");
    esp_timer_start_once(s_hard_stop, (stop_at - utc_ms()) * 1000LL);
    if (!s_dry) rf_keydown(stop_at + 500);  // counted from the key-down, confirmed or not
    bool keyed = wait_for(&s_radio_tx, true, 400, "TX;");
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_ptt_confirmed = keyed;
    xSemaphoreGive(s_lock);
    if (!keyed) {
        esp_timer_stop(s_hard_stop);
        unkey();
        if (ft8) { ft8_rx_listen_loop(false); ft8_rx_loop_window(-1); }
        fail("the radio did not confirm TX (TX0): dropped");
        goto undiag;
    }
    set_state(TX_SENDING);
    unsigned ta0 = atomic_load(&s_ta_seq);
    sleep_until_utc(T + AUDIO_AT_MS - AUDIO_LEAD_MS);
    int64_t audio_at = utc_ms();
    xSemaphoreTake(s_lock, portMAX_DELAY);
    const int slot = s_slot;
    xSemaphoreGive(s_lock);
    bool playing = !atomic_load(&s_stop) && audio_monitor_tx_play(slot);
    if (playing) s_enc[slot].used_ms = utc_ms();
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_audio_late_ms = audio_at - (T + AUDIO_AT_MS - AUDIO_LEAD_MS);
    xSemaphoreGive(s_lock);
    if (playing) {
        vTaskDelay(pdMS_TO_TICKS(300));  // playback starts in its own task
        for (;;) {
            audio_monitor_tx_get_status(&st);
            if (!st.playing || atomic_load(&s_stop) || utc_ms() >= stop_at - 100) break;
            vTaskDelay(pdMS_TO_TICKS(50));
        }
        if (st.playing) audio_monitor_tx_stop(NULL);
    }
    esp_timer_stop(s_hard_stop);
    set_state(TX_FINISHING);
    unkey();
    if (!atomic_load(&s_radio_tx)) split_end();  // the dial back before the next window (never while keyed)

    // The radio's TX audio report, pushed after key-up.
    for (int t = 0; t < 1500 && atomic_load(&s_ta_seq) == ta0; t += 50) vTaskDelay(pdMS_TO_TICKS(50));
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (atomic_load(&s_ta_seq) != ta0) {
        s_ta_seen = true;
        memcpy(s_ta, s_ta_last, sizeof(s_ta));
        s_no_audio_block = !strcmp(ta_verdict(s_ta), "no_audio");
    }
    xSemaphoreGive(s_lock);

    // The receiver's decode of the loop, when its window is done.
    // Back to the radio a little early: the audio is off by 13.3 s, and samples
    // reach the receiver late, so the next window gets none of the loop.
    float dt = 0, hz = 0;
    bool loop = false, found = false;
    if (ft8) {
        sleep_until_utc(T + 14500);
        ft8_rx_listen_loop(false);
        sleep_until_utc(T + 15000);
        for (int t = 0; t < 4000 && !found; t += 200) {
            vTaskDelay(pdMS_TO_TICKS(200));
            found = ft8_rx_find(T / 1000, s_msg, &dt, &hz, &loop);
        }
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_own_found = found && loop;
    s_own_dt = dt;
    s_own_hz = hz;
    if (!playing) { s_state = TX_FAILED; strlcpy(s_error, "the audio did not start", sizeof(s_error)); }
    else if (atomic_load(&s_stop)) { s_state = TX_FAILED; strlcpy(s_error, "stopped", sizeof(s_error)); }
    else s_state = TX_DONE;
    xSemaphoreGive(s_lock);
    ESP_LOGI(TAG, "sent %s \"%s\" at %d Hz%s: own decode %s (DT %+.2f)", mp->name, s_msg, s_hz, s_dry ? " (dry)" : "",
             s_own_found ? "yes" : "no", (double)dt);
undiag:
    if (!atomic_load(&s_radio_tx)) split_end();
    if (s_dry && s_manage_diag) {
        cat("DG0;");
        wait_diag(0, 600);
    }
}

static void tune_job(void);
static void voice_end_job(void);

static void tx_task(void *arg) {
    // A reboot during a split transmission: the dial back to the receive dial.
    char v[12];
    unsigned long rx = bridge_settings_get_str(NVS_SPLIT_RX, v, sizeof(v)) ? strtoul(v, NULL, 10) : 0;
    if (rx) {
        vTaskDelay(pdMS_TO_TICKS(5000));  // the CAT link up
        bool back = false;
        for (int i = 0; i < 5 && !back; i++) back = hop_to((uint32_t)rx);
        if (back) bridge_settings_set_str(NVS_SPLIT_RX, "0");
        ESP_LOGW(TAG, "split: a transmission's dial was left hopped; back to %lu Hz: %s", rx, back ? "done" : "the radio did not read it back");
    }
    for (;;) {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        int job = atomic_exchange(&s_job, JOB_FT8);
        if (job == JOB_TUNE) tune_job();
        else if (job == JOB_VOICE_END) voice_end_job();
        else {
            transmit();
            audio_monitor_tx_set_next(-1);   // its slot may be reused (sent, or not)
        }
    }
}

// ── Checks ─────────────────────────────────────────────────────────────────

// Why this cannot go out now, or NULL.
static const char *refuse(int mode, const char *msg, int hz, bool dry) {
    if (!s_call[0]) return "set the station call first (POST /ft8/station)";
    if (!sender_is(msg, s_call)) return "the message must be from the station call";
    if (hz < 200 || hz > 2900) return "audio frequency must be 200-2900 Hz";
    if (!time_sync_ok()) return "the clock is not synced (NTP)";
    int dt_n;
    float dt = ft8_rx_median_dt(&dt_n);
    if (dt_n >= DT_MIN_MESSAGES && fabsf(dt) > 0.5f) return R_DT;
    if (!ft8_tx_dial_for(mode)) return ft8_tx_dial_err(mode);
    if (atomic_load(&s_radio_mode) != 2) return "the radio must be in USB";
    if (!dry && s_no_audio_block)
        return "the last TX audio report: no audio at the radio (loop mode?). Route the TX audio to the radio, then a dry run";
    audio_monitor_tx_status_t st;
    audio_monitor_tx_get_status(&st);
    if (st.playing || atomic_load(&s_radio_tx)) return R_OTHER;
    return NULL;
}

// ── HTTP ───────────────────────────────────────────────────────────────────

static esp_err_t send_json(httpd_req_t *req, const char *status, const char *body, size_t len) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    httpd_resp_set_type(req, "application/json");
    if (status) httpd_resp_set_status(req, status);
    return httpd_resp_send(req, body, len);
}

static esp_err_t send_error(httpd_req_t *req, const char *status, const char *why) {
    char b[160];
    int n = snprintf(b, sizeof(b), "{\"error\":\"%s\"}", why);
    return send_json(req, status, b, n);
}

// A JSON string field, upper-cased, into out; false when absent.
static bool json_str(const char *body, const char *key, char *out, size_t cap) {
    char k[24];
    snprintf(k, sizeof(k), "\"%s\"", key);
    const char *v = strstr(body, k);
    if (!v || !(v = strchr(v + strlen(k), ':')) || !(v = strchr(v, '"'))) return false;
    size_t n = 0;
    for (v++; *v && *v != '"' && n + 1 < cap; v++) out[n++] = (*v >= 'a' && *v <= 'z') ? *v - 32 : *v;
    out[n] = '\0';
    return true;
}

static esp_err_t tx_get(httpd_req_t *req) {
    char b[1100];
    bridge_state_t bs;
    bridge_state_get(&bs);
    uint16_t trk[2], qtrk[2]; uint32_t tdial[2]; const char *terr[2];   // the TX tracks (outside s_lock: other modules' locks)
    for (int m = 0; m < 2; m++) {
        trk[m] = saved_track(m);
        qtrk[m] = ft8_tx_track(m) != trk[m] ? ft8_tx_track(m) : 0;
        tdial[m] = ft8_tx_dial_for(m);
        terr[m] = ft8_tx_dial_err(m);
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    int n = snprintf(b, sizeof(b),
        "{\"state\":\"%s\",\"error\":\"%s\",\"call\":\"%s\",\"grid\":\"%s\",\"msg\":\"%s\",\"hz\":%d,\"dry\":%s,\"by\":\"%s\",\"mode\":\"%s\","
        "\"window_utc\":%.1f,\"ptt_confirmed\":%s,\"rx_confirmed\":%s,\"audio_late_ms\":%lld,",
        TX_STATE_NAMES[s_state], s_error, s_call, s_grid, s_msg, s_hz, s_dry ? "true" : "false", s_manage_diag ? "hand" : "auto", MODES[s_mode].name,
        s_window_ms / 1000.0, s_ptt_confirmed ? "true" : "false", s_rx_confirmed ? "true" : "false",
        (long long)s_audio_late_ms);
    if (s_ta_seen)
        n += snprintf(b + n, sizeof(b) - n, "\"ta\":{\"mic_peak\":%d,\"env_peak\":%d,\"clip_pct\":%d,\"env_avg\":%d,\"gated_pct\":%d,\"verdict\":\"%s\"},",
                      s_ta[0], s_ta[1], s_ta[2], s_ta[3], s_ta[4], ta_verdict(s_ta));
    else n += snprintf(b + n, sizeof(b) - n, "\"ta\":null,");
    if (s_own_found) n += snprintf(b + n, sizeof(b) - n, "\"own_decode\":{\"dt\":%.2f,\"hz\":%.0f},", s_own_dt, s_own_hz);
    else n += snprintf(b + n, sizeof(b) - n, "\"own_decode\":null,");
    n += snprintf(b + n, sizeof(b) - n, "\"on_air_blocked\":%s,\"tx_dial_hz\":%lu,\"split\":%s,", s_no_audio_block ? "true" : "false",
                  (unsigned long)s_tx_dial, s_split ? "true" : "false");
    for (int m = 0; m < 2; m++)
        n += snprintf(b + n, sizeof(b) - n, "\"%s\":{\"track\":%u,\"qso_track\":%u,\"dial_hz\":%lu,\"error\":\"%s\"},",
                      m ? "tx_ft4" : "tx_ft8", trk[m], qtrk[m], (unsigned long)tdial[m], terr[m] ? terr[m] : "");
    n += snprintf(b + n, sizeof(b) - n, "\"radio\":{\"vfo_hz\":%lu,\"mode\":%d,\"keyed\":%s,\"diag\":%d}}",
                  (unsigned long)bs.last_vfo_hz, atomic_load(&s_radio_mode), atomic_load(&s_radio_tx) ? "true" : "false",
                  atomic_load(&s_radio_diag));
    xSemaphoreGive(s_lock);
    return send_json(req, NULL, b, n);
}

bool ft8_tx_busy(void) {
    xSemaphoreTake(s_lock, portMAX_DELAY);
    bool busy = s_state == TX_SCHEDULED || s_state == TX_KEYING || s_state == TX_SENDING || s_state == TX_FINISHING;
    xSemaphoreGive(s_lock);
    return busy || atomic_load(&s_service);
}

// ── TUNE and the TX level, for band changes (ft8_auto.c) ───────────────────

static bool wait_int(atomic_int *v, int want, int timeout_ms, const char *ask) {
    for (int t = 0; t < timeout_ms; t += 50) {
        if (atomic_load(v) == want) return true;
        if (ask && t % 250 == 0) cat(ask);
        vTaskDelay(pdMS_TO_TICKS(50));
    }
    return atomic_load(v) == want;
}

// Back to USB, tune flag off, un-keyed: whatever state a failure left.
static void service_cleanup(void) {
    esp_timer_stop(s_hard_stop);
    audio_monitor_tone_stop();
    if (atomic_load(&s_radio_tx)) unkey();
    if (atomic_load(&s_radio_tune) != 0) { cat("TU0;"); wait_int(&s_radio_tune, 0, 800, NULL); }
    if (atomic_load(&s_radio_mode) != 2) { cat("MD2;"); wait_int(&s_radio_mode, 2, 800, "MD;"); }
}

// A carrier frequency for TUNE or voice: any frequency within the I/Q span of the receive dial (the
// split hop's reach: the signal on the waterfall). NULL, or why not.
static const char *in_reach(uint32_t rf) {
    int64_t d = (int64_t)rf - ft8_tx_rx_dial();
    if (!ft8_tx_rx_dial() || d < -SPLIT_REACH_HZ || d > SPLIT_REACH_HZ) return "more than 48 kHz from the receive dial";
    return NULL;
}

// TUNE on rf (0: the FT8 dial, the transmissions' own): a split hop there from the receive dial,
// so the tuner matches where the station transmits.
static const char *tune_at(uint32_t rf, int ms) {
    if (tx_control_owner() != TX_OWNER_BRIDGE) return R_OWNER;
    if (ft8_tx_busy() || atomic_load(&s_radio_tx)) return "the radio is transmitting";
    if (!rf_ok_at(utc_ms())) return R_RATE;
    if (rf && in_reach(rf)) return in_reach(rf);
    atomic_store(&s_service, true);
    const char *err = NULL;
    if ((err = split_begin(rf ? rf : ft8_tx_dial_for_tx()))) goto out;
    // As the web app's TUNE: CW, the tune flag (an unmodulated carrier), key, wait, un-key, back.
    cat("MD3;");
    if (!wait_int(&s_radio_mode, 3, 1000, "MD;")) { err = "TUNE: the radio did not go to CW"; goto out; }
    cat("TU1;");
    if (!wait_int(&s_radio_tune, 1, 1000, NULL)) { err = "TUNE: the radio did not accept TU1"; goto out; }
    rf_keydown(utc_ms() + ms + 1500);
    cat("TX;");
    esp_timer_start_once(s_hard_stop, (ms + 1000) * 1000LL);
    if (!wait_for(&s_radio_tx, true, 400, "TX;")) { err = "TUNE: the radio did not key (TX0)"; goto out; }
    ESP_LOGI(TAG, "TUNE: carrier for %d ms", ms);
    vTaskDelay(pdMS_TO_TICKS(ms));
    esp_timer_stop(s_hard_stop);
    unkey();
    if (atomic_load(&s_radio_tx)) err = "TUNE: the radio did not confirm RX0";
out:
    service_cleanup();
    if (!atomic_load(&s_radio_tx)) split_end();
    if (!err && atomic_load(&s_radio_mode) != 2) err = "TUNE: the radio did not return to USB";
    atomic_store(&s_service, false);
    if (err) ESP_LOGW(TAG, "%s", err);
    return err;
}

const char *ft8_tx_tune(int ms) { return tune_at(0, ms); }

// ── TUNE by hand (GET/POST /tune) ──────────────────────────────────────────
// {"rf_hz":N} optional (default the FT8 dial), {"ms":N} 2-10 s (default 5):
// run by tx_task, so the HTTP server is not held for the carrier; GET says
// how it went. The same rules as automation's TUNE (the RF gap, the owner).
#define TUNE_HAND_MS 5000
static atomic_bool s_tune_req;
static uint32_t s_tune_rf;
static int s_tune_ms;
static char s_tune_result[96];
static int64_t s_tune_done_s;

static void tune_job(void) {
    const char *e = tune_at(s_tune_rf, s_tune_ms);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    strlcpy(s_tune_result, e ? e : "ok", sizeof(s_tune_result));
    s_tune_done_s = utc_ms() / 1000;
    xSemaphoreGive(s_lock);
    atomic_store(&s_tune_req, false);
}

static esp_err_t tune_get(httpd_req_t *req);
static esp_err_t tune_post(httpd_req_t *req);

// The TX level calibration of src/lib/cat/txLevelAuto.ts, on the bridge.
#define CAL_ENV_MARGIN_DB 6
#define CAL_MIC_MAX       0.6f
#define CAL_MIC_RAIL      480
#define CAL_LEVEL_MIN     -40
#define CAL_LEVEL_MAX     -6
#define CAL_KEYED_MS      2200

// One dry keyed window with the test tone: the newest TA report it brought.
static bool cal_window(int hz, int ta[5]) {
    audio_monitor_tone_start((uint32_t)hz, 0.99f);
    vTaskDelay(pdMS_TO_TICKS(500));  // the tone, and a level just set, reach the DAC
    unsigned seq = atomic_load(&s_ta_seq);
    cat("TX;");
    esp_timer_start_once(s_hard_stop, (CAL_KEYED_MS + 1500) * 1000LL);
    bool keyed = wait_for(&s_radio_tx, true, 400, "TX;");
    if (keyed) vTaskDelay(pdMS_TO_TICKS(CAL_KEYED_MS));
    esp_timer_stop(s_hard_stop);
    unkey();
    audio_monitor_tone_stop();
    for (int t = 0; t < 800 && atomic_load(&s_ta_seq) == seq; t += 50) vTaskDelay(pdMS_TO_TICKS(50));
    if (!keyed || atomic_load(&s_ta_seq) == seq) return false;
    memcpy(ta, s_ta_last, sizeof(s_ta_last));
    return true;
}

const char *ft8_tx_calibrate(int hz, bool manage_diag, int *from_db, int *to_db) {
    if (tx_control_owner() != TX_OWNER_BRIDGE) return R_OWNER;
    if (ft8_tx_busy() || atomic_load(&s_radio_tx)) return "the radio is transmitting";
    atomic_store(&s_service, true);
    const char *err = NULL;
    *from_db = *to_db = audio_monitor_get_dac_level_db();
    cat("DR;");
    vTaskDelay(pdMS_TO_TICKS(200));
    int drive = atomic_load(&s_radio_drive);
    float full = (float)(255 >> (drive < 0 ? 2 : drive > 8 ? 8 : drive));
    float target = (full < 1 ? 1 : full) * powf(10, CAL_ENV_MARGIN_DB / 20.0f);
    if (manage_diag) {
        cat("DG1;");
        if (!wait_diag(1, 800)) { err = "TX level: the radio did not confirm diagnostic mode"; goto out; }
    }
    if (atomic_load(&s_radio_diag) != 1) { err = "TX level: not in diagnostic mode, nothing keyed"; goto out; }
    int ta[5];
    for (int pass = 0; pass < 3; pass++) {
        if (!cal_window(hz, ta)) { err = "TX level: no TX audio report (TA) while keyed"; goto out; }
        if (ta[0] < 8 || ta[1] < 1) { err = "TX level: no audio reached the radio"; goto out; }
        if (pass == 2) break;  // the check after two settings
        int cur = audio_monitor_get_dac_level_db();
        float for_env = cur + 20 * log10f(target / ta[1]);
        float for_mic = cur + 20 * log10f(CAL_MIC_MAX * CAL_MIC_RAIL / ta[0]);
        int level = (int)lroundf(for_env < for_mic ? for_env : for_mic);
        level = level < CAL_LEVEL_MIN ? CAL_LEVEL_MIN : level > CAL_LEVEL_MAX ? CAL_LEVEL_MAX : level;
        if (level == cur) break;
        audio_monitor_set_dac_level_db(level);
    }
    *to_db = audio_monitor_get_dac_level_db();
    ESP_LOGI(TAG, "TX level %d -> %d dB (envelope %d, target %.0f, mic %d%%)", *from_db, *to_db, ta[1], (double)target,
             ta[0] * 100 / CAL_MIC_RAIL);
out:
    service_cleanup();
    if (manage_diag) { cat("DG0;"); wait_diag(0, 800); }
    atomic_store(&s_service, false);
    if (err) ESP_LOGW(TAG, "%s", err);
    return err;
}

const char *ft8_tx_send(int mode, const char *msg, int hz, int64_t window_ms, bool dry, bool manage_diag) {
    if (mode != FT8_TX_FT4) mode = FT8_TX_FT8;
    const mode_par_t *mp = &MODES[mode];
    if (tx_control_owner() != TX_OWNER_BRIDGE) return R_OWNER;
    if (ft8_tx_busy()) return R_BUSY;
    if (window_ms && window_ms % mp->slot_ms) return "not the start of a slot of the mode";
    if (window_ms && utc_ms() > window_ms + mp->late_max_ms) return R_LATE;
    if (!window_ms) window_ms = (utc_ms() + PREP_MS) / mp->slot_ms * mp->slot_ms + mp->slot_ms;
    if (!dry && !rf_ok_at(window_ms)) return R_RATE;
    const char *why = refuse(mode, msg, hz, dry);
    if (why) return why;
    const int slot = pool_put(mode, msg, hz, true, &why);   // its slot, now the next one
    if (slot < 0) return why;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_slot = slot;
    s_mode = mode;
    strlcpy(s_msg, msg, sizeof(s_msg));
    s_hz = hz;
    s_dry = dry;
    s_manage_diag = manage_diag;
    s_window_ms = window_ms;
    s_error[0] = '\0';
    s_ptt_confirmed = s_rx_confirmed = s_ta_seen = s_own_found = false;
    s_audio_late_ms = 0;
    s_tx_dial = 0;
    s_split = false;
    s_state = TX_SCHEDULED;
    xSemaphoreGive(s_lock);
    atomic_store(&s_stop, false);
    xTaskNotifyGive(s_task);
    ESP_LOGI(TAG, "%s \"%s\" at %d Hz scheduled for %lld.%03d from slot %d%s", mp->name, msg, hz, (long long)(window_ms / 1000),
             (int)(window_ms % 1000), slot, dry ? " (dry)" : "");
    return NULL;
}

// A scheduled transmission at another audio Hz and/or dry (-1: as it is), re-synthesized in place;
// NULL, or why not. Up to UPDATE_BEFORE_MS before its window: transmit() starts 1.5 s before it.
#define UPDATE_BEFORE_MS 3000
const char *ft8_tx_update(int hz, int dry) {
    if (hz != -1 && (hz < 200 || hz > 2900)) return "audio frequency must be 200-2900 Hz";
    xSemaphoreTake(s_pool_mu, portMAX_DELAY);   // before s_lock, as pool_put
    xSemaphoreTake(s_lock, portMAX_DELAY);
    const char *why = NULL;
    if (s_state != TX_SCHEDULED) why = "no transmission waiting: the next one takes it";
    else if (utc_ms() > s_window_ms - UPDATE_BEFORE_MS) why = "too close to its window: the next one takes it";
    else if (dry == 0 && s_dry) {
        if (s_no_audio_block) why = "the last TX audio report: no audio at the radio (loop mode?). A dry run first";
        else if (!rf_ok_at(s_window_ms)) why = R_RATE;
    }
    if (!why && hz != -1 && hz != s_hz) {
        // its slot (the next one, not playing yet) re-encoded at the new Hz
        audio_monitor_tx_status_t st;
        audio_monitor_tx_get_status(&st);
        if (s_slot < 0 || !pool_fill(s_slot, s_mode, s_msg, hz, s_enc[s_slot].tones, st.slots[s_slot].track)) {
            why = "its TX slot would not take it";
            s_state = TX_FAILED;
            strlcpy(s_error, why, sizeof(s_error));
            atomic_store(&s_stop, true);
        } else s_hz = hz;
    }
    if (!why && dry != -1) s_dry = dry == 1;
    xSemaphoreGive(s_lock);
    xSemaphoreGive(s_pool_mu);
    if (!why) ESP_LOGI(TAG, "\"%s\" now at %d Hz%s", s_msg, s_hz, s_dry ? " (dry)" : "");
    return why;
}

bool ft8_tx_cancel_cq(void) {
    xSemaphoreTake(s_lock, portMAX_DELAY);
    // not keyed yet: transmit() checks the stop up to the window's start, then fails unkeyed (the dial back)
    bool cq = (s_state == TX_SCHEDULED || s_state == TX_KEYING) && !s_manage_diag && !strncmp(s_msg, "CQ ", 3) &&
              utc_ms() < s_window_ms - 100;
    if (cq) atomic_store(&s_stop, true);
    xSemaphoreGive(s_lock);
    if (!cq) return false;
    for (int t = 0; t < 800 && ft8_tx_busy(); t += 20) vTaskDelay(pdMS_TO_TICKS(20));
    if (ft8_tx_busy()) return false;
    ESP_LOGI(TAG, "the waiting CQ cancelled: an answer goes instead");
    return true;
}

void ft8_tx_stop(void) {
    atomic_store(&s_stop, true);
    if (atomic_load(&s_radio_tx)) { audio_monitor_tx_stop(NULL); cat("RX;"); }
}

bool ft8_tx_set_diag(bool on) {
    cat(on ? "DG1;" : "DG0;");
    return wait_diag(on ? 1 : 0, 800);
}

int ft8_tx_radio_mode(void) { return atomic_load(&s_radio_mode); }
bool ft8_tx_radio_keyed(void) { return atomic_load(&s_radio_tx); }

void ft8_tx_station(char *call, char *grid) {
    strlcpy(call, s_call, 12);
    strlcpy(grid, s_grid, 5);
}

void ft8_tx_locator(char *grid) { strlcpy(grid, s_grid, 7); }

static esp_err_t tx_post(httpd_req_t *req) {
    char body[256] = { 0 };
    httpd_req_recv(req, body, req->content_len < sizeof(body) - 1 ? req->content_len : sizeof(body) - 1);
    if (json_flag(body, "stop") == 1) {
        ft8_tx_stop();
        return tx_get(req);
    }
    char msg[40], parity[8] = "NEXT";
    const char *k8 = strstr(body, "\"track_ft8\""), *k4 = strstr(body, "\"track_ft4\"");
    if (!json_str(body, "msg", msg, sizeof(msg)) && (k8 || k4)) {   // the TX tracks (0: by the channels)
        const char *why = NULL;
        if (k8 && (k8 = strchr(k8, ':'))) why = ft8_tx_set_track(FT8_TX_FT8, (uint16_t)atoi(k8 + 1));
        if (!why && k4 && (k4 = strchr(k4, ':'))) why = ft8_tx_set_track(FT8_TX_FT4, (uint16_t)atoi(k4 + 1));
        if (why) return send_error(req, "400 Bad Request", why);
        return tx_get(req);
    }
    if (!json_str(body, "msg", msg, sizeof(msg)) && (strstr(body, "\"hz\"") || json_flag(body, "dry") != -1)) {
        int hz = -1;
        const char *hp = strstr(body, "\"hz\"");
        if (hp && (hp = strchr(hp, ':'))) hz = atoi(hp + 1);
        const char *why = ft8_tx_update(hz, json_flag(body, "dry"));
        if (why) return send_error(req, "409 Conflict", why);
        return tx_get(req);
    }
    if (ft8_tx_busy()) return send_error(req, "409 Conflict", "a transmission is in progress");

    if (!json_str(body, "msg", msg, sizeof(msg))) return send_error(req, "400 Bad Request", "send {\\\"msg\\\":...}");
    json_str(body, "parity", parity, sizeof(parity));
    const char *h = strstr(body, "\"hz\"");
    int hz = h && (h = strchr(h, ':')) ? atoi(h + 1) : 1500;
    bool dry = json_flag(body, "dry") != 0;  // dry unless asked otherwise

    // The radio's dial and mode, fresh.
    cat("FA;MD;");
    vTaskDelay(pdMS_TO_TICKS(300));

    // The mode, and its slot: the next one far enough ahead, of the parity asked for.
    char mode_s[8] = "FT8";
    json_str(body, "mode", mode_s, sizeof(mode_s));
    const int mode = !strcmp(mode_s, "FT4") ? FT8_TX_FT4 : FT8_TX_FT8;
    const int64_t slot = MODES[mode].slot_ms;
    int64_t w = (utc_ms() + PREP_MS) / slot * slot + slot;
    if (!strcmp(parity, "EVEN") || !strcmp(parity, "ODD")) {
        bool even = (w / slot) % 2 == 0;
        if (even != !strcmp(parity, "EVEN")) w += slot;
    }
    const char *why = ft8_tx_send(mode, msg, hz, w, dry, true);
    if (why) return send_error(req, "409 Conflict", why);
    return tx_get(req);
}

// ── The radio's dial (GET/POST /ft8/radio) ─────────────────────────────────

static esp_err_t radio_get(httpd_req_t *req) {
    bridge_state_t bs;
    bridge_state_get(&bs);
    char b[200];
    int n = snprintf(b, sizeof(b), "{\"vfo_hz\":%lu,\"mode\":%d,\"usb\":%s,\"keyed\":%s,\"diag\":%d,\"rx_dial_hz\":%lu,\"tx_dial_hz\":%lu}",
                     (unsigned long)bs.last_vfo_hz, atomic_load(&s_radio_mode), atomic_load(&s_radio_mode) == 2 ? "true" : "false",
                     atomic_load(&s_radio_tx) ? "true" : "false", atomic_load(&s_radio_diag), (unsigned long)ft8_tx_rx_dial(),
                     (unsigned long)ft8_tx_dial_for_tx());
    return send_json(req, NULL, b, n);
}

// POST /ft8/radio — {"hz":21074000} and/or {"mode":"USB"}; also
// {"band":"40m"|"15m"} for the FT8 dial frequencies. Read back from the radio.
static bool tx_now(void) {
    xSemaphoreTake(s_lock, portMAX_DELAY);
    bool busy = s_state == TX_SCHEDULED || s_state == TX_KEYING || s_state == TX_SENDING || s_state == TX_FINISHING;
    xSemaphoreGive(s_lock);
    return busy || atomic_load(&s_radio_tx) || atomic_load(&s_service) || s_split_rx;
}

const char *ft8_tx_set_dial(long hz) {
    if (hz < 1000000 || hz > 30000000) return "hz is 1-30 MHz";
    if (tx_now()) return "not while transmitting";
    char cmd[24];
    snprintf(cmd, sizeof(cmd), "FA%011ld;FA;", hz);
    cat(cmd);
    return NULL;
}

static esp_err_t radio_post(httpd_req_t *req) {
    char body[128] = { 0 };
    httpd_req_recv(req, body, req->content_len < sizeof(body) - 1 ? req->content_len : sizeof(body) - 1);
    if (tx_now()) return send_error(req, "409 Conflict", "not while transmitting");
    char band[8] = "", mode[8] = "";
    long hz = 0;
    if (json_str(body, "band", band, sizeof(band))) {
        if (!strcmp(band, "40M")) hz = 7074000;
        else if (!strcmp(band, "15M")) hz = 21074000;
        else return send_error(req, "400 Bad Request", "band is 40m or 15m");
    }
    const char *h = strstr(body, "\"hz\"");
    if (h && (h = strchr(h, ':'))) hz = atol(h + 1);
    if (hz && (hz < 1000000 || hz > 30000000)) return send_error(req, "400 Bad Request", "hz is 1-30 MHz");
    if (json_str(body, "mode", mode, sizeof(mode)) && strcmp(mode, "USB"))
        return send_error(req, "400 Bad Request", "mode: USB only (FT8)");
    if (!hz && !mode[0]) return send_error(req, "400 Bad Request", "send hz, band and/or mode");
    char cmd[32];
    int n = 0;
    if (hz) n += snprintf(cmd + n, sizeof(cmd) - n, "FA%011ld;", hz);
    if (mode[0]) n += snprintf(cmd + n, sizeof(cmd) - n, "MD2;");
    snprintf(cmd + n, sizeof(cmd) - n, "FA;MD;");
    cat(cmd);
    for (int t = 0; t < 1000; t += 50) {  // until the radio reads back what was set
        vTaskDelay(pdMS_TO_TICKS(50));
        bridge_state_t bs;
        bridge_state_get(&bs);
        if ((!hz || bs.last_vfo_hz == (uint32_t)hz) && (!mode[0] || atomic_load(&s_radio_mode) == 2)) {
            ESP_LOGI(TAG, "dial set to %lu Hz", (unsigned long)bs.last_vfo_hz);
            return radio_get(req);
        }
    }
    return send_error(req, "504 Gateway Timeout", "the radio did not read back the new setting");
}

static esp_err_t station_get(httpd_req_t *req) {
    char b[64];
    int n = snprintf(b, sizeof(b), "{\"call\":\"%s\",\"grid\":\"%s\"}", s_call, s_grid);
    return send_json(req, NULL, b, n);
}

static esp_err_t station_post(httpd_req_t *req) {
    char body[128] = { 0 };
    httpd_req_recv(req, body, req->content_len < sizeof(body) - 1 ? req->content_len : sizeof(body) - 1);
    char call[12], grid[8];
    if (json_str(body, "call", call, sizeof(call))) {
        if (strlen(call) < 3 || !strpbrk(call, "0123456789")) return send_error(req, "400 Bad Request", "not a callsign");
        strlcpy(s_call, call, sizeof(s_call));
        bridge_settings_set_str(NVS_CALL, s_call);
    }
    if (json_str(body, "grid", grid, sizeof(grid))) {
        // the locator, 4 or 6 characters (AA00 or AA00aa): 4 on air, all 6 to PSK Reporter
        size_t n = strlen(grid);
        for (size_t i = 0; i < n; i++) grid[i] = i < 4 ? toupper((unsigned char)grid[i]) : tolower((unsigned char)grid[i]);
        bool ok = (n == 4 || n == 6) && grid[0] >= 'A' && grid[0] <= 'R' && grid[1] >= 'A' && grid[1] <= 'R' && isdigit((unsigned char)grid[2]) &&
                  isdigit((unsigned char)grid[3]) && (n == 4 || (grid[4] >= 'a' && grid[4] <= 'x' && grid[5] >= 'a' && grid[5] <= 'x'));
        if (n && !ok) return send_error(req, "400 Bad Request", "not a locator (AA00 or AA00aa)");
        strlcpy(s_grid, grid, sizeof(s_grid));
        bridge_settings_set_str(NVS_GRID, s_grid);
    }
    return station_get(req);
}

static esp_err_t tune_get(httpd_req_t *req) {
    char b[200];
    xSemaphoreTake(s_lock, portMAX_DELAY);
    int n = snprintf(b, sizeof(b), "{\"running\":%s,\"result\":\"%s\",\"done_utc\":%lld,\"rf_hz\":%lu,\"ms\":%d,\"fpga_dial_hz\":%lu}",
                     atomic_load(&s_tune_req) ? "true" : "false", s_tune_result, (long long)s_tune_done_s,
                     (unsigned long)s_tune_rf, s_tune_ms, (unsigned long)ft8_tx_dial_for_tx());
    xSemaphoreGive(s_lock);
    return send_json(req, NULL, b, n);
}

static esp_err_t tune_post(httpd_req_t *req) {
    char body[96] = { 0 };
    httpd_req_recv(req, body, req->content_len < sizeof(body) - 1 ? req->content_len : sizeof(body) - 1);
    const char *p = strstr(body, "\"rf_hz\"");
    uint32_t rf = p && (p = strchr(p, ':')) ? (uint32_t)strtoul(p + 1, NULL, 10) : 0;
    p = strstr(body, "\"ms\"");
    int ms = p && (p = strchr(p, ':')) ? atoi(p + 1) : TUNE_HAND_MS;
    ms = ms < 2000 ? 2000 : ms > 10000 ? 10000 : ms;
    const char *why = tx_control_owner() != TX_OWNER_BRIDGE ? R_OWNER
                    : atomic_load(&s_tune_req) ? "a TUNE is running"
                    : ft8_tx_busy() || atomic_load(&s_radio_tx) ? "the radio is transmitting"
                    : !rf_ok_at(utc_ms()) ? R_RATE
                    : rf ? in_reach(rf) : !ft8_tx_dial_for_tx() ? "no FT8 dial to tune on: send rf_hz" : NULL;
    if (why) return send_error(req, "409 Conflict", why);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_tune_rf = rf;
    s_tune_ms = ms;
    s_tune_result[0] = '\0';
    xSemaphoreGive(s_lock);
    atomic_store(&s_tune_req, true);
    atomic_store(&s_job, JOB_TUNE);
    xTaskNotifyGive(s_task);
    ESP_LOGI(TAG, "TUNE by hand: %lu Hz, %d ms", (unsigned long)(rf ? rf : ft8_tx_dial_for_tx()), ms);
    return tune_get(req);
}

// ── Voice by hand (GET/POST /voice-tx) ─────────────────────────────────────
// Push-to-talk for an SSB voice signal heard on /band: the microphone is the
// browser's, streamed to /audio (16 kHz, to the DAC and the radio's mic input).
//   {"on":true,"rf_hz":N,"side":"lsb"|"usb","dry":bool}: the dial to the
//     signal's carrier (a split hop, read back), the radio to its sideband
//     (read back), keyed (TX0); dry: diagnostic mode first, no RF.
//   {"keep":true}: the page is still there and still talking: without one for
//     3 s the over ends (a closed tab, a lost link). 2 minutes at most.
//   {"on":false}: un-keyed (RX0), back to USB, the dial back.
// The voice's 3 kHz inside 40 m or 15 m, within the receive dial's span.
// Not while anything else transmits; automation waits.
#define VOICE_MAX_MS   120000
#define VOICE_KEEP_MS  3000
static SemaphoreHandle_t s_voice_lock;
static atomic_bool s_voice_on;
static volatile int64_t s_voice_keep_us, s_voice_t0_us;
static uint32_t s_voice_rf;
static bool s_voice_lsb, s_voice_dry;
static char s_voice_end[64];              // why the last over ended
static esp_timer_handle_t s_voice_dog;
static unsigned s_voice_ta_seq;           // the TA count when the over began: its report is the next

static const char *voice_fence(uint32_t rf, bool lsb) {
    const char *e = in_reach(rf);
    return e ? e : in_reach(lsb ? rf - 3000 : rf + 3000);   // its far edge in the band too
}

// Ends the over (under s_voice_lock): un-keyed, USB, the dial back, out of diagnostic mode.
static void voice_off_locked(const char *why) {
    if (!atomic_load(&s_voice_on)) return;
    esp_timer_stop(s_voice_dog);
    unkey();
    cat("MD2;");
    wait_int(&s_radio_mode, 2, 800, "MD;");
    if (!atomic_load(&s_radio_tx)) split_end();
    if (s_voice_dry) { cat("DG0;"); wait_diag(0, 800); }
    atomic_store(&s_voice_on, false);
    atomic_store(&s_service, false);
    strlcpy(s_voice_end, why, sizeof(s_voice_end));
    ESP_LOGI(TAG, "voice: over ended (%s) after %lld ms", why, (long long)((esp_timer_get_time() - s_voice_t0_us) / 1000));
}

static const char *s_voice_cut_why;
static void voice_end_job(void) {
    xSemaphoreTake(s_voice_lock, portMAX_DELAY);
    voice_off_locked(s_voice_cut_why ? s_voice_cut_why : "cut");
    xSemaphoreGive(s_voice_lock);
}

// Every 250 ms while keyed (esp_timer task): the radio un-keyed at once when the page went quiet
// or the over ran too long; the rest (USB, the dial back) in tx_task.
static void voice_dog(void *arg) {
    if (!atomic_load(&s_voice_on)) return;
    int64_t now = esp_timer_get_time();
    const char *why = now - s_voice_keep_us > VOICE_KEEP_MS * 1000LL ? "the page went quiet (no keep-alive for 3 s)"
                    : now - s_voice_t0_us > VOICE_MAX_MS * 1000LL ? "2 minutes, the longest over" : NULL;
    if (!why) return;
    esp_timer_stop(s_voice_dog);
    cat("RX;");
    s_voice_cut_why = why;
    atomic_store(&s_job, JOB_VOICE_END);
    xTaskNotifyGive(s_task);
}

static const char *voice_on(uint32_t rf, bool lsb, bool dry) {
    if (tx_control_owner() != TX_OWNER_BRIDGE) return R_OWNER;
    if (atomic_load(&s_voice_on)) return NULL;  // already talking
    if (ft8_tx_busy() || atomic_load(&s_radio_tx)) return "the radio is transmitting";
    const char *why = voice_fence(rf, lsb);
    if (why) return why;
    if (!dry && s_no_audio_block) return "the last TX audio report: no audio at the radio. A dry run first";
    atomic_store(&s_service, true);           // automation and FT8 wait (ft8_tx_busy)
    s_voice_dry = dry;
    s_voice_rf = rf;
    s_voice_lsb = lsb;
    const char *err = NULL;
    if (dry) {
        cat("DG1;");
        if (!wait_diag(1, 800)) { err = "voice: the radio did not confirm diagnostic mode: nothing keyed"; goto fail; }
    }
    if ((err = split_begin(rf))) goto fail;
    cat(lsb ? "MD1;" : "MD2;");
    if (!wait_int(&s_radio_mode, lsb ? 1 : 2, 1000, "MD;")) { err = "voice: the radio did not take the sideband"; goto fail; }
    s_voice_ta_seq = atomic_load(&s_ta_seq);
    s_voice_t0_us = s_voice_keep_us = esp_timer_get_time();
    if (!dry) rf_keydown(INT64_MAX / 4);  // its end is the operator's: un-keying sets it
    cat("TX;");
    if (!wait_for(&s_radio_tx, true, 400, "TX;")) { err = "voice: the radio did not key (TX0)"; goto fail; }
    atomic_store(&s_voice_on, true);
    s_voice_end[0] = '\0';
    esp_timer_start_periodic(s_voice_dog, 250000);
    ESP_LOGI(TAG, "voice: keyed on %lu Hz %s%s", (unsigned long)rf, lsb ? "LSB" : "USB", dry ? " (dry)" : "");
    return NULL;
fail:
    unkey();
    cat("MD2;");
    wait_int(&s_radio_mode, 2, 800, "MD;");
    if (!atomic_load(&s_radio_tx)) split_end();
    if (dry) { cat("DG0;"); wait_diag(0, 800); }
    atomic_store(&s_service, false);
    ESP_LOGW(TAG, "%s", err);
    return err;
}

static esp_err_t voice_get(httpd_req_t *req) {
    char b[400];
    bool on = atomic_load(&s_voice_on);
    int64_t since = on ? (esp_timer_get_time() - s_voice_t0_us) / 1000 : 0;
    bool ta_new = atomic_load(&s_ta_seq) != s_voice_ta_seq;  // the radio's report of the last over
    int n = snprintf(b, sizeof(b), "{\"on\":%s,\"dry\":%s,\"rf_hz\":%lu,\"side\":\"%s\",\"since_ms\":%lld,\"max_ms\":%d,"
                     "\"ended\":\"%s\",\"keyed\":%s,\"mode\":%d,\"rx_dial_hz\":%lu,",
                     on ? "true" : "false", s_voice_dry ? "true" : "false", (unsigned long)s_voice_rf, s_voice_lsb ? "lsb" : "usb",
                     (long long)since, VOICE_MAX_MS, s_voice_end, atomic_load(&s_radio_tx) ? "true" : "false",
                     atomic_load(&s_radio_mode), (unsigned long)ft8_tx_rx_dial());
    if (ta_new && !on)
        n += snprintf(b + n, sizeof(b) - n, "\"ta\":{\"mic_peak\":%d,\"env_peak\":%d,\"clip_pct\":%d,\"env_avg\":%d,\"gated_pct\":%d}}",
                      s_ta_last[0], s_ta_last[1], s_ta_last[2], s_ta_last[3], s_ta_last[4]);
    else n += snprintf(b + n, sizeof(b) - n, "\"ta\":null}");
    return send_json(req, NULL, b, n);
}

static esp_err_t voice_post(httpd_req_t *req) {
    char body[128] = { 0 };
    httpd_req_recv(req, body, req->content_len < sizeof(body) - 1 ? req->content_len : sizeof(body) - 1);
    const char *err = NULL;
    xSemaphoreTake(s_voice_lock, portMAX_DELAY);
    if (json_flag(body, "on") == 0) voice_off_locked("released");
    else if (json_flag(body, "keep") == 1) {
        if (atomic_load(&s_voice_on)) s_voice_keep_us = esp_timer_get_time();
        else err = s_voice_end[0] ? s_voice_end : "not talking";
    } else if (json_flag(body, "on") == 1) {
        const char *p = strstr(body, "\"rf_hz\"");
        uint32_t rf = p && (p = strchr(p, ':')) ? (uint32_t)strtoul(p + 1, NULL, 10) : 0;
        char side[8] = "";
        json_str(body, "side", side, sizeof(side));
        if (!rf || (strcmp(side, "LSB") && strcmp(side, "USB"))) err = "send rf_hz and side (lsb or usb)";
        else err = voice_on(rf, !strcmp(side, "LSB"), json_flag(body, "dry") != 0);
    } else err = "send on, keep or on:false";
    xSemaphoreGive(s_voice_lock);
    if (err) return send_error(req, "409 Conflict", err);
    return voice_get(req);
}

void ft8_tx_start(void) {
    s_lock = xSemaphoreCreateMutex();
    atomic_store(&s_radio_mode, -1);
    atomic_store(&s_radio_diag, -1);
    atomic_store(&s_radio_tune, -1);
    atomic_store(&s_radio_drive, -1);
    bridge_settings_get_str(NVS_CALL, s_call, sizeof(s_call));
    bridge_settings_get_str(NVS_GRID, s_grid, sizeof(s_grid));
    {
        char v[8];
        if (bridge_settings_get_str(NVS_TRK8, v, sizeof v)) s_tx_trk[0] = (uint16_t)atoi(v);
        if (bridge_settings_get_str(NVS_TRK4, v, sizeof v)) s_tx_trk[1] = (uint16_t)atoi(v);
    }
    s_voice_lock = xSemaphoreCreateMutex();
    // The GFSK pulses (39 KB of PSRAM), made now: the first transmission after a boot once asked for
    // its memory as its window began, while the deep decoder held most of the PSRAM ("out of PSRAM").
    s_pool_mu = xSemaphoreCreateMutex();
    if (!pulse_init(FT8_TX_FT8) || !pulse_init(FT8_TX_FT4)) ESP_LOGE(TAG, "no PSRAM for the GFSK pulses: transmissions will try again");
    const esp_timer_create_args_t ta = { .callback = hard_stop, .name = "ft8_tx_stop" };
    const esp_timer_create_args_t vd = { .callback = voice_dog, .name = "voice_dog" };
    if (!s_lock || !s_voice_lock || !s_pool_mu || esp_timer_create(&ta, &s_hard_stop) != ESP_OK || esp_timer_create(&vd, &s_voice_dog) != ESP_OK ||
        task_create_caps(tx_task, "ft8_tx", 8192, NULL, 5, &s_task, 1, MALLOC_CAP_SPIRAM) != pdPASS) {
        ESP_LOGE(TAG, "could not start: FT8 TX disabled");
        return;
    }
    if (!cat_bridge_add_frame_observer(on_frame)) ESP_LOGE(TAG, "no CAT observer slot: FT8 TX cannot confirm PTT");
    httpd_handle_t server = ws_server_get_httpd();
    const httpd_uri_t uris[] = {
        { .uri = "/ft8/tx", .method = HTTP_GET, .handler = tx_get },
        { .uri = "/ft8/tx", .method = HTTP_POST, .handler = tx_post },
        { .uri = "/ft8/station", .method = HTTP_GET, .handler = station_get },
        { .uri = "/ft8/station", .method = HTTP_POST, .handler = station_post },
        { .uri = "/ft8/radio", .method = HTTP_GET, .handler = radio_get },
        { .uri = "/ft8/radio", .method = HTTP_POST, .handler = radio_post },
        { .uri = "/tune", .method = HTTP_GET, .handler = tune_get },
        { .uri = "/tune", .method = HTTP_POST, .handler = tune_post },
        { .uri = "/voice-tx", .method = HTTP_GET, .handler = voice_get },
        { .uri = "/voice-tx", .method = HTTP_POST, .handler = voice_post },
    };
    for (size_t i = 0; i < sizeof(uris) / sizeof(uris[0]); i++)
        if (ws_server_register_on(server, &uris[i]) != ESP_OK) ESP_LOGE(TAG, "could not register %s", uris[i].uri);
    ESP_LOGI(TAG, "FT8 TX ready, station %s", s_call[0] ? s_call : "(not set)");
}
