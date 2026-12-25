// The FT4 receiver: see ft4_rx.h.
#include "ft4_rx.h"
#include "task_util.h"

#include <math.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include <sys/time.h>

#include "bridge_settings.h"
#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "fpga_demod.h"
#include "fpga_ft8.h"
#include "fpga_ldpc.h"
#include "fpga_track.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "ft4_deep.h"
#include "ft8_rx.h"
#include "psk_report.h"
#include "time_sync.h"
#include "ws_server.h"

#include <ft8/message.h>

static const char *TAG = "ft4_rx";

#define SLOT_MS    7500
#define NCH        3          // the ft8 design's FT8 channels; FT4 on 1 and 2 (channels 2 and 3)
#define KEEP       6          // slots a channel GET /ft8/decodes reports (45 s)
#define MAX_MSG    40
#define MAX_RES    64
#define HASH_SIZE  256
#define AFTER_MS   250        // a slot is read this long after its end (the FPGA's filters' delay is less)
#define NVS_ON     "ft4_on"
#define NVS_DEEP   "ft4_deep"
#define NVS_BUDGET "ft4_budget"
#define TASK_STACK (16 * 1024)

typedef struct {
    float dt, hz;
    int16_t score;
    int8_t snr;
    uint8_t how;              // ft4d_how_t
    char text[36];
} msg_t;

typedef struct {
    int64_t start_ms;         // the slot's UTC start
    uint32_t dial;            // RF Hz: audio 0 of its messages
    uint16_t track;
    bool pending;             // the quick decode's, the deep pass still running
    int candidates, n;
    msg_t msgs[MAX_MSG];
} win_t;

typedef struct {
    win_t w[NCH][KEEP];       // rings, s_head newest
    struct { char callsign[12]; uint32_t hash; } calls[HASH_SIZE];
    ft4d_result_t res[MAX_RES];
} mem_t;

static mem_t *s_m;            // PSRAM
static SemaphoreHandle_t s_lock;   // s_m->w, s_head, s_count, the stats
static int s_head[NCH], s_count[NCH];
static atomic_bool s_on = true, s_deep = true, s_keep;
static atomic_int s_budget_ms = 2500;
static atomic_bool s_ready;   // started (ft4_rx_need): the locks, s_m, the task, the endpoints
EXT_RAM_BSS_ATTR static struct {
    uint32_t slots, decoded, quick, bp, osd, ap, no_design, no_mark, read, memory, wait_max;
    struct { int ch; int64_t utc_ms; uint32_t read_ms, wait_ms; float quick_ms, deep_ms; int cands, tried, cut, decoded; float after_s; } last;
} s_st;

// the last slot's samples for GET /ft4/iq (keep_iq): 24-bit I, Q
static SemaphoreHandle_t s_iq_mu;
static uint8_t *s_iq;
static int64_t s_iq_ms;
static int s_iq_ch = -1;

// ── the callsign hashes (ft8_rx.c's, a table of its own: this task only) ──
static void hash_add(const char *callsign, uint32_t hash) {
    int i = (((hash >> 12) & 0x3FFu) * 23) % HASH_SIZE;
    for (int n = 0; n < HASH_SIZE && s_m->calls[i].callsign[0]; n++, i = (i + 1) % HASH_SIZE) {
        if ((s_m->calls[i].hash & 0x3FFFFFu) == hash && !strcmp(s_m->calls[i].callsign, callsign)) {
            s_m->calls[i].hash &= 0x3FFFFFu;
            return;
        }
    }
    if (s_m->calls[i].callsign[0]) return;
    strncpy(s_m->calls[i].callsign, callsign, 11);
    s_m->calls[i].callsign[11] = '\0';
    s_m->calls[i].hash = hash;
}

static bool hash_lookup(ftx_callsign_hash_type_t type, uint32_t hash, char *callsign) {
    uint8_t shift = type == FTX_CALLSIGN_HASH_10_BITS ? 12 : type == FTX_CALLSIGN_HASH_12_BITS ? 10 : 0;
    int i = (((hash >> (12 - shift)) & 0x3FFu) * 23) % HASH_SIZE;
    for (int n = 0; n < HASH_SIZE && s_m->calls[i].callsign[0]; n++, i = (i + 1) % HASH_SIZE) {
        if (((s_m->calls[i].hash & 0x3FFFFFu) >> shift) == hash) {
            strcpy(callsign, s_m->calls[i].callsign);
            return true;
        }
    }
    callsign[0] = '\0';
    return false;
}

static void hash_age(void) {
    for (int i = 0; i < HASH_SIZE; i++) {
        if (!s_m->calls[i].callsign[0]) continue;
        uint8_t age = (uint8_t)(s_m->calls[i].hash >> 24);
        if (age > 10) s_m->calls[i].callsign[0] = '\0';
        else s_m->calls[i].hash = ((uint32_t)(age + 1) << 24) | (s_m->calls[i].hash & 0x3FFFFFu);
    }
}

static ftx_callsign_hash_interface_t s_hash_if = { .lookup_hash = hash_lookup, .save_hash = hash_add };

// The calls the automation keeps (ft8_rx_keep_call), saved again after each aging.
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

bool ft4_rx_call_known(const char *call) {
    if (!s_m || !call[0]) return false;
    for (int i = 0; i < HASH_SIZE; i++)
        if (s_m->calls[i].callsign[0] && !strcmp(s_m->calls[i].callsign, call)) return true;
    return false;
}

// ── decoding ──
static int64_t utc_ms(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (int64_t)tv.tv_sec * 1000 + tv.tv_usec / 1000;
}

static int64_t now_us(void) { return esp_timer_get_time(); }
static int64_t s_last_yield;
// the idle task (the watchdog's) a tick now and then: 10 ms at this build's 100 Hz, so every 200 ms
static void yield(void) {
    int64_t t = esp_timer_get_time();
    if (t - s_last_yield < 200000) return;
    vTaskDelay(1);
    s_last_yield = esp_timer_get_time();
}

typedef struct { int ch; int64_t start_ms; uint32_t dial; uint16_t track; int cands; bool deep; const ft4d_stats_t *st;
                 int led; } slot_ctx_t;   // led: the FPGA's LED wave marked 0 for the quick decode, 1 the deep pass, -1 none

static void led_mark(slot_ctx_t *c, int what) {
    if (c->led >= 0) fpga_ft8_leds_busy(c->led, -1);
    c->led = what;
    if (what >= 0) fpga_ft8_leds_busy(what, 1);
}

// the results into the channel's newest slot (a new one on the quick decode, replaced by the final)
static _Atomic int64_t s_last_decoded_s;
static void (*s_slot_cb)(const ft4_rx_slot_t *slot);
int64_t ft4_rx_last_decoded_utc_s(void) { return atomic_load(&s_last_decoded_s); }
void ft4_rx_set_slot_cb(void (*cb)(const ft4_rx_slot_t *slot)) { s_slot_cb = cb; }

static void publish(const slot_ctx_t *c, const ft4d_result_t *res, int n, bool pending, bool fresh) {
    EXT_RAM_BSS_ATTR static msg_t msgs[MAX_MSG];   // (this task only)
    int k = 0;
    for (int i = 0; i < n && k < MAX_MSG; i++) {
        char text[FTX_MAX_MESSAGE_LENGTH];
        ftx_message_offsets_t offsets;
        if (ftx_message_decode(&res[i].msg, &s_hash_if, text, &offsets) != FTX_MESSAGE_RC_OK) continue;
        msg_t *m = &msgs[k++];
        m->dt = res[i].dt;
        m->hz = res[i].hz;
        m->score = res[i].score;
        m->snr = res[i].snr;
        m->how = res[i].how;
        strncpy(m->text, text, sizeof m->text - 1);
        m->text[sizeof m->text - 1] = '\0';
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (fresh) {
        s_head[c->ch] = (s_head[c->ch] + 1) % KEEP;
        if (s_count[c->ch] < KEEP) s_count[c->ch]++;
    }
    win_t *w = &s_m->w[c->ch][s_head[c->ch]];
    w->start_ms = c->start_ms;
    w->dial = c->dial;
    w->track = c->track;
    w->pending = pending;
    w->candidates = c->cands;
    w->n = k;
    memcpy(w->msgs, msgs, k * sizeof msgs[0]);
    xSemaphoreGive(s_lock);
    if (!pending)
        for (int i = 0; i < k; i++) psk_report_offer_mode(c->ch, true, msgs[i].text, msgs[i].hz, msgs[i].snr, c->start_ms / 1000);
    if (!pending && k) atomic_store(&s_last_decoded_s, c->start_ms / 1000);
    if (!pending && s_slot_cb) {
        EXT_RAM_BSS_ATTR static ft4_rx_slot_t sl;    // (this task only)
        sl.start_ms = c->start_ms;
        sl.ch = c->ch;
        sl.dial = c->dial;
        sl.n = 0;
        for (int i = 0; i < k && sl.n < FT4_RX_CB_MSGS; i++, sl.n++) {
            strlcpy(sl.m[sl.n].text, msgs[i].text, sizeof sl.m[0].text);
            sl.m[sl.n].dt = msgs[i].dt;
            sl.m[sl.n].hz = msgs[i].hz;
            sl.m[sl.n].snr = msgs[i].snr;
        }
        s_slot_cb(&sl);
    }
}

static void on_quick(const ft4d_result_t *res, int n, void *arg) {
    slot_ctx_t *c = arg;
    c->cands = c->st->cands;                 // (the search is done by now)
    led_mark(c, c->deep && fpga_ldpc_present() && fpga_ldpc_use() ? 1 : -1);   // the deep pass: on the FPGA's engines?
    if (c->deep) publish(c, res, n, true, true);
}

static void keep_samples(const ft4d_iq_t *iq, int ch, int64_t start_ms) {
    xSemaphoreTake(s_iq_mu, portMAX_DELAY);
    if (!atomic_load(&s_keep)) { free(s_iq); s_iq = NULL; s_iq_ch = -1; }
    else {
        if (!s_iq) s_iq = heap_caps_malloc((size_t)FT4D_N * 6, MALLOC_CAP_SPIRAM);
        if (s_iq) {
            for (int k = 0; k < FT4D_N; k++) {
                int32_t v[2] = { (int32_t)iq->re[k], (int32_t)iq->im[k] };
                for (int j = 0; j < 2; j++) {
                    uint8_t *p = s_iq + 6 * k + 3 * j;
                    p[0] = (uint8_t)v[j]; p[1] = (uint8_t)(v[j] >> 8); p[2] = (uint8_t)(v[j] >> 16);
                }
            }
            s_iq_ch = ch;
            s_iq_ms = start_ms;
        }
    }
    xSemaphoreGive(s_iq_mu);
}

static void decode_slot(int ch, uint16_t track, uint32_t dial, int64_t start_ms) {
    s_st.slots++;
    const int64_t win15 = start_ms - start_ms % 15000;
    int64_t k0 = fpga_ft8_iq_first(win15);
    if (k0 < 0) { s_st.no_mark++; return; }
    if (start_ms != win15) k0 += FT4D_N;     // the second half of the FT8 window
    const int64_t tw = esp_timer_get_time();
    ft8_rx_big_take();
    const uint32_t wait_ms = (uint32_t)((esp_timer_get_time() - tw) / 1000);
    if (wait_ms > s_st.wait_max) s_st.wait_max = wait_ms;
    ft4d_iq_t iq;
    ftx_waterfall_t wf = { 0 };
    if (!ft4d_input(&iq) || !ft4d_wf_alloc(&wf)) {
        ft4d_wf_free(&wf);
        ft4d_release();
        ft8_rx_big_give();
        s_st.memory++;
        ESP_LOGW(TAG, "no PSRAM for the FT4 decoder");
        return;
    }
    const int64_t tr = esp_timer_get_time();
    // (the samples are older than the 81.9 s the DDR3 keeps only if the FT8 deep pass held us that long)
    const int got = fpga_demod_read_ch(ch, k0, FT4D_N, iq.re, iq.im, 2000);
    const uint32_t read_ms = (uint32_t)((esp_timer_get_time() - tr) / 1000);
    if (got != FT4D_N) {
        ft4d_wf_free(&wf);
        ft4d_release();
        ft8_rx_big_give();
        s_st.read++;
        ESP_LOGW(TAG, "FT8 channel %d: the slot's samples not read", ch + 1);
        return;
    }
    keep_samples(&iq, ch, start_ms);
    ft4d_cfg_t cfg = FT4D_DEFAULT;
    cfg.deep = atomic_load(&s_deep);
    cfg.budget_ms = atomic_load(&s_budget_ms);
    ft4d_now_us = now_us;
    ft4d_yield = yield;
    ft4d_stats_t st;
    slot_ctx_t c = { .ch = ch, .start_ms = start_ms, .dial = dial, .track = track, .deep = cfg.deep, .st = &st, .led = -1 };
    led_mark(&c, 0);
    int n = ft4d_decode(&iq, &wf, &cfg, s_m->res, MAX_RES, &st, on_quick, &c);
    led_mark(&c, -1);
    ft4d_wf_free(&wf);
    ft4d_release();
    ft8_rx_big_give();
    c.cands = st.cands;
    publish(&c, s_m->res, n, false, !cfg.deep);
    if (start_ms != win15) { hash_age(); hash_keep(); }   // once every 15 s, as the FT8 receiver's
    const float after_s = (utc_ms() - (start_ms + SLOT_MS)) / 1000.0f;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_st.decoded += n; s_st.quick += st.quick; s_st.bp += st.bp; s_st.osd += st.osd; s_st.ap += st.ap;
    s_st.last.ch = ch; s_st.last.utc_ms = start_ms; s_st.last.read_ms = read_ms; s_st.last.wait_ms = wait_ms;
    s_st.last.quick_ms = st.ms_wf + st.ms_quick; s_st.last.deep_ms = st.ms_deep; s_st.last.cands = st.cands;
    s_st.last.tried = st.tried; s_st.last.cut = st.cut; s_st.last.decoded = n; s_st.last.after_s = after_s;
    xSemaphoreGive(s_lock);
    ESP_LOGI(TAG, "FT8 channel %d FT4 %lld.%d: %d decoded (quick %d, bp %d, osd %d, ap %d) of %d candidates; read %u ms, "
             "waited %u ms, spectrogram %.0f ms, quick %.0f ms, deep %.0f ms, done %.1f s after the slot", ch + 1,
             (long long)(start_ms / 1000), (int)(start_ms % 1000) / 100, n, st.quick, st.bp, st.osd, st.ap, st.cands,
             (unsigned)read_ms, (unsigned)wait_ms, st.ms_wf, st.ms_quick, st.ms_deep, after_s);
}

static void rx_task(void *arg) {
    int64_t end = 0;                         // the next slot's end: slots in turn, one that waited for the FT8
    for (;;) {                               // deep pass does not cost the next
        if (!time_sync_ok()) { vTaskDelay(pdMS_TO_TICKS(1000)); end = 0; continue; }
        const int64_t now = utc_ms();
        // the first, or after a stop or a clock step: the slot under way (no older one than 30 s)
        if (!end || end > now + SLOT_MS || end < now - 30000) end = (now / SLOT_MS + 1) * SLOT_MS;
        int64_t wait = end + AFTER_MS - now;
        if (wait > 0) vTaskDelay(pdMS_TO_TICKS(wait));
        const int64_t start = end - SLOT_MS;
        end += SLOT_MS;
        if (!atomic_load(&s_on)) continue;
        const int nch = fpga_ft8_channels();
        for (int ch = 1; ch < nch && ch < NCH; ch++) {
            const uint16_t track = fpga_track_ft4_track(ch);
            const uint32_t dial = fpga_ft8_channel_dial(ch);
            if (!track || !dial) continue;
            if (!fpga_demod_present()) { s_st.no_design++; continue; }
            decode_slot(ch, track, dial, start);
        }
    }
}

// ── JSON ──
static void json_text(char *out, size_t cap, const char *s) {
    size_t o = 0;
    for (; *s && o + 2 < cap; s++) {
        if (*s == '"' || *s == '\\') out[o++] = '\\';
        out[o++] = (*s >= 32 && *s < 127) ? *s : '?';
    }
    out[o] = '\0';
}

size_t ft4_rx_channels_json(char *b, size_t o, size_t cap, int *first) {
    static const char *const HOW[] = { "quick", "bp", "osd", "ap" };
    if (!atomic_load(&s_ready)) return o;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    for (int ch = 1; ch < NCH && o < cap; ch++) {
        if (!s_count[ch]) continue;
        o += snprintf(b + o, cap - o, "%s{\"ch\":%d,\"recent\":[", *first ? "" : ",", ch + 1);
        *first = 0;
        for (int k = 0; k < s_count[ch] && o < cap; k++) {
            const win_t *w = &s_m->w[ch][(s_head[ch] - k + KEEP) % KEEP];
            o += snprintf(b + o, cap - o, "%s{\"utc\":%lld.%d,\"mode\":\"ft4\",\"ch\":%d,\"track\":%u,\"dial_rf_hz\":%lu,\"candidates\":%d,"
                          "\"decoded\":%d,\"pending\":%s,\"messages\":[", k ? "," : "", (long long)(w->start_ms / 1000),
                          (int)(w->start_ms % 1000) / 100, ch + 1, w->track, (unsigned long)w->dial, w->candidates, w->n,
                          w->pending ? "true" : "false");
            for (int i = 0; i < w->n && o < cap; i++) {
                const msg_t *m = &w->msgs[i];
                char text[80];
                json_text(text, sizeof text, m->text);
                o += snprintf(b + o, cap - o, "%s{\"dt\":%.2f,\"hz\":%.0f,\"score\":%d,\"snr\":%d,\"via\":\"%s\",\"how\":\"%s\",\"text\":\"%s\"}",
                              i ? "," : "", m->dt, m->hz, m->score, m->snr, m->how == FT4D_QUICK ? "quick" : "deep",
                              HOW[m->how < 4 ? m->how : 0], text);
            }
            if (o < cap) o += snprintf(b + o, cap - o, "]}");
        }
        if (o < cap) o += snprintf(b + o, cap - o, "]}");
    }
    xSemaphoreGive(s_lock);
    return o;
}

// ── HTTP ──
static esp_err_t ft4_get(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    char b[768];
    xSemaphoreTake(s_lock, portMAX_DELAY);
    snprintf(b, sizeof b,
             "{\"on\":%s,\"deep\":%s,\"budget_ms\":%d,\"keep_iq\":%s,\"slots\":%lu,\"decoded\":%lu,\"quick\":%lu,\"bp\":%lu,\"osd\":%lu,"
             "\"ap\":%lu,\"skipped\":{\"no_design\":%lu,\"no_mark\":%lu,\"read\":%lu,\"memory\":%lu},\"waited_ms_max\":%lu,"
             "\"last\":{\"ch\":%d,\"utc\":%lld.%d,\"read_ms\":%lu,\"wait_ms\":%lu,\"quick_ms\":%.0f,\"deep_ms\":%.0f,\"cands\":%d,"
             "\"tried\":%d,\"cut\":%d,\"decoded\":%d,\"after_s\":%.2f}}",
             atomic_load(&s_on) ? "true" : "false", atomic_load(&s_deep) ? "true" : "false", atomic_load(&s_budget_ms),
             atomic_load(&s_keep) ? "true" : "false", (unsigned long)s_st.slots, (unsigned long)s_st.decoded,
             (unsigned long)s_st.quick, (unsigned long)s_st.bp, (unsigned long)s_st.osd, (unsigned long)s_st.ap,
             (unsigned long)s_st.no_design, (unsigned long)s_st.no_mark, (unsigned long)s_st.read, (unsigned long)s_st.memory,
             (unsigned long)s_st.wait_max, s_st.last.ch + 1, (long long)(s_st.last.utc_ms / 1000), (int)(s_st.last.utc_ms % 1000) / 100,
             (unsigned long)s_st.last.read_ms, (unsigned long)s_st.last.wait_ms, s_st.last.quick_ms, s_st.last.deep_ms,
             s_st.last.cands, s_st.last.tried, s_st.last.cut, s_st.last.decoded, s_st.last.after_s);
    xSemaphoreGive(s_lock);
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, b);
}

static bool flag(const char *body, const char *key, bool *v) {
    char k[24];
    snprintf(k, sizeof k, "\"%s\":", key);
    const char *p = strstr(body, k);
    if (!p) return false;
    p += strlen(k);
    while (*p == ' ') p++;
    if (!strncmp(p, "true", 4)) *v = true;
    else if (!strncmp(p, "false", 5)) *v = false;
    else return false;
    return true;
}

static esp_err_t ft4_post(httpd_req_t *req) {
    char body[128] = { 0 };
    int len = req->content_len < sizeof body - 1 ? req->content_len : sizeof body - 1;
    if (len <= 0 || httpd_req_recv(req, body, len) <= 0) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "a JSON body");
    bool v;
    if (flag(body, "on", &v)) { atomic_store(&s_on, v); bridge_settings_set_str(NVS_ON, v ? "1" : "0"); }
    if (flag(body, "deep", &v)) { atomic_store(&s_deep, v); bridge_settings_set_str(NVS_DEEP, v ? "1" : "0"); }
    if (flag(body, "keep_iq", &v)) atomic_store(&s_keep, v);
    const char *p = strstr(body, "\"budget_ms\":");
    if (p) {
        int ms = atoi(p + 12);
        if (ms < 200 || ms > 6000) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "budget_ms: 200..6000");
        atomic_store(&s_budget_ms, ms);
        char t[8];
        snprintf(t, sizeof t, "%d", ms);
        bridge_settings_set_str(NVS_BUDGET, t);
    }
    return ft4_get(req);
}

static esp_err_t ft4_iq_get(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    xSemaphoreTake(s_iq_mu, portMAX_DELAY);
    if (!s_iq || s_iq_ch < 0) {
        xSemaphoreGive(s_iq_mu);
        return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "no slot kept (POST /ft4 {\"keep_iq\":true})");
    }
    uint8_t h[20] = { 'F', 'T', '4', 'Q' };
    const int64_t utc = s_iq_ms / 1000;
    const uint32_t n = FT4D_N, rate = FT4D_FS;
    memcpy(h + 4, &utc, 8);
    memcpy(h + 12, &n, 4);
    memcpy(h + 16, &rate, 4);
    char disp[64];
    snprintf(disp, sizeof disp, "attachment; filename=\"ft4-ch%d-%lld.ft4q\"", s_iq_ch + 1, (long long)utc);
    httpd_resp_set_type(req, "application/octet-stream");
    httpd_resp_set_hdr(req, "Content-Disposition", disp);
    esp_err_t r = httpd_resp_send_chunk(req, (const char *)h, sizeof h);
    for (size_t at = 0; r == ESP_OK && at < (size_t)FT4D_N * 6; at += 6000)
        r = httpd_resp_send_chunk(req, (const char *)s_iq + at, 6000);
    xSemaphoreGive(s_iq_mu);
    if (r == ESP_OK) r = httpd_resp_send_chunk(req, NULL, 0);
    return r;
}

bool ft4_rx_is_on(void) { return atomic_load(&s_on); }
bool ft4_rx_deep(void) { return atomic_load(&s_deep); }

// Started with the first FT4 track on a channel (fpga_track.c), not at boot: the end of app_main has
// next to no internal RAM left (this module's ~1 KB there cost the OTA image its mark as valid), and
// a bridge without FT4 tracks spends nothing on it
void ft4_rx_need(void) {
    static int64_t tried_at;
    if (atomic_load(&s_ready)) return;
    const int64_t now = esp_timer_get_time();
    if (tried_at && now - tried_at < 10000000) return;      // a failed start: again in 10 s
    tried_at = now;
    if (!s_lock) s_lock = xSemaphoreCreateMutex();
    if (!s_iq_mu) s_iq_mu = xSemaphoreCreateMutex();
    if (!s_m) s_m = heap_caps_calloc(1, sizeof(mem_t), MALLOC_CAP_SPIRAM);
    if (!s_m || !s_lock || !s_iq_mu) { ESP_LOGE(TAG, "no memory for the FT4 receiver yet"); return; }
    // the slot's spectrum and samples in the FT8 deep pass's buffers (held under ft8_rx_big_take as
    // they are): ~0.5 MB less taken and given back every 7.5 s
    ft4d_set_scratch(ft8_rx_big_buf(0), ft8_rx_big_buf(1), ft8_rx_big_buf_bytes());
    char v[8];
    if (bridge_settings_get_str(NVS_ON, v, sizeof v)) atomic_store(&s_on, v[0] == '1');
    if (bridge_settings_get_str(NVS_DEEP, v, sizeof v)) atomic_store(&s_deep, v[0] == '1');
    if (bridge_settings_get_str(NVS_BUDGET, v, sizeof v)) { int ms = atoi(v); if (ms >= 200 && ms <= 6000) atomic_store(&s_budget_ms, ms); }
    // below the FT8 receiver (2), on core 0: core 1 is the converters', iq_dsp's and the FT8 receiver's
    // (unpinned it ran there at a third of the speed while core 0 idled); its stack in PSRAM
    if (task_create_caps(rx_task, "ft4_rx", TASK_STACK, NULL, 1, NULL, 0, MALLOC_CAP_SPIRAM) != pdPASS) {
        ESP_LOGE(TAG, "no task for the FT4 receiver yet (internal RAM %u free)", (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
        return;
    }
    httpd_uri_t uris[] = {
        { .uri = "/ft4", .method = HTTP_GET, .handler = ft4_get },
        { .uri = "/ft4", .method = HTTP_POST, .handler = ft4_post },
        { .uri = "/ft4/iq", .method = HTTP_GET, .handler = ft4_iq_get },
    };
    for (size_t i = 0; i < sizeof uris / sizeof uris[0]; i++)
        if (ws_server_register_on(ws_server_get_httpd(), &uris[i]) != ESP_OK) ESP_LOGE(TAG, "could not register %s", uris[i].uri);
    atomic_store(&s_ready, true);
    ESP_LOGI(TAG, "FT4 receiver started");
}
