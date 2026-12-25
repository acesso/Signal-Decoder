#include "ft8_auto.h"
#include "task_util.h"

#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include <sys/time.h>

#include "audio_monitor.h"
#include "band_sched.h"
#include "bridge_settings.h"
#include "bridge_state.h"
#include "cat_bridge.h"
#include "fpga_ft8.h"
#include "fpga_track.h"
#include "ft4_rx.h"
#include "ft8_rx.h"
#include "ft8_seq.h"
#include "ft8_tx.h"
#include "psk_report.h"
#include "qso_log.h"
#include "time_sync.h"
#include "tracks.h"
#include "tx_control.h"
#include "ws_server.h"
#include "json_flag.h"
#include "esp_attr.h"

static const char *TAG = "ft8_auto";

#define EARLY_DECODE_S 14.0f
#define DAY_HZ         21074000   // 15 m
#define NIGHT_HZ       7074000    // 40 m
#define TUNE_MS        5000       // as the web app's TUNE
#define LISTEN_S       30         // after a band change: two windows before sending
#define QSO_WAIT_S     120        // a band change waits this long for a QSO in progress
#define NVS_SCHED      "ft8_sched"     // "1"/"0"
#define NVS_CQ_EVERY   "ft8_cq_every"  // minutes between CQs
#define NVS_AFTER      "ft8_after"     // minutes after sunrise
#define NVS_BEFORE     "ft8_before"    // minutes before sunset

static const char *const MODE_NAMES[] = { "run", "pounce", "alternate" };

static SemaphoreHandle_t s_lock;
static seq_t *s_seq;          // PSRAM: FT8's sequencer
static seq_t *s_seq4;         // PSRAM: FT4's (7.5 s slots, answered three slots on)
static seq_msg_t *s_msgs;     // PSRAM, FT8_RX_CB_MSGS
static seq_msg_t *s_msgs4;    // PSRAM, FT4_RX_CB_MSGS

// The modes a session works: FT8 (channel 1), FT4 (an FT4 track's channel), or both, one QSO at a
// time across them (one half-duplex radio: a step in one mode would cost the other its reply).
// CQ in one of them, or both taking turns.
enum { CQ_FT8, CQ_FT4, CQ_BOTH };
static const char *const CQ_MODE_NAMES[] = { "ft8", "ft4", "both" };
static bool s_use8 = true, s_use4;
static int s_cq_mode = CQ_FT8;
static int s_cq_turn = FT8_TX_FT8;   // with CQ_BOTH: the mode whose CQ goes next

// The answer queue: CQs picked by hand (the ↩ on /ft8) while a QSO runs or a transmission waits,
// answered in order, one QSO at a time, as the station goes idle. A station heard calling CQ again
// gets its latest slot (its parity decides ours); one heard working someone since its last CQ is
// passed over for now; one not heard calling for 5 minutes is dropped. While anyone waits, no CQ.
#define ANSWER_Q_MAX      8
#define ANSWER_Q_STALE_MS (5 * 60 * 1000)
typedef struct {
    char call[12], grid[5];
    int mode, snr;
    int64_t cq_ms;      // its last CQ's slot start, UTC ms
    int64_t heard_ms;   // when that CQ was heard (picked or decoded)
    int64_t busy_ms;    // the last slot it was heard working someone, 0 for none
    uint16_t track;     // the track its CQ was heard on (tracks.h id, 0: unknown): the QSO goes out there
} answer_t;
EXT_RAM_BSS_ATTR static answer_t s_q[ANSWER_Q_MAX];
static int s_qn;   // (s_lock)

// Listening for a station's next CQ (the contact card on /ft8): heard on any FT8 channel or FT4
// track (or only on the track asked for), it is answered at once (the slot after its CQ, late if it
// must; the automation's own CQ waiting there gives way), on the track it was heard on, else put
// first in line. Once: the entry goes when it fires. The session's: cleared when it stops.
#define LISTEN_MAX 8
typedef struct {
    char call[12];
    uint16_t track;     // 0: any track
    int64_t since_ms;
} listen_t;
EXT_RAM_BSS_ATTR static listen_t s_listen[LISTEN_MAX];
static int s_ln;   // (s_lock)

static bool s_on, s_dry, s_held_diag;
static seq_mode_t s_mode = SEQ_RUN;  // the only mode: the bridge never answers a CQ by itself
static int s_cq_every_min = 10;
static int s_tx_hz = 1500;
static bool s_cq_even = true;
static uint32_t s_dial_hz;
static int s_qsos;
static char s_stopped[96];

// The band schedule
static bool s_sched = true;
static int s_after_min = 60, s_before_min = 60;
static volatile bool s_switching;     // a band change runs: nothing is sent
static int64_t s_hold_until_s;        // after one: listen until then
static bool s_tune_pending;           // the tuning that runs when automation starts
static int64_t s_qso_wait_since_s;
static char s_switch_note[96];        // the last band change, or why not
static TaskHandle_t s_sched_task;

static int64_t now_s(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return tv.tv_sec;
}

static int64_t now_ms(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (int64_t)tv.tv_sec * 1000 + tv.tv_usec / 1000;
}

static seq_t *seq_of(int mode) { return mode == FT8_TX_FT4 ? s_seq4 : s_seq; }
static const char *mode_name(int mode) { return mode == FT8_TX_FT4 ? "FT4" : "FT8"; }

// May mode call CQ now (under s_lock)?
static bool cq_allowed(int mode) {
    if (!(mode == FT8_TX_FT4 ? s_use4 : s_use8)) return false;
    if (!(mode == FT8_TX_FT4 ? s_use8 : s_use4)) return true;   // the session's only mode calls CQ
    if (s_cq_mode == CQ_BOTH) return s_cq_turn == mode;
    return s_cq_mode == (mode == FT8_TX_FT4 ? CQ_FT4 : CQ_FT8);
}

static void say_why(seq_t *sq, const char *why) {
    xSemaphoreTake(s_lock, portMAX_DELAY);
    strlcpy(sq->why, why, sizeof(sq->why));
    xSemaphoreGive(s_lock);
}

static void stop(const char *why);

// ── The answer queue (s_lock held) ─────────────────────────────────────────

static int q_find(const char *call, int mode) {
    for (int i = 0; i < s_qn; i++) if (s_q[i].mode == mode && !strcmp(s_q[i].call, call)) return i;
    return -1;
}

static void q_remove(int i) {
    if (i < 0 || i >= s_qn) return;
    memmove(&s_q[i], &s_q[i + 1], (size_t)(s_qn - i - 1) * sizeof(*s_q));
    s_qn--;
}

// In line (or refreshed where it is): its 1-based place, 0 when the queue is full.
static int q_add(const answer_t *a) {
    int i = q_find(a->call, a->mode);
    if (i >= 0) {
        if (a->grid[0]) strlcpy(s_q[i].grid, a->grid, sizeof(s_q[i].grid));
        s_q[i].snr = a->snr;
        if (a->cq_ms >= s_q[i].cq_ms) { s_q[i].cq_ms = a->cq_ms; s_q[i].heard_ms = a->heard_ms; }
        return i + 1;
    }
    if (s_qn >= ANSWER_Q_MAX) return 0;
    s_q[s_qn] = *a;
    return ++s_qn;
}

static void q_drop_mode(int mode) {
    for (int i = s_qn - 1; i >= 0; i--) if (s_q[i].mode == mode) q_remove(i);
}

// The replies to the stations in line (seq_answer's first message) into TX slots ahead, in order
// (no lock held): ft8_tx.c plays them from there when their turn comes.
static void q_prepare(void) {
    answer_t q[ANSWER_Q_MAX];
    char call[2][12], grid[2][8];
    xSemaphoreTake(s_lock, portMAX_DELAY);
    int n = s_qn, hz = s_tx_hz;
    memcpy(q, s_q, (size_t)n * sizeof(*q));
    for (int m = 0; m < 2; m++) {
        strlcpy(call[m], seq_of(m)->cfg.call, sizeof(call[m]));
        strlcpy(grid[m], seq_of(m)->cfg.grid, sizeof(grid[m]));
    }
    // then the stations listened for: their reply in the listened track's mode (FT8 for any track)
    for (int i = 0; i < s_ln && n < ANSWER_Q_MAX; i++) {
        track_t t;
        answer_t a = { .mode = s_listen[i].track && tracks_find(s_listen[i].track, &t) && !strcmp(t.type, "ft4") ? FT8_TX_FT4 : FT8_TX_FT8 };
        strlcpy(a.call, s_listen[i].call, sizeof(a.call));
        q[n++] = a;
    }
    xSemaphoreGive(s_lock);
    for (int i = 0; i < n; i++) {
        char tx[36];
        const int m = q[i].mode == FT8_TX_FT4;
        snprintf(tx, sizeof(tx), "%s %s %s", q[i].call, call[m], grid[m]);
        if (ft8_tx_prepare(q[i].mode, tx, hz) < 0) break;   // no slot left for the rest
    }
}

// What a slot's decodes say about the stations waiting: calling CQ again, or working someone.
static void q_refresh(int mode, int64_t slot_ms, const seq_msg_t *m, int n) {
    if (!s_qn) return;
    for (int k = 0; k < n; k++) {
        char w[4][14] = { { 0 } };
        int nw = sscanf(m[k].text, "%13s %13s %13s %13s", w[0], w[1], w[2], w[3]);
        if (nw < 2) continue;
        if (!strcmp(w[0], "CQ")) {
            // "CQ CALL GRID" or "CQ DX CALL GRID": the first word that is a callsign
            const char *c = seq_is_any_call(w[1]) ? w[1] : nw > 2 && seq_is_any_call(w[2]) ? w[2] : NULL;
            int i = c ? q_find(c, mode) : -1;
            if (i >= 0 && slot_ms >= s_q[i].cq_ms) { s_q[i].cq_ms = slot_ms; s_q[i].heard_ms = now_ms(); s_q[i].snr = m[k].snr; }
        } else {
            char *c = w[1];
            size_t cn = strlen(c);
            if (cn > 2 && c[0] == '<' && c[cn - 1] == '>') { c[cn - 1] = '\0'; c++; }  // a hashed call by name
            int i = q_find(c, mode);  // "OTHER CALL ...": it is working OTHER
            if (i >= 0 && slot_ms > s_q[i].cq_ms) s_q[i].busy_ms = slot_ms;
        }
    }
}

// Our call to a CQ's sender in the first slot of the other parity far enough ahead (no lock held).
// *passing: a condition that passes (a QSO or a transmission in the way, the RF gap), try later.
// asap: the slot right after its CQ even a little late (FT8 up to 1 s, FT4 0.4 s: a listened-for CQ).
// On the track its CQ was heard on (a->track): the mode's QSO track while the QSO runs.
static const char *start_answer(const answer_t *a, bool *passing, bool asap) {
    const int64_t slot = a->mode == FT8_TX_FT4 ? 7500 : 15000;
    int64_t w = (now_ms() + 1200) / slot * slot + slot;        // the first slot far enough ahead
    if ((w / slot) % 2 == (a->cq_ms / slot) % 2) w += slot;    // the other parity from theirs
    const int64_t first = a->cq_ms + slot;
    if (asap && now_ms() < first + (a->mode == FT8_TX_FT4 ? 400 : 1000) && (s_dry || ft8_tx_rf_ok_at(first))) w = first;
    char tx[36];
    *passing = true;
    if (!s_dry && !ft8_tx_rf_ok_at(w)) w += 2 * slot;           // the RF gap: the next of that parity
    ft8_tx_set_qso_track(a->mode, a->track);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    bool ok = !seq_busy(seq_of(a->mode == FT8_TX_FT4 ? FT8_TX_FT8 : FT8_TX_FT4)) &&
              seq_answer(seq_of(a->mode), a->call, a->grid, a->snr, w, tx);
    xSemaphoreGive(s_lock);
    if (!ok) return "a QSO is in progress";
    const char *why = ft8_tx_send(a->mode, tx, s_tx_hz, w, s_dry, false);
    if (why) {
        xSemaphoreTake(s_lock, portMAX_DELAY);
        seq_reset(seq_of(a->mode));
        xSemaphoreGive(s_lock);
        ft8_tx_set_qso_track(a->mode, 0);
        *passing = ft8_tx_refusal_passing(why);
        return why;
    }
    ESP_LOGI(TAG, "answering %s on %s at %lld ms, track %u%s", a->call, mode_name(a->mode), (long long)w, a->track,
             w < now_ms() ? " (late)" : "");
    return NULL;
}

// The next station in line, when nothing is running or waiting to go out.
static void answer_next(void) {
    if (ft8_tx_busy() || s_switching || s_tune_pending) return;
    answer_t a;
    bool have = false;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (s_on && !seq_busy(s_seq) && !seq_busy(s_seq4)) {
        const int64_t now = now_ms();
        for (int i = 0; i < s_qn && !have;) {
            if (now - s_q[i].heard_ms > ANSWER_Q_STALE_MS || !(s_q[i].mode == FT8_TX_FT4 ? s_use4 : s_use8)) {
                ESP_LOGI(TAG, "queue: %s dropped (not heard calling CQ for 5 minutes)", s_q[i].call);
                q_remove(i);
                continue;
            }
            if (s_q[i].busy_ms > s_q[i].cq_ms) { i++; continue; }  // working someone: the next one first
            a = s_q[i];
            q_remove(i);
            have = true;
        }
    }
    xSemaphoreGive(s_lock);
    if (!have) return;
    bool passing;
    const char *why = start_answer(&a, &passing, false);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    seq_t *sq = seq_of(a.mode);
    if (!why) snprintf(sq->why, sizeof(sq->why), "answering %.12s (from the queue)", a.call);
    else if (passing) {   // back in front, for the next slot
        if (s_qn < ANSWER_Q_MAX) {
            memmove(&s_q[1], &s_q[0], (size_t)s_qn * sizeof(*s_q));
            s_q[0] = a;
            s_qn++;
        }
    } else snprintf(sq->why, sizeof(sq->why), "queue: %.10s refused: %.20s", a.call, why);
    xSemaphoreGive(s_lock);
    if (why && !passing) ESP_LOGW(TAG, "queue: %s dropped: %s", a.call, why);
}

// "CQ CALL GRID" or "CQ DX CALL GRID": its sender (the first word that is a callsign) and grid
static bool cq_of(const char *text, char *call, char *grid) {
    char w[4][14] = { { 0 } };
    int nw = sscanf(text, "%13s %13s %13s %13s", w[0], w[1], w[2], w[3]);
    if (nw < 2 || strcmp(w[0], "CQ")) return false;
    int c = seq_is_any_call(w[1]) ? 1 : nw > 2 && seq_is_any_call(w[2]) ? 2 : 0;
    if (!c) return false;
    strlcpy(call, w[c], 12);
    grid[0] = '\0';
    if (c + 1 < nw && strlen(w[c + 1]) == 4 && isalpha((unsigned char)w[c + 1][0]) && isdigit((unsigned char)w[c + 1][2]))
        strlcpy(grid, w[c + 1], 5);
    return true;
}

// A slot's decodes on a track (0: none known): a station listened for calling CQ is answered now,
// on that track, or put first in line. True when one was (the caller skips the slot's own decision).
static bool heard(int mode, int64_t slot_ms, uint16_t track, const char *const *texts, const int *snrs, int n) {
    if (!s_on || !s_ln || !(mode == FT8_TX_FT4 ? s_use4 : s_use8)) return false;
    answer_t a = { 0 };
    bool hit = false;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    for (int k = 0; k < n && !hit; k++) {
        char call[12], grid[5];
        if (!cq_of(texts[k], call, grid)) continue;
        for (int i = 0; i < s_ln && !hit; i++) {
            if (strcmp(s_listen[i].call, call) || (s_listen[i].track && s_listen[i].track != track)) continue;
            a = (answer_t){ .mode = mode, .snr = snrs[k], .cq_ms = slot_ms, .heard_ms = now_ms(), .track = track };
            strlcpy(a.call, call, sizeof(a.call));
            strlcpy(a.grid, grid, sizeof(a.grid));
            memmove(&s_listen[i], &s_listen[i + 1], (size_t)(s_ln - i - 1) * sizeof(*s_listen));
            s_ln--;
            hit = true;
        }
    }
    const bool qso = seq_busy(s_seq) || seq_busy(s_seq4);
    xSemaphoreGive(s_lock);
    if (!hit) return false;
    ESP_LOGI(TAG, "listen: %s calling CQ on %s, track %u", a.call, mode_name(mode), track);
    const char *why = qso ? "a QSO is in progress" : s_switching || s_tune_pending ? "a band change runs" : NULL;
    bool passing = true;
    if (!why && ft8_tx_busy() && !ft8_tx_cancel_cq()) why = "a transmission is waiting for its window";
    if (!why) why = start_answer(&a, &passing, true);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    seq_t *sq = seq_of(mode);
    if (!why) snprintf(sq->why, sizeof(sq->why), "answering %.12s (it called CQ)", a.call);
    else if (passing) {   // first in line: answered as the station goes idle
        int i = q_find(a.call, mode);
        if (i >= 0) q_remove(i);
        if (s_qn < ANSWER_Q_MAX) {
            memmove(&s_q[1], &s_q[0], (size_t)s_qn * sizeof(*s_q));
            s_q[0] = a;
            s_qn++;
        }
        snprintf(sq->why, sizeof(sq->why), "%.12s called CQ: first in line", a.call);
    } else snprintf(sq->why, sizeof(sq->why), "listen: %.10s refused: %.18s", a.call, why);
    xSemaphoreGive(s_lock);
    if (why) ESP_LOGW(TAG, "listen: %s not answered now: %s", a.call, why);
    return !why;
}

// A finished QSO's track lets go of its channel (the TX track's, or the channels', again), once its
// last transmission is out.
static void qso_track_release(int mode) {
    if (!ft8_tx_qso_track(mode) || ft8_tx_busy()) return;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    bool busy = seq_busy(seq_of(mode));
    xSemaphoreGive(s_lock);
    if (!busy) ft8_tx_set_qso_track(mode, 0);
}

// A completed QSO into the log (not in dry sessions).
static void log_qso(int mode, const seq_qso_t *q) {
    if (s_dry) return;
    qso_record_t r = { 0 };
    strlcpy(r.call, q->call, sizeof(r.call));
    strlcpy(r.grid, q->grid, sizeof(r.grid));
    strlcpy(r.mode, mode_name(mode), sizeof(r.mode));
    r.rst_sent = q->rst_sent;
    r.rst_rcvd = q->rst_rcvd;
    r.start_s = q->start_ms / 1000;
    r.end_s = q->end_ms / 1000;
    r.dial_hz = ft8_tx_dial_for(mode);  // the dial it transmits on (split: not the receive dial)
    r.tx_hz = s_tx_hz;
    ft8_tx_station(r.station, r.my_grid);
    if (qso_log_append(&r)) s_qsos++;
}

// The sequencer's answer to the transmitter, for the slot at_ms.
static void send_step(int mode, seq_t *sq, const char *tx, int64_t at_ms) {
    const char *why = ft8_tx_send(mode, tx, s_tx_hz, at_ms, s_dry, false);
    if (!why) {
        if (!strncmp(tx, "CQ ", 3) && s_cq_mode == CQ_BOTH) {
            xSemaphoreTake(s_lock, portMAX_DELAY);
            s_cq_turn = mode == FT8_TX_FT4 ? FT8_TX_FT8 : FT8_TX_FT4;
            xSemaphoreGive(s_lock);
        }
        return;
    }
    if (ft8_tx_refusal_passing(why)) {
        // A passing condition: this one is skipped, the next step or CQ tries again.
        xSemaphoreTake(s_lock, portMAX_DELAY);
        snprintf(sq->why, sizeof(sq->why), "skipped: %.38s", why);
        if (!strncmp(tx, "CQ ", 3)) sq->last_cq_ms = 0;  // a skipped CQ goes at the next slot of my half
        xSemaphoreGive(s_lock);
        ESP_LOGW(TAG, "%s skipped \"%s\": %s", mode_name(mode), tx, why);
    } else {
        char b[96];
        snprintf(b, sizeof(b), "a transmission was refused: %s", why);
        stop(b);
    }
}

// One mode's decision on a slot's decodes (m[n]), its answer three (FT4) or one (FT8) slot on.
static void decide(int mode, int64_t slot_ms, const seq_msg_t *m, int n) {
    seq_t *sq = seq_of(mode), *other = seq_of(mode == FT8_TX_FT4 ? FT8_TX_FT8 : FT8_TX_FT4);
    char tx[36];
    seq_qso_t q;
    bool logged;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (seq_busy(other)) {
        strlcpy(sq->why, mode == FT8_TX_FT4 ? "listening: an FT8 QSO first" : "listening: an FT4 QSO first", sizeof(sq->why));
        xSemaphoreGive(s_lock);
        return;
    }
    const int64_t at = seq_tx_slot_ms(sq, slot_ms);
    // a CQ keeps out of the other mode's last CQ's reply slot (half duplex: we'd miss its callers)
    const int64_t oslot = other->cfg.slot_ms > 0 ? other->cfg.slot_ms : 15000;
    q_refresh(mode, slot_ms, m, n);
    sq->cfg.no_cq = !cq_allowed(mode) || (other->last_cq_ms && at < other->last_cq_ms + 2 * oslot) || s_qn > 0;
    bool send = seq_on_window(sq, slot_ms, m, n, tx, &q, &logged);
    xSemaphoreGive(s_lock);
    if (logged) log_qso(mode, &q);
    if (send) send_step(mode, sq, tx, at);
    else {
        qso_track_release(mode);
        answer_next();
    }
}

// the receive dial: a split transmission's hop to the FT8 dial is not a dial change
static uint32_t dial(void) { return ft8_tx_rx_dial(); }

// The receive dial for the FT8 dial hz: with the FPGA as the receiver, off it by
// the FT8 channel's offset (its zero-IF noise near the dial; TX hops, ft8_tx.c).
static uint32_t rx_dial_for(uint32_t hz) {
    int off = fpga_ft8_dial_offset_hz();
    return ft8_rx_source_fpga() && off >= 3000 && off <= 45000 ? hz - (uint32_t)off : hz;
}

// Off, with the reason. Leaves the radio un-keyed and out of diagnostic mode.
static void stop(const char *why) {
    xSemaphoreTake(s_lock, portMAX_DELAY);
    bool was = s_on;
    s_on = false;
    strlcpy(s_stopped, why, sizeof(s_stopped));
    bool undiag = s_held_diag;
    s_held_diag = false;
    s_qn = 0;   // the queue goes with the session
    s_ln = 0;   // and the listening
    xSemaphoreGive(s_lock);
    ft8_tx_set_qso_track(FT8_TX_FT8, 0);
    ft8_tx_set_qso_track(FT8_TX_FT4, 0);
    if (!was) return;
    ft8_tx_stop();
    if (undiag) ft8_tx_set_diag(false);
    ft8_rx_set_end_s(15);
    s_tune_pending = false;
    ESP_LOGW(TAG, "stopped: %s", why);
}

// The deep decoder's late messages, one window of each half of the minute. A reply found late in
// window L (seconds after L+15 began) is answered in L+45, decided with window L+30's decodes, the
// same half as L: merged there. Merged into L+15's instead (which decides L+30, the sender's own
// half, so the sequencer skips it) they were lost, and the QSO went on calling as if unanswered.
typedef struct { int64_t utc_s; int n; seq_msg_t m[FT8_RX_CB_MSGS]; } late_t;
static late_t *s_late;  // [2], by (utc_s / 15) % 2

// A station listened for, calling CQ in a channel 1 window (the quick decode's, or the deep pass's
// late part: weak stations are often only there, and it is often done within a second of the slot).
static bool heard_window(const ft8_rx_window_t *w) {
    if (!s_on || !s_ln || !s_use8 || s_switching || s_tune_pending) return false;
    static const char *texts[FT8_RX_CB_MSGS];
    static int snrs[FT8_RX_CB_MSGS];
    uint16_t trk[4] = { 0 };
    if (ft8_rx_source_fpga()) fpga_track_ft8_channels(trk, 4);
    for (int i = 0; i < w->n; i++) { texts[i] = w->msgs[i].text; snrs[i] = w->msgs[i].snr; }
    return heard(FT8_TX_FT8, w->utc_s * 1000, trk[0], texts, snrs, w->n);
}

// My call and the QSOs' partners, kept in the receivers' callsign tables: a long call's QSO carries
// one of them hashed.
static void keep_calls(void) {
    char me[12], a[12], b[12];
    xSemaphoreTake(s_lock, portMAX_DELAY);
    strlcpy(me, s_seq->cfg.call, sizeof(me));
    strlcpy(a, s_seq->them, sizeof(a));
    strlcpy(b, s_seq4->them, sizeof(b));
    xSemaphoreGive(s_lock);
    ft8_rx_keep_call(0, me);
    ft8_rx_keep_call(1, a);
    ft8_rx_keep_call(2, b);
}

// A long call the receivers decoded as a callsign lately (a free text's word never is).
static bool call_known(const char *call) { return ft8_rx_call_known(call) || ft4_rx_call_known(call); }

static void on_window(const ft8_rx_window_t *w) {
    if (!w->late) keep_calls();
    // channel 1's spots; never the bridge's own TX (the loop), never a hint match (not decoded on its own)
    for (int i = 0; i < w->n && !w->loop; i++)
        if (!w->msgs[i].hint) psk_report_offer(0, w->msgs[i].text, w->msgs[i].hz, w->msgs[i].snr, w->utc_s);
    if (w->late) {
        if (w->loop || !s_late) return;
        heard_window(w);
        xSemaphoreTake(s_lock, portMAX_DELAY);
        late_t *l = &s_late[(w->utc_s / 15) % 2];
        l->utc_s = w->utc_s;
        l->n = w->n < FT8_RX_CB_MSGS ? w->n : FT8_RX_CB_MSGS;
        for (int i = 0; i < l->n; i++) {
            strlcpy(l->m[i].text, w->msgs[i].text, sizeof(l->m[i].text));
            l->m[i].dt = w->msgs[i].dt;
            l->m[i].hz = w->msgs[i].hz;
            l->m[i].snr = w->msgs[i].snr;
        }
        xSemaphoreGive(s_lock);
        return;
    }
    if (!s_on || w->loop || !s_use8) return;  // a loop window is our own transmission
    if (s_switching || s_tune_pending || now_s() < s_hold_until_s) return;  // a band change, or just after
    if (dial() != s_dial_hz) { stop("the dial changed at the radio"); return; }
    if (heard_window(w)) return;
    if (ft8_tx_busy()) return;
    if (!s_dry && !ft8_tx_rf_ok_at((w->utc_s + 15) * 1000)) {
        // Never two consecutive slots (a guard: FT8's own cadence keeps to it; FT4's may not).
        say_why(s_seq, "waiting: no consecutive TX");
        return;
    }
    int n = w->n;
    for (int i = 0; i < w->n; i++) {
        strlcpy(s_msgs[i].text, w->msgs[i].text, sizeof(s_msgs[i].text));
        s_msgs[i].dt = w->msgs[i].dt;
        s_msgs[i].hz = w->msgs[i].hz;
        s_msgs[i].snr = w->msgs[i].snr;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    // what the deep decoder found late 30 s ago, in this window's half (a reply too late for its own
    // answer window), after this window's own; dropped once older
    late_t *l = &s_late[(w->utc_s / 15) % 2];
    if (l->n && w->utc_s - l->utc_s == 30) {
        for (int i = 0; i < l->n && n < FT8_RX_CB_MSGS; i++) {
            bool in = false;
            for (int k = 0; k < n && !in; k++) in = !strcmp(s_msgs[k].text, l->m[i].text);
            if (!in) s_msgs[n++] = l->m[i];
        }
    }
    if (w->utc_s - l->utc_s >= 30) l->n = 0;
    xSemaphoreGive(s_lock);
    decide(FT8_TX_FT8, w->utc_s * 1000, s_msgs, n);
}

// An FT4 slot decoded (ft4_rx.c's task): its decision, for three slots on.
static void on_slot4(const ft4_rx_slot_t *sl) {
    keep_calls();
    if (!s_on || !s_use4 || !s_seq4) return;
    if (s_switching || s_tune_pending || now_s() < s_hold_until_s) return;
    if (dial() != s_dial_hz) { stop("the dial changed at the radio"); return; }
    {   // a station listened for, calling CQ on this FT4 track
        static const char *texts[FT4_RX_CB_MSGS];
        static int snrs[FT4_RX_CB_MSGS];
        int nm = sl->n < FT4_RX_CB_MSGS ? sl->n : FT4_RX_CB_MSGS;
        for (int i = 0; i < nm; i++) { texts[i] = sl->m[i].text; snrs[i] = sl->m[i].snr; }
        if (heard(FT8_TX_FT4, sl->start_ms, fpga_track_ft4_track(sl->ch), texts, snrs, nm)) return;
    }
    if (sl->dial != ft8_tx_dial_for(FT8_TX_FT4)) { say_why(s_seq4, "FT4: not the channel it transmits on"); return; }
    if (ft8_tx_busy()) return;
    const int64_t at = seq_tx_slot_ms(s_seq4, sl->start_ms);
    if (!s_dry && !ft8_tx_rf_ok_at(at)) { say_why(s_seq4, "waiting: no consecutive TX"); return; }
    int n = sl->n < FT4_RX_CB_MSGS ? sl->n : FT4_RX_CB_MSGS;
    for (int i = 0; i < n; i++) {
        strlcpy(s_msgs4[i].text, sl->m[i].text, sizeof(s_msgs4[i].text));
        s_msgs4[i].dt = sl->m[i].dt;
        s_msgs4[i].hz = sl->m[i].hz;
        s_msgs4[i].snr = sl->m[i].snr;
    }
    decide(FT8_TX_FT4, sl->start_ms, s_msgs4, n);
}

// The other FT8 channels' quick decodes (ft8_rx.c): only a station listened for, calling CQ there.
static void on_extra(const ft8_rx_extra_t *x) {
    if (!s_on || !s_ln || !s_use8 || s_switching || s_tune_pending) return;
    static const char *texts[FT8_RX_CB_MSGS];
    static int snrs[FT8_RX_CB_MSGS];
    for (int i = 0; i < x->n; i++) { texts[i] = x->msgs[i].text; snrs[i] = x->msgs[i].snr; }
    heard(FT8_TX_FT8, x->utc_s * 1000, x->track, texts, snrs, x->n);
}

// ── The band schedule ──────────────────────────────────────────────────────

static const char *band_name(uint32_t hz) { return hz == DAY_HZ ? "15m" : hz == NIGHT_HZ ? "40m" : "?"; }

// The band the schedule wants now (0: no schedule possible), and the span.
static uint32_t wanted_band(band_span_t *span) {
    char call[12], grid[5];
    ft8_tx_station(call, grid);
    double lat, lon;
    if (!grid_to_latlon(grid, &lat, &lon) || !band_span(lat, lon, now_s(), s_after_min, s_before_min, span)) return 0;
    return span->day ? DAY_HZ : NIGHT_HZ;
}

static void note(const char *fmt, const char *a, int x, int y) {
    xSemaphoreTake(s_lock, portMAX_DELAY);
    snprintf(s_switch_note, sizeof(s_switch_note), fmt, a, x, y);
    xSemaphoreGive(s_lock);
}

// The full tuning on `hz`: dial, TUNE (on air only), TX level, then listening.
static void change_band(uint32_t hz) {
    s_switching = true;
    ft8_tx_stop();
    for (int t = 0; t < 40 && ft8_tx_busy(); t++) vTaskDelay(pdMS_TO_TICKS(250));
    note("%s: setting the dial", band_name(hz), 0, 0);
    uint32_t rx = rx_dial_for(hz);
    char cmd[32];
    snprintf(cmd, sizeof(cmd), "FA%011lu;MD2;FA;MD;", (unsigned long)rx);
    cat_bridge_write((const uint8_t *)cmd, strlen(cmd));
    bool set = false;
    for (int t = 0; t < 30 && !set; t++) {
        vTaskDelay(pdMS_TO_TICKS(100));
        set = dial() == rx && ft8_tx_radio_mode() == 2;
    }
    if (!set) { s_switching = false; stop("band change: the radio did not read back the new dial"); return; }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_dial_hz = rx;  // before anything checks for a dial changed at the radio
    xSemaphoreGive(s_lock);
    char key[12];
    snprintf(key, sizeof(key), "dac_%s", band_name(hz));
    char v[8];
    if (bridge_settings_get_str(key, v, sizeof(v))) audio_monitor_set_dac_level_db(atoi(v));  // this band's last level
    if (!s_dry) {
        note("%s: TUNE (after the gap since the last TX)", band_name(hz), 0, 0);
        while (s_on && !ft8_tx_rf_ok_at(now_ms() + 1000)) vTaskDelay(pdMS_TO_TICKS(1000));
        if (!s_on) { s_switching = false; return; }
        note("%s: TUNE", band_name(hz), 0, 0);
        const char *e = ft8_tx_tune(TUNE_MS);
        if (e) { s_switching = false; stop(e); return; }
    }
    note("%s: setting the TX level", band_name(hz), 0, 0);
    int from, to;
    const char *e = ft8_tx_calibrate(s_tx_hz, !s_dry, &from, &to);
    if (e) { s_switching = false; stop(e); return; }
    snprintf(v, sizeof(v), "%d", to);
    bridge_settings_set_str(key, v);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    seq_cfg_t cfg = s_seq->cfg;
    seq_init(s_seq, &cfg);  // a new band: nobody worked on it yet
    cfg = s_seq4->cfg;
    seq_init(s_seq4, &cfg);
    s_qn = 0;   // their CQs were on the other band
    s_hold_until_s = now_s() + LISTEN_S;
    snprintf(s_switch_note, sizeof(s_switch_note), "%s: %stuned, TX level %d -> %d dB", band_name(hz),
             s_dry ? "dry, not " : "", from, to);
    xSemaphoreGive(s_lock);
    s_switching = false;
    ESP_LOGI(TAG, "on %s: %s", band_name(hz), s_switch_note);
}

static void sched_task(void *arg) {
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(5000));
        if (!s_on || !s_sched || s_switching) continue;
        band_span_t span;
        uint32_t want = wanted_band(&span);
        if (!want) continue;
        if (rx_dial_for(want) == s_dial_hz && !s_tune_pending) continue;
        // A QSO in progress finishes first, up to QSO_WAIT_S.
        xSemaphoreTake(s_lock, portMAX_DELAY);
        bool in_qso = s_seq->them[0] != '\0' || s_seq4->them[0] != '\0';
        xSemaphoreGive(s_lock);
        if (in_qso && !s_tune_pending) {
            if (!s_qso_wait_since_s) s_qso_wait_since_s = now_s();
            if (now_s() - s_qso_wait_since_s < QSO_WAIT_S) continue;
        }
        s_qso_wait_since_s = 0;
        if (ft8_tx_busy()) continue;
        change_band(want);
        s_tune_pending = false;
    }
}

// Why automation cannot start now, or NULL.
bool ft8_auto_is_on(void) { return s_on; }

static const char *start_refused(void) {
    if (tx_control_owner() != TX_OWNER_BRIDGE) return "TX control is with the web app (POST /tx-control)";
    char call[12], grid[5];
    ft8_tx_station(call, grid);
    if (!call[0] || strlen(grid) != 4) return "set the station call and a 4-character grid first";
    if (!time_sync_ok()) return "the clock is not synced (NTP)";
    if (!s_use8 && !s_use4) return "neither FT8 nor FT4 chosen";
    if (s_use8 && !ft8_tx_dial_for(FT8_TX_FT8)) return ft8_tx_dial_err(FT8_TX_FT8);
    if (s_use4 && !ft4_rx_is_on()) return "FT4: the FT4 receiver is off (POST /ft4)";
    if (s_use4 && !ft8_tx_dial_for(FT8_TX_FT4)) return ft8_tx_dial_err(FT8_TX_FT4);
    if (ft8_tx_radio_mode() != 2) return "the radio must be in USB";
    if (ft8_tx_busy()) return "a transmission is in progress";
    return NULL;
}

bool ft8_auto_line(char *out, size_t cap) {
    if (!s_lock) return false;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    bool on = s_on;
    if (on) {
        const seq_t *s = s_use4 && (seq_busy(s_seq4) || !s_use8) ? s_seq4 : s_seq;
        if (s->them[0]) snprintf(out, cap, "%s %s %d/%d", s->them, seq_step_name(s->step), s->tries, s->cfg.repeats);
        else snprintf(out, cap, "%s%s %s Q%d", s_dry ? "DRY " : "", MODE_NAMES[s_mode], seq_step_name(s->step), s_qsos);
        for (char *p = out; *p; p++) if (*p >= 'a' && *p <= 'z') *p -= 32;  // the LCD's tiny font is capitals
    }
    xSemaphoreGive(s_lock);
    return on;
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

static bool json_word(const char *body, const char *key, char *out, size_t cap) {
    char k[24];
    snprintf(k, sizeof(k), "\"%s\"", key);
    const char *v = strstr(body, k);
    if (!v || !(v = strchr(v + strlen(k), ':')) || !(v = strchr(v, '"'))) return false;
    size_t n = 0;
    for (v++; *v && *v != '"' && n + 1 < cap; v++) out[n++] = *v;
    out[n] = '\0';
    return true;
}

static bool json_int(const char *body, const char *key, int *out) {
    char k[24];
    snprintf(k, sizeof(k), "\"%s\"", key);
    const char *v = strstr(body, k);
    if (!v || !(v = strchr(v + strlen(k), ':'))) return false;
    *out = atoi(v + 1);
    return true;
}

static long long next_cq_s(const seq_t *s) {
    return s->last_cq_ms && s->cfg.cq_every_s ? (s->last_cq_ms + (int64_t)s->cfg.cq_every_s * 1000) / 1000 : 0;
}

#define AUTO_GET_BYTES 3400
static esp_err_t auto_get(httpd_req_t *req) {
    char *b = heap_caps_malloc(AUTO_GET_BYTES, MALLOC_CAP_SPIRAM);
    if (!b) return send_error(req, "500 Internal Server Error", "out of memory");
    const size_t cap = AUTO_GET_BYTES;
    band_span_t span = { 0 };
    uint32_t want = wanted_band(&span);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    const seq_t *s = s_seq;
    int n = snprintf(b, cap,
        "{\"on\":%s,\"dry\":%s,\"mode\":\"%s\",\"tx_hz\":%d,\"cq_even\":%s,\"cq_every_min\":%d,\"next_cq\":%lld,"
        "\"step\":\"%s\",\"them\":\"%s\",\"tries\":%d,\"repeats\":%d,\"last_tx\":\"%s\",\"why\":\"%s\","
        "\"stopped_because\":\"%s\",\"qsos\":%d,\"log_count\":%d,\"dial_hz\":%lu}",
        s_on ? "true" : "false", s_dry ? "true" : "false", MODE_NAMES[s_mode], s_tx_hz, s_cq_even ? "true" : "false",
        s_cq_every_min, next_cq_s(s), seq_step_name(s->step), s->them,
        s->tries, s->cfg.repeats, s->last_tx, s->why, s_stopped, s_qsos, qso_log_count(), (unsigned long)s_dial_hz);
    n--;  // the modes: FT8's QSO above, FT4's in "ft4"
    const seq_t *s4 = s_seq4;
    n += snprintf(b + n, cap - n,
        ",\"ft8_on\":%s,\"ft4_on\":%s,\"cq_mode\":\"%s\",\"ft4\":{\"step\":\"%s\",\"them\":\"%s\",\"tries\":%d,"
        "\"repeats\":%d,\"last_tx\":\"%s\",\"why\":\"%s\",\"next_cq\":%lld,\"dial_hz\":%lu}}",
        s_use8 ? "true" : "false", s_use4 ? "true" : "false", CQ_MODE_NAMES[s_cq_mode], seq_step_name(s4->step), s4->them,
        s4->tries, s4->cfg.repeats, s4->last_tx, s4->why, next_cq_s(s4), (unsigned long)ft8_tx_dial_for(FT8_TX_FT4));
    n--;  // reopen the object for the schedule
    n += snprintf(b + n, cap - n,
        ",\"schedule\":{\"on\":%s,\"after_min\":%d,\"before_min\":%d,\"band_now\":\"%s\",\"day_from\":%lld,"
        "\"day_until\":%lld,\"next_switch\":%lld,\"switching\":%s,\"listening_s\":%lld,\"note\":\"%s\"}}",
        s_sched ? "true" : "false", s_after_min, s_before_min, want ? band_name(want) : "",
        (long long)span.day_from, (long long)span.day_until, (long long)span.next_switch,
        s_switching || s_tune_pending ? "true" : "false",
        (long long)(s_hold_until_s > now_s() ? s_hold_until_s - now_s() : 0), s_switch_note);
    n--;  // the answer queue, in order
    n += snprintf(b + n, cap - n, ",\"queue\":[");
    const int64_t now = now_ms();
    for (int i = 0; i < s_qn; i++)
        n += snprintf(b + n, cap - n, "%s{\"call\":\"%s\",\"mode\":\"%s\",\"grid\":\"%s\",\"snr\":%d,\"heard_s\":%lld,\"busy\":%s}",
                      i ? "," : "", s_q[i].call, mode_name(s_q[i].mode), s_q[i].grid, s_q[i].snr,
                      (long long)((now - s_q[i].heard_ms) / 1000), s_q[i].busy_ms > s_q[i].cq_ms ? "true" : "false");
    n += snprintf(b + n, cap - n, "],\"queue_max\":%d,\"listen\":[", ANSWER_Q_MAX);
    for (int i = 0; i < s_ln; i++)
        n += snprintf(b + n, cap - n, "%s{\"call\":\"%s\",\"track\":%u,\"since_s\":%lld}", i ? "," : "", s_listen[i].call,
                      s_listen[i].track, (long long)((now - s_listen[i].since_ms) / 1000));
    n += snprintf(b + n, cap - n, "]}");
    xSemaphoreGive(s_lock);
    esp_err_t r = send_json(req, NULL, b, n);
    free(b);
    return r;
}

// POST /ft8/log {"call","grid","rst_sent","rst_rcvd","start","end","dial_hz","tx_hz"}: a QSO written
// to the log by hand (UTC seconds; the station's call and grid added), as the automation writes one.
static esp_err_t log_post(httpd_req_t *req) {
    char body[320] = { 0 };
    httpd_req_recv(req, body, req->content_len < sizeof(body) - 1 ? req->content_len : sizeof(body) - 1);
    qso_record_t r = { 0 };
    int v, n = 0, digit = 0;
    if (!json_word(body, "call", r.call, sizeof(r.call))) return send_error(req, "400 Bad Request", "call is missing");
    for (char *p = r.call; *p; p++, n++) {
        if (*p >= 'a' && *p <= 'z') *p -= 32;
        if (*p >= '0' && *p <= '9') digit = 1;
        else if (!(*p >= 'A' && *p <= 'Z') && *p != '/') return send_error(req, "400 Bad Request", "call: letters, digits and /");
    }
    if (n < 3 || !digit) return send_error(req, "400 Bad Request", "call: not a callsign");
    json_word(body, "grid", r.grid, sizeof(r.grid));
    for (char *p = r.grid; *p; p++) if (*p >= 'a' && *p <= 'z') *p -= 32;
    char mo[8] = "FT8";
    json_word(body, "mode", mo, sizeof(mo));
    for (char *p = mo; *p; p++) if (*p >= 'a' && *p <= 'z') *p -= 32;
    if (strcmp(mo, "FT8") && strcmp(mo, "FT4")) return send_error(req, "400 Bad Request", "mode: FT8 or FT4");
    strlcpy(r.mode, mo, sizeof(r.mode));
    if (r.grid[0] && strlen(r.grid) != 4) return send_error(req, "400 Bad Request", "grid: 4 characters");
    if (!json_int(body, "rst_sent", &r.rst_sent) || !json_int(body, "rst_rcvd", &r.rst_rcvd) ||
        r.rst_sent < -50 || r.rst_sent > 50 || r.rst_rcvd < -50 || r.rst_rcvd > 50)
        return send_error(req, "400 Bad Request", "rst_sent and rst_rcvd: dB, -50 to 50");
    const int64_t now = now_s();
    if (!json_int(body, "start", &v) || v < 1600000000 || v > now + 3600) return send_error(req, "400 Bad Request", "start: UTC seconds");
    r.start_s = v;
    if (!json_int(body, "end", &v) || v < r.start_s || v > r.start_s + 3600) return send_error(req, "400 Bad Request", "end: UTC seconds, after start");
    r.end_s = v;
    if (!json_int(body, "dial_hz", &v) || v < 1800000 || v > 30000000) return send_error(req, "400 Bad Request", "dial_hz: the FT8 dial in Hz");
    r.dial_hz = (uint32_t)v;
    if (!json_int(body, "tx_hz", &v) || v < 0 || v > 3000) return send_error(req, "400 Bad Request", "tx_hz: the audio Hz");
    r.tx_hz = v;
    ft8_tx_station(r.station, r.my_grid);
    if (!r.station[0]) return send_error(req, "409 Conflict", "set the station call first (POST /ft8/station)");
    if (!qso_log_append(&r)) return send_error(req, "500 Internal Server Error", "not written: see the bridge's log");
    // "replace":true: a correction; the older record of this call and start is voided after it is in
    bool replaced = json_flag(body, "replace") == 1 && qso_log_void(r.call, r.start_s, true);
    ESP_LOGI(TAG, "logged %s by hand%s", r.call, replaced ? ", replacing its record" : "");
    char b[64];
    int k = snprintf(b, sizeof(b), "{\"logged\":\"%s\",\"replaced\":%s,\"count\":%d}", r.call, replaced ? "true" : "false",
                     qso_log_count());
    return send_json(req, NULL, b, k);
}

static esp_err_t auto_post(httpd_req_t *req) {
    char body[256] = { 0 };
    httpd_req_recv(req, body, req->content_len < sizeof(body) - 1 ? req->content_len : sizeof(body) - 1);
    int v;
    bool sched_set = false;
    if (json_flag(body, "schedule") == 1) { s_sched = true; sched_set = true; }
    else if (json_flag(body, "schedule") == 0) { s_sched = false; sched_set = true; }
    if (sched_set) bridge_settings_set_str(NVS_SCHED, s_sched ? "1" : "0");
    if (json_int(body, "cq_every_min", &v)) {
        if (v < 0 || v > 60) return send_error(req, "400 Bad Request", "cq_every_min is 0-60");
        s_cq_every_min = v;
        char sv[8]; snprintf(sv, sizeof(sv), "%d", v); bridge_settings_set_str(NVS_CQ_EVERY, sv);
        xSemaphoreTake(s_lock, portMAX_DELAY);
        s_seq->cfg.cq_every_s = v * 60;  // a running session follows at once
        s_seq4->cfg.cq_every_s = v * 60;
        xSemaphoreGive(s_lock);
    }
    if (json_int(body, "after_min", &v) && v >= -120 && v <= 240) {
        s_after_min = v;
        char sv[8]; snprintf(sv, sizeof(sv), "%d", v); bridge_settings_set_str(NVS_AFTER, sv);
    }
    if (json_int(body, "before_min", &v) && v >= -120 && v <= 240) {
        s_before_min = v;
        char sv[8]; snprintf(sv, sizeof(sv), "%d", v); bridge_settings_set_str(NVS_BEFORE, sv);
    }
    char them[12];
    if (json_word(body, "answer", them, sizeof(them))) {
        // A CQ picked by hand: our call in the next slot of the other parity, or in line (the queue).
        if (!s_on) return send_error(req, "409 Conflict", "automation is off: answer from the transmit panel");
        for (char *p = them; *p; p++) if (*p >= 'a' && *p <= 'z') *p -= 32;
        char grid[8] = "";
        json_word(body, "grid", grid, sizeof(grid));
        for (char *p = grid; *p; p++) if (*p >= 'a' && *p <= 'z') *p -= 32;
        grid[4] = '\0';
        char mw[8] = "ft8";
        json_word(body, "mode", mw, sizeof(mw));
        const int mode = !strcmp(mw, "ft4") || !strcmp(mw, "FT4") ? FT8_TX_FT4 : FT8_TX_FT8;
        if (!seq_is_any_call(them))
            return send_error(req, "400 Bad Request", seq_is_long_call(them) ? "not decoded as a callsign lately (a free text's word?)" : "not a callsign");
        if (!(mode == FT8_TX_FT4 ? s_use4 : s_use8)) return send_error(req, "409 Conflict", "that mode is not on in this session");
        int cq_window = 0, snr = -10;
        int64_t cq_ms = 0;
        const char *wm = strstr(body, "\"window_ms\"");
        if (wm && (wm = strchr(wm, ':'))) cq_ms = strtoll(wm + 1, NULL, 10);   // FT4's slots start on half seconds
        else if (json_int(body, "window", &cq_window)) cq_ms = (int64_t)cq_window * 1000;
        json_int(body, "snr", &snr);
        const int64_t slot = mode == FT8_TX_FT4 ? 7500 : 15000;
        if (cq_ms <= 0 || cq_ms % slot) return send_error(req, "400 Bad Request", "send the CQ's slot: window (UTC s) or window_ms");
        int trk = 0;
        json_int(body, "track", &trk);   // the track the CQ was heard on: the QSO goes out there
        answer_t a = { .mode = mode, .snr = snr, .cq_ms = cq_ms, .heard_ms = now_ms(), .track = (uint16_t)(trk > 0 ? trk : 0) };
        strlcpy(a.call, them, sizeof(a.call));
        strlcpy(a.grid, grid, sizeof(a.grid));
        xSemaphoreTake(s_lock, portMAX_DELAY);
        const bool in_qso = (seq_busy(s_seq) && !strcmp(s_seq->them, them)) || (seq_busy(s_seq4) && !strcmp(s_seq4->them, them));
        const bool idle = !seq_busy(s_seq) && !seq_busy(s_seq4) && s_qn == 0;
        xSemaphoreGive(s_lock);
        if (in_qso) return send_error(req, "409 Conflict", "a QSO with that station is running");
        if (idle && !s_switching && !s_tune_pending && !ft8_tx_busy()) {
            bool passing;
            const char *why = start_answer(&a, &passing, false);
            if (!why) return auto_get(req);
            if (!passing) return send_error(req, "409 Conflict", why);
        }
        // something in the way: in line, answered when the station goes idle
        xSemaphoreTake(s_lock, portMAX_DELAY);
        const int place = q_add(&a);
        xSemaphoreGive(s_lock);
        if (!place) return send_error(req, "409 Conflict", "the queue is full (8): remove one first");
        ESP_LOGI(TAG, "queue: %s on %s, %d in line", them, mode_name(mode), place);
        q_prepare();
        return auto_get(req);
    }
    if (json_word(body, "listen", them, sizeof(them))) {
        // {"listen":"CALL","track":N}: its next CQ answered at once (on any track, or only on track N)
        if (!s_on) return send_error(req, "409 Conflict", "automation is off: it answers the CQ");
        for (char *p = them; *p; p++) if (*p >= 'a' && *p <= 'z') *p -= 32;
        if (!seq_is_call(them) && !seq_is_long_call(them)) return send_error(req, "400 Bad Request", "not a callsign");
        int trk = 0;
        json_int(body, "track", &trk);
        track_t t;
        if (trk > 0 && (!tracks_find((uint16_t)trk, &t) || (strcmp(t.type, "ft8") && strcmp(t.type, "ft4"))))
            return send_error(req, "400 Bad Request", "not an FT8 or FT4 track");
        xSemaphoreTake(s_lock, portMAX_DELAY);
        int i = 0;
        while (i < s_ln && strcmp(s_listen[i].call, them)) i++;
        bool full = i == s_ln && s_ln >= LISTEN_MAX;
        if (!full) {
            if (i == s_ln) s_ln++;
            strlcpy(s_listen[i].call, them, sizeof(s_listen[i].call));
            s_listen[i].track = (uint16_t)(trk > 0 ? trk : 0);
            s_listen[i].since_ms = now_ms();
        }
        xSemaphoreGive(s_lock);
        if (full) return send_error(req, "409 Conflict", "listening for 8 stations already: drop one first");
        ESP_LOGI(TAG, "listen: %s's next CQ%s", them, trk > 0 ? " on its track" : "");
        q_prepare();   // its reply into a TX slot ahead
        return auto_get(req);
    }
    if (json_word(body, "unlisten", them, sizeof(them))) {
        // {"unlisten":"CALL"}, {"unlisten":"*"} all
        for (char *p = them; *p; p++) if (*p >= 'a' && *p <= 'z') *p -= 32;
        xSemaphoreTake(s_lock, portMAX_DELAY);
        if (!strcmp(them, "*")) s_ln = 0;
        for (int i = s_ln - 1; i >= 0; i--)
            if (!strcmp(s_listen[i].call, them)) { memmove(&s_listen[i], &s_listen[i + 1], (size_t)(s_ln - i - 1) * sizeof(*s_listen)); s_ln--; }
        xSemaphoreGive(s_lock);
        return auto_get(req);
    }
    if (json_word(body, "unqueue", them, sizeof(them))) {
        // {"unqueue":"CALL"} out of the line (both modes), {"unqueue":"*"} all
        for (char *p = them; *p; p++) if (*p >= 'a' && *p <= 'z') *p -= 32;
        xSemaphoreTake(s_lock, portMAX_DELAY);
        if (!strcmp(them, "*")) s_qn = 0;
        for (int i = s_qn - 1; i >= 0; i--) if (!strcmp(s_q[i].call, them)) q_remove(i);
        xSemaphoreGive(s_lock);
        return auto_get(req);
    }
    // A running session's Hz, CQ half and dry, at once (with "on" they are the start's): the
    // transmission waiting for its window follows too, unless it is too close to it
    if (s_on && json_flag(body, "on") == -1) {
        char cq[8];
        int f8 = json_flag(body, "ft8"), f4 = json_flag(body, "ft4");
        if (f8 != -1 || f4 != -1) {
            bool u8 = f8 == -1 ? s_use8 : f8 == 1, u4 = f4 == -1 ? s_use4 : f4 == 1;
            if (!u8 && !u4) return send_error(req, "409 Conflict", "one mode at least: or switch automation off");
            if (u4 && !s_use4 && !ft4_rx_is_on()) return send_error(req, "409 Conflict", "FT4: the FT4 receiver is off (POST /ft4)");
            xSemaphoreTake(s_lock, portMAX_DELAY);
            if (!u8 && s_use8) { seq_reset(s_seq); q_drop_mode(FT8_TX_FT8); }    // its QSO and queue are dropped
            if (!u4 && s_use4) { seq_reset(s_seq4); q_drop_mode(FT8_TX_FT4); }
            s_use8 = u8;
            s_use4 = u4;
            xSemaphoreGive(s_lock);
        }
        if (json_word(body, "cq_mode", cq, sizeof(cq))) {
            for (int i = 0; i < 3; i++) if (!strcmp(cq, CQ_MODE_NAMES[i])) s_cq_mode = i;
        }
        if (json_int(body, "tx_hz", &v)) {
            if (v < 200 || v > 2900) return send_error(req, "400 Bad Request", "tx_hz is 200-2900");
            xSemaphoreTake(s_lock, portMAX_DELAY);
            s_tx_hz = v;
            xSemaphoreGive(s_lock);
            if (ft8_tx_busy() && !ft8_tx_update(v, -1)) ESP_LOGI(TAG, "the waiting transmission moved to %d Hz", v);
            q_prepare();   // the replies in line at the new Hz
        }
        if (json_word(body, "cq", cq, sizeof(cq))) {
            xSemaphoreTake(s_lock, portMAX_DELAY);
            s_cq_even = strcmp(cq, "odd") != 0;
            s_seq->cfg.cq_even = s_cq_even;
            s_seq4->cfg.cq_even = s_cq_even;
            xSemaphoreGive(s_lock);
        }
        int d = json_flag(body, "dry");
        if (d != -1 && (d == 1) != s_dry) {
            // a transmission waiting: it follows, or this waits for it; keyed: after it
            if (ft8_tx_busy()) {
                const char *why = ft8_tx_update(-1, d);
                if (why) return send_error(req, "409 Conflict", why);
            }
            if (d == 1 && !ft8_tx_set_diag(true)) return send_error(req, "409 Conflict", "the radio did not confirm diagnostic mode (DG1)");
            if (d == 0 && !ft8_tx_set_diag(false)) return send_error(req, "409 Conflict", "the radio did not leave diagnostic mode (DG0)");
            xSemaphoreTake(s_lock, portMAX_DELAY);
            s_dry = d == 1;
            s_held_diag = s_dry;
            if (!s_dry && s_sched) s_tune_pending = true;  // on air with the schedule: TUNE and the TX level first
            xSemaphoreGive(s_lock);
            ESP_LOGI(TAG, "now %s", s_dry ? "dry" : "on air");
        }
        return auto_get(req);
    }
    if (json_flag(body, "on") == 0) {
        stop("stopped by hand");
        return auto_get(req);
    }
    if (json_flag(body, "on") != 1) return auto_get(req);
    if (s_on) return send_error(req, "409 Conflict", "already on");

    char w[12];
    seq_mode_t mode = SEQ_RUN;
    if (json_word(body, "mode", w, sizeof(w)) && strcmp(w, "run"))
        return send_error(req, "400 Bad Request", "mode: run only (the bridge never answers a CQ by itself)");
    int hz = s_tx_hz;
    if (json_int(body, "tx_hz", &v)) {
        if (v < 200 || v > 2900) return send_error(req, "400 Bad Request", "tx_hz is 200-2900");
        hz = v;
    }
    bool cq_even = s_cq_even;
    if (json_word(body, "cq", w, sizeof(w))) cq_even = strcmp(w, "odd") != 0;
    bool dry = json_flag(body, "dry") != 0;  // dry unless asked otherwise
    // the modes: FT8 unless asked otherwise, FT4 when asked; CQ in FT8, FT4 or both taking turns
    s_use8 = json_flag(body, "ft8") != 0;
    s_use4 = json_flag(body, "ft4") == 1;
    s_cq_mode = s_use8 ? CQ_FT8 : CQ_FT4;
    if (json_word(body, "cq_mode", w, sizeof(w)))
        for (int i = 0; i < 3; i++) if (!strcmp(w, CQ_MODE_NAMES[i])) s_cq_mode = i;
    if (s_cq_mode == CQ_FT4 && !s_use4) s_cq_mode = CQ_FT8;
    if (s_cq_mode == CQ_FT8 && !s_use8) s_cq_mode = CQ_FT4;
    s_cq_turn = s_cq_mode == CQ_FT4 ? FT8_TX_FT4 : FT8_TX_FT8;

    cat_bridge_write((const uint8_t *)"FA;MD;", 6);  // the dial and mode, fresh
    vTaskDelay(pdMS_TO_TICKS(300));
    const char *why = start_refused();
    if (why) return send_error(req, "409 Conflict", why);
    if (dry && !ft8_tx_set_diag(true)) return send_error(req, "409 Conflict", "the radio did not confirm diagnostic mode (DG1)");

    seq_cfg_t cfg = { .mode = mode, .cq_even = cq_even, .repeats = 6, .rework_s = 1800, .cq_pause_after = 12, .cq_pause_s = 300,
                      .cq_every_s = s_cq_every_min * 60 };
    ft8_tx_station(cfg.call, cfg.grid);
    seq_cfg_t cfg4 = cfg;
    cfg4.slot_ms = 7500;
    cfg4.lead = 3;
    cfg4.repeats = 8;  // answered three slots on, a step goes twice per answer it waits for
    xSemaphoreTake(s_lock, portMAX_DELAY);
    seq_init(s_seq, &cfg);
    seq_init(s_seq4, &cfg4);
    s_mode = mode;
    s_tx_hz = hz;
    s_cq_even = cq_even;
    s_dry = dry;
    s_held_diag = dry;
    s_dial_hz = dial();
    s_qsos = 0;
    s_stopped[0] = '\0';
    s_hold_until_s = 0;
    s_switch_note[0] = '\0';
    s_tune_pending = s_sched;  // with the schedule: the full tuning first, on the band it wants
    s_on = true;
    xSemaphoreGive(s_lock);
    ft8_rx_set_end_s(EARLY_DECODE_S);
    ESP_LOGI(TAG, "on: %s%s%s%s at %d Hz, CQ %s in %s, on %lu Hz", dry ? "dry " : "", MODE_NAMES[mode], s_use8 ? " FT8" : "",
             s_use4 ? " FT4" : "", hz, cq_even ? "even" : "odd", CQ_MODE_NAMES[s_cq_mode], (unsigned long)s_dial_hz);
    return auto_get(req);
}

void ft8_auto_start(void) {
    s_lock = xSemaphoreCreateMutex();
    s_seq = heap_caps_calloc(1, sizeof(*s_seq), MALLOC_CAP_SPIRAM);
    s_msgs = heap_caps_calloc(FT8_RX_CB_MSGS, sizeof(*s_msgs), MALLOC_CAP_SPIRAM);
    s_seq4 = heap_caps_calloc(1, sizeof(*s_seq4), MALLOC_CAP_SPIRAM);
    s_msgs4 = heap_caps_calloc(FT4_RX_CB_MSGS, sizeof(*s_msgs4), MALLOC_CAP_SPIRAM);
    s_late = heap_caps_calloc(2, sizeof(*s_late), MALLOC_CAP_SPIRAM);
    if (!s_lock || !s_seq || !s_msgs || !s_seq4 || !s_msgs4 || !s_late) { ESP_LOGE(TAG, "out of memory: automatic QSOs disabled"); return; }
    char sv[8];
    if (bridge_settings_get_str(NVS_SCHED, sv, sizeof(sv))) s_sched = sv[0] == '1';
    if (bridge_settings_get_str(NVS_CQ_EVERY, sv, sizeof(sv)) && atoi(sv) >= 0 && atoi(sv) <= 60) s_cq_every_min = atoi(sv);
    if (bridge_settings_get_str(NVS_AFTER, sv, sizeof(sv))) s_after_min = atoi(sv);
    if (bridge_settings_get_str(NVS_BEFORE, sv, sizeof(sv))) s_before_min = atoi(sv);
    seq_set_known(call_known);
    ft8_rx_add_window_cb(on_window);
    ft4_rx_set_slot_cb(on_slot4);
    ft8_rx_set_extra_cb(on_extra);
    if (task_create_caps(sched_task, "ft8_sched", 6144, NULL, 3, &s_sched_task, 0, MALLOC_CAP_SPIRAM) != pdPASS)
        ESP_LOGE(TAG, "no band schedule task");
    httpd_handle_t server = ws_server_get_httpd();
    httpd_uri_t get = { .uri = "/ft8/auto", .method = HTTP_GET, .handler = auto_get };
    httpd_uri_t post = { .uri = "/ft8/auto", .method = HTTP_POST, .handler = auto_post };
    httpd_uri_t logp = { .uri = "/ft8/log", .method = HTTP_POST, .handler = log_post };
    if (ws_server_register_on(server, &logp) != ESP_OK) ESP_LOGE(TAG, "could not register POST /ft8/log");
    if (ws_server_register_on(server, &get) != ESP_OK || ws_server_register_on(server, &post) != ESP_OK)
        ESP_LOGE(TAG, "could not register /ft8/auto");
}

int ft8_auto_tx_hz(void) { return s_tx_hz; }
