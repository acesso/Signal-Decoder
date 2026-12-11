// The S3 engine for the tracks' CW, RTTY and PSK: see track_dec.h.
#include "track_dec.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "cJSON.h"
#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "sdec.h"
#include "ws_server.h"

static const char *TAG = "track_dec";

#define TEXT_N 2048                     // characters kept a track

typedef struct {
    bool want;                          // a track asks for it (track_dec_sync)
    uint16_t track;
    char type[8], opts[64];
    int rate;                           // the decoder's (0: not made yet)
    sdec_t *d;
    char text[TEXT_N];                  // a ring: character i at text[i % TEXT_N]
    uint32_t seq;
    uint32_t centre_rf;
    sdec_stat_t st;
} dec_t;

EXT_RAM_BSS_ATTR static dec_t s_dec[TRACK_DEC_MAX];
static SemaphoreHandle_t s_mu;          // the text and figures, against the web side

static void *ps_alloc(size_t n) { return heap_caps_malloc(n, MALLOC_CAP_SPIRAM); }
static void ps_free(void *p) { heap_caps_free(p); }

static sdec_mode_t mode_of(const char *type) {
    return !strcmp(type, "cw") ? SDEC_CW : !strcmp(type, "rtty") ? SDEC_RTTY : SDEC_PSK;
}

bool track_dec_type(const char *type) { return !strcmp(type, "cw") || !strcmp(type, "rtty") || !strcmp(type, "psk"); }

static dec_t *find(uint16_t track) {
    for (int i = 0; i < TRACK_DEC_MAX; i++) if (s_dec[i].want && s_dec[i].track == track) return &s_dec[i];
    return NULL;
}

static void drop(dec_t *e) {
    if (e->d) sdec_free(e->d, ps_free);
    e->d = NULL; e->rate = 0; e->want = false; e->track = 0; e->seq = 0;
}

void track_dec_sync(const track_t *tr, int n) {
    xSemaphoreTake(s_mu, portMAX_DELAY);
    for (int i = 0; i < TRACK_DEC_MAX; i++) {               // the ones no longer wanted, or changed
        dec_t *e = &s_dec[i];
        if (!e->want) continue;
        const track_t *t = NULL;
        for (int j = 0; j < n; j++) if (tr[j].id == e->track) t = &tr[j];
        if (!t || !t->dec || t->engine != TRACK_ENG_S3 || !track_dec_type(t->type)) { drop(e); continue; }
        if (strcmp(t->type, e->type) || strcmp(t->opts, e->opts)) {   // a new mode or options: a fresh decoder
            if (e->d) sdec_free(e->d, ps_free);
            e->d = NULL; e->rate = 0;
            snprintf(e->type, sizeof e->type, "%s", t->type);
            snprintf(e->opts, sizeof e->opts, "%s", t->opts);
        }
    }
    for (int j = 0; j < n; j++) {                           // new ones, in the tracks' order, while there is room
        const track_t *t = &tr[j];
        if (!t->dec || t->engine != TRACK_ENG_S3 || !track_dec_type(t->type) || find(t->id)) continue;
        for (int i = 0; i < TRACK_DEC_MAX; i++) {
            dec_t *e = &s_dec[i];
            if (e->want) continue;
            memset(&e->st, 0, sizeof e->st);
            e->want = true; e->track = t->id; e->seq = 0; e->rate = 0; e->d = NULL;
            snprintf(e->type, sizeof e->type, "%s", t->type);
            snprintf(e->opts, sizeof e->opts, "%s", t->opts);
            ESP_LOGI(TAG, "track %u: %s on the S3", t->id, t->type);
            break;
        }
    }
    xSemaphoreGive(s_mu);
}

void track_dec_feed(uint16_t track, const int16_t *iq, int n, int rate, float lo, float hi, uint32_t centre_rf) {
    dec_t *e = find(track);
    if (!e || n <= 0) return;
    if (!e->d || e->rate != rate) {                         // made at the slot's rate (a retune may change it)
        if (e->d) sdec_free(e->d, ps_free);
        sdec_opts_t o;
        sdec_mode_t m = mode_of(e->type);
        sdec_opts_parse(m, e->opts, &o);
        e->d = sdec_new(m, (float)rate, &o, ps_alloc, ps_free);
        e->rate = e->d ? rate : 0;
        if (!e->d) { ESP_LOGW(TAG, "track %u: no memory for its decoder", track); return; }
    }
    char out[256];
    int w = sdec_push(e->d, iq, n, lo, hi, out, sizeof out);
    xSemaphoreTake(s_mu, portMAX_DELAY);
    for (int i = 0; i < w; i++) e->text[e->seq++ % TEXT_N] = out[i];
    sdec_stat(e->d, &e->st);
    e->centre_rf = centre_rf;
    xSemaphoreGive(s_mu);
}

int track_dec_used(void) {
    int u = 0;
    for (int i = 0; i < TRACK_DEC_MAX; i++) u += s_dec[i].want;
    return u;
}
bool track_dec_running(uint16_t track) { return find(track) != NULL; }

static esp_err_t text_get(httpd_req_t *req) {
    char q[64] = "", v[16];
    httpd_req_get_url_query_str(req, q, sizeof q);
    long id = httpd_query_key_value(q, "id", v, sizeof v) == ESP_OK ? atol(v) : 0;
    bool has_after = httpd_query_key_value(q, "after", v, sizeof v) == ESP_OK;
    uint32_t after = has_after ? (uint32_t)strtoul(v, NULL, 10) : 0;
    cJSON *r = cJSON_CreateObject();
    cJSON_AddNumberToObject(r, "id", (double)id);
    xSemaphoreTake(s_mu, portMAX_DELAY);
    dec_t *e = find((uint16_t)id);
    if (!e) {
        cJSON_AddNumberToObject(r, "seq", 0);
        cJSON_AddStringToObject(r, "text", "");
        cJSON_AddStringToObject(r, "state", "not decoding on the S3");
    } else {
        uint32_t from = has_after && after <= e->seq ? after : 0;
        if (e->seq - from > TEXT_N) from = e->seq - TEXT_N;
        char *t = malloc(e->seq - from + 1);
        if (t) {
            uint32_t k = 0;
            for (uint32_t i = from; i != e->seq; i++) t[k++] = e->text[i % TEXT_N];
            t[k] = 0;
            cJSON_AddStringToObject(r, "text", t);
            free(t);
        }
        cJSON_AddNumberToObject(r, "seq", e->seq);
        cJSON_AddBoolToObject(r, "lock", e->st.lock);
        cJSON_AddNumberToObject(r, "hz", e->rate ? (double)((int64_t)e->centre_rf + (int64_t)(e->st.hz + 0.5f)) : 0);
        cJSON_AddNumberToObject(r, "quality", (int)(e->st.quality * 100 + 0.5f) / 100.0);
        cJSON_AddNumberToObject(r, "wpm", (int)(e->st.wpm + 0.5f));
        cJSON_AddStringToObject(r, "state", !e->rate ? "waiting for the slot's samples" : e->st.lock ? "decoding" : "looking for the signal");
    }
    xSemaphoreGive(s_mu);
    char *txt = cJSON_PrintUnformatted(r);
    cJSON_Delete(r);
    httpd_resp_set_type(req, "application/json");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    esp_err_t err = httpd_resp_sendstr(req, txt ? txt : "{}");
    cJSON_free(txt);
    return err;
}

void track_dec_start(void) {
    s_mu = xSemaphoreCreateMutex();
    httpd_uri_t u = { .uri = "/tracks/text", .method = HTTP_GET, .handler = text_get };
    if (httpd_register_uri_handler(ws_server_get_httpd(), &u) != ESP_OK) ESP_LOGE(TAG, "could not register /tracks/text");
}
