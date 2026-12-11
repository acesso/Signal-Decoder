#include "time_sync.h"

#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>

#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_netif_sntp.h"
#include "esp_sntp.h"
#include "esp_timer.h"

#include "bridge_settings.h"
#include "ws_server.h"

static const char *TAG = "time_sync";

#define NVS_KEY "ntp_server"
#define NVS_OFFSET_KEY "utc_offset"

// lwIP keeps a pointer to the server name, not a copy: it must outlive SNTP.
static char s_server[64] = TIME_SYNC_DEFAULT_SERVER;

// Written by the sync callback (lwIP's task), read by HTTP handlers.
static _Atomic int64_t s_last_sync_us = -1;  // esp_timer time of the last sync
static _Atomic int32_t s_last_offset_ms;
static atomic_bool s_last_stepped;
static _Atomic uint32_t s_syncs;
static atomic_int s_utc_offset_min;  // for showing local time; the clock itself stays UTC

static int64_t tv_us(const struct timeval *tv) { return (int64_t)tv->tv_sec * 1000000 + tv->tv_usec; }

// SNTP's answer, applied (this replaces lwIP's weak sntp_sync_time): slewed
// with adjtime() when within STEP_MS, else the clock is set at once. IDF's
// smooth mode only sets it when it is off by more than ~35 minutes, so a clock
// a few seconds off (as after a reset) slewed for minutes at ~16 ms/s, FT8
// decoding failing meanwhile (it allows about +-2 s).
#define STEP_MS 250
static void on_sync(const struct timeval *tv, int64_t offset_us, bool stepped) {
    atomic_store(&s_last_offset_ms, (int32_t)(offset_us / 1000));
    atomic_store(&s_last_stepped, stepped);
    atomic_store(&s_last_sync_us, esp_timer_get_time());
    atomic_fetch_add(&s_syncs, 1);
    ESP_LOGI(TAG, "synced from %s: %s, offset %lld ms", s_server, stepped ? "clock set" : "slewing",
             (long long)(offset_us / 1000));
}

void sntp_sync_time(struct timeval *tv) {
    struct timeval now;
    gettimeofday(&now, NULL);
    int64_t delta = tv_us(tv) - tv_us(&now);
    bool step = llabs(delta) > STEP_MS * 1000LL;
    if (!step) {
        struct timeval d = { .tv_sec = delta / 1000000, .tv_usec = delta % 1000000 };
        step = adjtime(&d, NULL) == -1;
    }
    if (step) {
        adjtime(&(struct timeval){ 0 }, NULL);          // a slew still running would pull it off again
        settimeofday(tv, NULL);
    }
    sntp_set_sync_status(step ? SNTP_SYNC_STATUS_COMPLETED : SNTP_SYNC_STATUS_IN_PROGRESS);
    on_sync(tv, delta, step);
}

static void sntp_begin(void) {
    esp_sntp_set_sync_interval(TIME_SYNC_INTERVAL_S * 1000);
    esp_sntp_config_t cfg = ESP_NETIF_SNTP_DEFAULT_CONFIG(s_server);
    cfg.smooth_sync = true;
    cfg.wait_for_sync = false;
    if (esp_netif_sntp_init(&cfg) != ESP_OK) ESP_LOGE(TAG, "SNTP did not start");
}

static bool valid_server(const char *s) {
    size_t n = strlen(s);
    if (n == 0 || n >= sizeof(s_server)) return false;
    for (size_t i = 0; i < n; i++) {
        char c = s[i];
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '-'))
            return false;
    }
    return true;
}

void time_sync_get_status(time_sync_status_t *out) {
    int64_t last = atomic_load(&s_last_sync_us);
    out->synced = last >= 0;
    out->last_sync_age_s = last >= 0 ? (esp_timer_get_time() - last) / 1000000 : -1;
    out->last_offset_ms = atomic_load(&s_last_offset_ms);
    out->last_stepped = atomic_load(&s_last_stepped);
    struct timeval left = { 0 };
    adjtime(NULL, &left);
    out->slewing_ms = (int32_t)(tv_us(&left) / 1000);
    out->syncs = atomic_load(&s_syncs);
}

int time_sync_utc_offset_min(void) { return atomic_load(&s_utc_offset_min); }

bool time_sync_ok(void) {
    int64_t last = atomic_load(&s_last_sync_us);
    return last >= 0 && esp_timer_get_time() - last <= (int64_t)TIME_SYNC_MAX_AGE_S * 1000000;
}

static esp_err_t time_get(httpd_req_t *req) {
    time_sync_status_t st;
    time_sync_get_status(&st);
    struct timeval now;
    gettimeofday(&now, NULL);
    char age[24] = "null", off[24] = "null";
    if (st.synced) {
        snprintf(age, sizeof(age), "%lld", (long long)st.last_sync_age_s);
        snprintf(off, sizeof(off), "%ld", (long)st.last_offset_ms);
    }
    char body[320];
    int n = snprintf(body, sizeof(body),
        "{\"synced\":%s,\"ok\":%s,\"now_ms\":%lld,\"server\":\"%s\",\"last_sync_age_s\":%s,"
        "\"last_offset_ms\":%s,\"last_stepped\":%s,\"slewing_ms\":%ld,\"syncs\":%lu,"
        "\"interval_s\":%d,\"max_age_s\":%d,\"utc_offset_min\":%d}",
        st.synced ? "true" : "false", time_sync_ok() ? "true" : "false", (long long)(tv_us(&now) / 1000),
        s_server, age, off, st.last_stepped ? "true" : "false", (long)st.slewing_ms, (unsigned long)st.syncs,
        TIME_SYNC_INTERVAL_S, TIME_SYNC_MAX_AGE_S, atomic_load(&s_utc_offset_min));
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, body, n);
}

// POST /time — {"server":"time.example.org"} ("" restores the default) and/or
// {"utc_offset_min":-180} (local time on the LCD, -720..840), both saved.
static esp_err_t time_post(httpd_req_t *req) {
    char body[128] = { 0 };
    httpd_req_recv(req, body, req->content_len < sizeof(body) - 1 ? req->content_len : sizeof(body) - 1);
    const char *o = strstr(body, "\"utc_offset_min\"");
    if (o && (o = strchr(o, ':'))) {
        int min = atoi(o + 1);
        if (min < -720 || min > 840) {
            httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
            return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "utc_offset_min is -720..840");
        }
        atomic_store(&s_utc_offset_min, min);
        char s[8];
        snprintf(s, sizeof(s), "%d", min);
        bridge_settings_set_str(NVS_OFFSET_KEY, s);
        if (!strstr(body, "\"server\"")) return time_get(req);
    }
    char server[sizeof(s_server)] = { 0 };
    const char *v = strstr(body, "\"server\"");
    if (v && (v = strchr(v, ':')) && (v = strchr(v, '"'))) {
        const char *end = strchr(v + 1, '"');
        if (end && (size_t)(end - v - 1) < sizeof(server)) memcpy(server, v + 1, end - v - 1);
    } else {
        v = NULL;
    }
    if (!v || (server[0] && !valid_server(server))) {
        httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "server must be a host name or IP address");
    }
    if (!server[0]) strcpy(server, TIME_SYNC_DEFAULT_SERVER);
    if (strcmp(server, s_server) != 0) {
        bridge_settings_set_str(NVS_KEY, server);
        esp_netif_sntp_deinit();  // lwIP stops using s_server before it changes
        strcpy(s_server, server);
        sntp_begin();
        ESP_LOGI(TAG, "server set to %s", s_server);
    }
    return time_get(req);
}

void time_sync_start(void) {
    char saved[sizeof(s_server)];
    if (bridge_settings_get_str(NVS_KEY, saved, sizeof(saved)) && valid_server(saved)) strcpy(s_server, saved);
    if (bridge_settings_get_str(NVS_OFFSET_KEY, saved, sizeof(saved))) atomic_store(&s_utc_offset_min, atoi(saved));
    sntp_begin();
    ESP_LOGI(TAG, "SNTP from %s every %d s", s_server, TIME_SYNC_INTERVAL_S);

    httpd_handle_t server = ws_server_get_httpd();
    httpd_uri_t get = { .uri = "/time", .method = HTTP_GET, .handler = time_get };
    httpd_uri_t post = { .uri = "/time", .method = HTTP_POST, .handler = time_post };
    if (httpd_register_uri_handler(server, &get) != ESP_OK || httpd_register_uri_handler(server, &post) != ESP_OK)
        ESP_LOGE(TAG, "could not register /time");
}
