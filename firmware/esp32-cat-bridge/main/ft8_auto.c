#include "ft8_auto.h"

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
#include "ft8_rx.h"
#include "ft8_seq.h"
#include "ft8_tx.h"
#include "psk_report.h"
#include "qso_log.h"
#include "time_sync.h"
#include "tx_control.h"
#include "ws_server.h"
#include "json_flag.h"

static const char *TAG = "ft8_auto";

#define EARLY_DECODE_S 14.0f
#define DAY_HZ         21074000   // 15 m
#define NIGHT_HZ       7074000    // 40 m
#define TUNE_MS        5000       // as the web app's TUNE
#define LISTEN_S       30         // after a band change: two windows before sending
#define QSO_WAIT_S     120        // a band change waits this long for a QSO in progress
#define QUIET_S        600        // nothing decoded this long: listen, don't call
#define NVS_SCHED      "ft8_sched"     // "1"/"0"
#define NVS_CQ_EVERY   "ft8_cq_every"  // minutes between CQs
#define NVS_AFTER      "ft8_after"     // minutes after sunrise
#define NVS_BEFORE     "ft8_before"    // minutes before sunset

static const char *const MODE_NAMES[] = { "run", "pounce", "alternate" };

static SemaphoreHandle_t s_lock;
static seq_t *s_seq;          // PSRAM
static seq_msg_t *s_msgs;     // PSRAM, FT8_RX_CB_MSGS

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
    xSemaphoreGive(s_lock);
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

static void on_window(const ft8_rx_window_t *w) {
    // channel 1's spots; never the bridge's own TX (the loop), never a hint match (not decoded on its own)
    for (int i = 0; i < w->n && !w->loop; i++)
        if (!w->msgs[i].hint) psk_report_offer(0, w->msgs[i].text, w->msgs[i].hz, w->msgs[i].snr, w->utc_s);
    if (w->late) {
        if (w->loop || !s_late) return;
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
    if (!s_on || w->loop) return;  // a loop window is our own transmission
    if (s_switching || s_tune_pending || now_s() < s_hold_until_s) return;  // a band change, or just after
    if (dial() != s_dial_hz) { stop("the dial changed at the radio"); return; }
    if (ft8_tx_busy()) return;
    if (!s_dry && (w->utc_s + 15) * 1000 - ft8_tx_last_rf_ms() < FT8_TX_MIN_GAP_MS) {
        // Never two consecutive windows (a guard: FT8's own cadence keeps to it).
        xSemaphoreTake(s_lock, portMAX_DELAY);
        strlcpy(s_seq->why, "waiting: no consecutive TX", sizeof(s_seq->why));
        xSemaphoreGive(s_lock);
        return;
    }
    if (s_sched && !s_dry) {
        int64_t last = ft8_rx_last_decoded_utc_s();
        if (!last || now_s() - last > QUIET_S) {  // the band is closed: wait for it, or for the switch
            xSemaphoreTake(s_lock, portMAX_DELAY);
            strlcpy(s_seq->why, "band quiet: listening", sizeof(s_seq->why));
            xSemaphoreGive(s_lock);
            return;
        }
    }
    for (int i = 0; i < w->n; i++) {
        strlcpy(s_msgs[i].text, w->msgs[i].text, sizeof(s_msgs[i].text));
        s_msgs[i].dt = w->msgs[i].dt;
        s_msgs[i].hz = w->msgs[i].hz;
        s_msgs[i].snr = w->msgs[i].snr;
    }
    int n = w->n;
    char tx[36];
    seq_qso_t q;
    bool logged;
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
    bool send = seq_on_window(s_seq, w->utc_s, s_msgs, n, tx, &q, &logged);
    xSemaphoreGive(s_lock);
    if (logged && !s_dry) {
        qso_record_t r = { 0 };
        strlcpy(r.call, q.call, sizeof(r.call));
        strlcpy(r.grid, q.grid, sizeof(r.grid));
        r.rst_sent = q.rst_sent;
        r.rst_rcvd = q.rst_rcvd;
        r.start_s = q.start_s;
        r.end_s = q.end_s;
        r.dial_hz = ft8_tx_dial_for_tx();  // the dial it transmits on (split: not the receive dial)
        r.tx_hz = s_tx_hz;
        ft8_tx_station(r.station, r.my_grid);
        if (qso_log_append(&r)) s_qsos++;
    }
    if (!send) return;
    const char *why = ft8_tx_send(tx, s_tx_hz, (w->utc_s + 15) * 1000, s_dry, false);
    if (why && ft8_tx_refusal_passing(why)) {
        // A passing condition: this one is skipped, the next step or CQ tries again.
        xSemaphoreTake(s_lock, portMAX_DELAY);
        snprintf(s_seq->why, sizeof(s_seq->why), "skipped: %.38s", why);
        if (!strncmp(tx, "CQ ", 3)) s_seq->last_cq_s = 0;  // a skipped CQ goes at the next window of my half
        xSemaphoreGive(s_lock);
        ESP_LOGW(TAG, "skipped \"%s\": %s", tx, why);
    } else if (why) {
        char b[96];
        snprintf(b, sizeof(b), "a transmission was refused: %s", why);
        stop(b);
    }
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
        while (s_on && now_s() * 1000 - ft8_tx_last_rf_ms() < FT8_TX_MIN_GAP_MS + 1000) vTaskDelay(pdMS_TO_TICKS(1000));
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
        bool in_qso = s_seq->them[0] != '\0';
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
    if (!ft8_tx_dial_for_tx()) return "the dial must be on 7.074 or 21.074 MHz, or the FPGA FT8 channel there (split)";
    if (ft8_tx_radio_mode() != 2) return "the radio must be in USB";
    if (ft8_tx_busy()) return "a transmission is in progress";
    return NULL;
}

bool ft8_auto_line(char *out, size_t cap) {
    if (!s_lock) return false;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    bool on = s_on;
    if (on) {
        const seq_t *s = s_seq;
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

static esp_err_t auto_get(httpd_req_t *req) {
    char b[1024];
    band_span_t span = { 0 };
    uint32_t want = wanted_band(&span);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    const seq_t *s = s_seq;
    int n = snprintf(b, sizeof(b),
        "{\"on\":%s,\"dry\":%s,\"mode\":\"%s\",\"tx_hz\":%d,\"cq_even\":%s,\"cq_every_min\":%d,\"next_cq\":%lld,"
        "\"step\":\"%s\",\"them\":\"%s\",\"tries\":%d,\"repeats\":%d,\"last_tx\":\"%s\",\"why\":\"%s\","
        "\"stopped_because\":\"%s\",\"qsos\":%d,\"log_count\":%d,\"dial_hz\":%lu}",
        s_on ? "true" : "false", s_dry ? "true" : "false", MODE_NAMES[s_mode], s_tx_hz, s_cq_even ? "true" : "false",
        s_cq_every_min, (long long)(s->last_cq_s && s->cfg.cq_every_s ? s->last_cq_s + s->cfg.cq_every_s : 0), seq_step_name(s->step), s->them,
        s->tries, s->cfg.repeats, s->last_tx, s->why, s_stopped, s_qsos, qso_log_count(), (unsigned long)s_dial_hz);
    n--;  // reopen the object for the schedule
    n += snprintf(b + n, sizeof(b) - n,
        ",\"schedule\":{\"on\":%s,\"after_min\":%d,\"before_min\":%d,\"band_now\":\"%s\",\"day_from\":%lld,"
        "\"day_until\":%lld,\"next_switch\":%lld,\"switching\":%s,\"listening_s\":%lld,\"note\":\"%s\"}}",
        s_sched ? "true" : "false", s_after_min, s_before_min, want ? band_name(want) : "",
        (long long)span.day_from, (long long)span.day_until, (long long)span.next_switch,
        s_switching || s_tune_pending ? "true" : "false",
        (long long)(s_hold_until_s > now_s() ? s_hold_until_s - now_s() : 0), s_switch_note);
    xSemaphoreGive(s_lock);
    return send_json(req, NULL, b, n);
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
    ESP_LOGI(TAG, "logged %s by hand", r.call);
    char b[48];
    int k = snprintf(b, sizeof(b), "{\"logged\":\"%s\",\"count\":%d}", r.call, qso_log_count());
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
        // A CQ picked by hand: our call in the next window of the other half of the minute.
        if (!s_on) return send_error(req, "409 Conflict", "automation is off: answer from the transmit panel");
        if (s_switching || s_tune_pending) return send_error(req, "409 Conflict", "changing band: try again shortly");
        if (ft8_tx_busy()) return send_error(req, "409 Conflict", "a transmission is in progress: try again after it");
        for (char *p = them; *p; p++) if (*p >= 'a' && *p <= 'z') *p -= 32;
        char grid[8] = "";
        json_word(body, "grid", grid, sizeof(grid));
        for (char *p = grid; *p; p++) if (*p >= 'a' && *p <= 'z') *p -= 32;
        grid[4] = '\0';
        int cq_window = 0, snr = -10;
        json_int(body, "window", &cq_window);
        json_int(body, "snr", &snr);
        if (cq_window <= 0) return send_error(req, "400 Bad Request", "send the CQ's window (UTC seconds)");
        int64_t w = (now_s() * 1000 + 1200) / 15000 * 15 + 15;  // the first window far enough ahead
        if ((w / 15) % 2 == ((int64_t)cq_window / 15) % 2) w += 15;  // the other half of the minute
        char tx[36];
        xSemaphoreTake(s_lock, portMAX_DELAY);
        bool ok = seq_answer(s_seq, them, grid, snr, w, tx);
        xSemaphoreGive(s_lock);
        if (!ok) return send_error(req, "409 Conflict", "a QSO is in progress: it finishes first");
        const char *why = ft8_tx_send(tx, s_tx_hz, w * 1000, s_dry, false);
        if (why) {
            xSemaphoreTake(s_lock, portMAX_DELAY);
            seq_reset(s_seq);
            xSemaphoreGive(s_lock);
            return send_error(req, "409 Conflict", why);
        }
        ESP_LOGI(TAG, "answering %s by hand at %lld", them, (long long)w);
        return auto_get(req);
    }
    // A running session's Hz, CQ half and dry, at once (with "on" they are the start's): the
    // transmission waiting for its window follows too, unless it is too close to it
    if (s_on && json_flag(body, "on") == -1) {
        char cq[8];
        if (json_int(body, "tx_hz", &v)) {
            if (v < 200 || v > 2900) return send_error(req, "400 Bad Request", "tx_hz is 200-2900");
            xSemaphoreTake(s_lock, portMAX_DELAY);
            s_tx_hz = v;
            xSemaphoreGive(s_lock);
            if (ft8_tx_busy() && !ft8_tx_update(v, -1)) ESP_LOGI(TAG, "the waiting transmission moved to %d Hz", v);
        }
        if (json_word(body, "cq", cq, sizeof(cq))) {
            xSemaphoreTake(s_lock, portMAX_DELAY);
            s_cq_even = strcmp(cq, "odd") != 0;
            s_seq->cfg.cq_even = s_cq_even;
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

    cat_bridge_write((const uint8_t *)"FA;MD;", 6);  // the dial and mode, fresh
    vTaskDelay(pdMS_TO_TICKS(300));
    const char *why = start_refused();
    if (why) return send_error(req, "409 Conflict", why);
    if (dry && !ft8_tx_set_diag(true)) return send_error(req, "409 Conflict", "the radio did not confirm diagnostic mode (DG1)");

    seq_cfg_t cfg = { .mode = mode, .cq_even = cq_even, .repeats = 6, .rework_s = 1800, .cq_pause_after = 12, .cq_pause_s = 300,
                      .cq_every_s = s_cq_every_min * 60 };
    ft8_tx_station(cfg.call, cfg.grid);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    seq_init(s_seq, &cfg);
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
    ESP_LOGI(TAG, "on: %s%s at %d Hz, CQ %s, on %lu Hz", dry ? "dry " : "", MODE_NAMES[mode], hz, cq_even ? "even" : "odd",
             (unsigned long)s_dial_hz);
    return auto_get(req);
}

void ft8_auto_start(void) {
    s_lock = xSemaphoreCreateMutex();
    s_seq = heap_caps_calloc(1, sizeof(*s_seq), MALLOC_CAP_SPIRAM);
    s_msgs = heap_caps_calloc(FT8_RX_CB_MSGS, sizeof(*s_msgs), MALLOC_CAP_SPIRAM);
    s_late = heap_caps_calloc(2, sizeof(*s_late), MALLOC_CAP_SPIRAM);
    if (!s_lock || !s_seq || !s_msgs || !s_late) { ESP_LOGE(TAG, "out of memory: automatic QSOs disabled"); return; }
    char sv[8];
    if (bridge_settings_get_str(NVS_SCHED, sv, sizeof(sv))) s_sched = sv[0] == '1';
    if (bridge_settings_get_str(NVS_CQ_EVERY, sv, sizeof(sv)) && atoi(sv) >= 0 && atoi(sv) <= 60) s_cq_every_min = atoi(sv);
    if (bridge_settings_get_str(NVS_AFTER, sv, sizeof(sv))) s_after_min = atoi(sv);
    if (bridge_settings_get_str(NVS_BEFORE, sv, sizeof(sv))) s_before_min = atoi(sv);
    ft8_rx_add_window_cb(on_window);
    if (xTaskCreatePinnedToCoreWithCaps(sched_task, "ft8_sched", 6144, NULL, 3, &s_sched_task, 0, MALLOC_CAP_SPIRAM) != pdPASS)
        ESP_LOGE(TAG, "no band schedule task");
    httpd_handle_t server = ws_server_get_httpd();
    httpd_uri_t get = { .uri = "/ft8/auto", .method = HTTP_GET, .handler = auto_get };
    httpd_uri_t post = { .uri = "/ft8/auto", .method = HTTP_POST, .handler = auto_post };
    httpd_uri_t logp = { .uri = "/ft8/log", .method = HTTP_POST, .handler = log_post };
    if (httpd_register_uri_handler(server, &logp) != ESP_OK) ESP_LOGE(TAG, "could not register POST /ft8/log");
    if (httpd_register_uri_handler(server, &get) != ESP_OK || httpd_register_uri_handler(server, &post) != ESP_OK)
        ESP_LOGE(TAG, "could not register /ft8/auto");
}

int ft8_auto_tx_hz(void) { return s_tx_hz; }
