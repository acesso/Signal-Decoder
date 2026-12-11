#include "esp_attr.h"
#include "psk_report.h"
#include "fpga_ft8.h"
#include "ft8_rx.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>

#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_random.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "lwip/netdb.h"
#include "lwip/sockets.h"

#include "bridge_config.h"
#include "bridge_settings.h"
#include "bridge_state.h"
#include "ft8_tx.h"
#include "ws_server.h"

static const char *TAG = "psk_report";

#define HOST            "report.pskreporter.info"
#define PORT            "4739"
#define TEST_PORT       "14739"  // PSK Reporter's test listener: parses, shows it, stores nothing
#define INTERVAL_S      300
#define JITTER_S        30
#define DEDUP_S         300
#define MAX_QUEUED      250
#define MAX_PACKET      1200
#define TEMPLATE_EVERY_S 3600
#define PRIMING_PACKETS 3
#define NVS_ON          "psk_on"

// The templates of ipfix.ts, byte for byte (PSK Reporter's enterprise 30351).
static const uint8_t RECEIVER_TEMPLATE[] = {  // receiverCallsign, receiverLocator, decoderSoftware
    0x00, 0x03, 0x00, 0x24, 0x99, 0x92, 0x00, 0x03, 0x00, 0x01,
    0x80, 0x02, 0xff, 0xff, 0x00, 0x00, 0x76, 0x8f,
    0x80, 0x04, 0xff, 0xff, 0x00, 0x00, 0x76, 0x8f,
    0x80, 0x08, 0xff, 0xff, 0x00, 0x00, 0x76, 0x8f,
    0x00, 0x00,
};
static const uint8_t SENDER_TEMPLATE[] = {  // senderCallsign, frequency, sNR, iMD, mode, informationSource, senderLocator, flowStartSeconds
    0x00, 0x02, 0x00, 0x44, 0x99, 0x93, 0x00, 0x08,
    0x80, 0x01, 0xff, 0xff, 0x00, 0x00, 0x76, 0x8f,
    0x80, 0x05, 0x00, 0x04, 0x00, 0x00, 0x76, 0x8f,
    0x80, 0x06, 0x00, 0x01, 0x00, 0x00, 0x76, 0x8f,
    0x80, 0x07, 0x00, 0x01, 0x00, 0x00, 0x76, 0x8f,
    0x80, 0x0a, 0xff, 0xff, 0x00, 0x00, 0x76, 0x8f,
    0x80, 0x0b, 0x00, 0x01, 0x00, 0x00, 0x76, 0x8f,
    0x80, 0x03, 0xff, 0xff, 0x00, 0x00, 0x76, 0x8f,
    0x00, 0x96, 0x00, 0x04,
};

typedef struct {
    char call[12], grid[7];
    uint32_t freq;
    int8_t snr;
    uint32_t flow_start;
} spot_t;

typedef struct {
    spot_t q[MAX_QUEUED];
    struct { char call[12]; int64_t at; } recent[MAX_QUEUED];  // reported within DEDUP_S
    uint8_t pkt[MAX_PACKET];
} psk_mem_t;
static psk_mem_t *s_m;  // PSRAM

static SemaphoreHandle_t s_lock;
static bool s_on;
static int s_queued;
static uint32_t s_seq, s_session;
static uint32_t s_packets, s_spots;
static int64_t s_last_sent, s_last_templates;
static char s_error[64];
static volatile int64_t s_first_after;  // turned on: the first packet waits a minute

static int64_t now_s(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return tv.tv_sec;
}

// The sender of a message, as ft8_rx.c counts it: the second word, or for a
// CQ the first word after CQ with a digit in it; its grid when the message
// ends with one.
static bool parse(const char *text, char *call, char *grid) {
    char w[4][14];
    int n = 0;
    for (const char *p = text; *p && n < 4;) {
        while (*p == ' ') p++;
        int k = 0;
        while (*p && *p != ' ') { if (k < 13) w[n][k++] = *p; p++; }
        if (k) w[n++][k] = '\0';
    }
    if (n < 2) return false;
    int pick = -1;
    if (!strcmp(w[0], "CQ")) { for (int i = 1; i < n && pick < 0; i++) if (strpbrk(w[i], "0123456789")) pick = i; }
    else pick = 1;
    if (pick < 0 || w[pick][0] == '<' || strlen(w[pick]) < 3 || strlen(w[pick]) > 11 || !strpbrk(w[pick], "0123456789")) return false;
    strcpy(call, w[pick]);
    const char *g = w[n - 1];
    grid[0] = '\0';
    if (n - 1 > pick && strlen(g) == 4 && g[0] >= 'A' && g[0] <= 'R' && g[1] >= 'A' && g[1] <= 'R' && g[2] >= '0' && g[2] <= '9' &&
        g[3] >= '0' && g[3] <= '9' && strcmp(g, "RR73"))
        strcpy(grid, g);
    return true;
}

void psk_report_offer(const char *text, float audio_hz, int snr, int64_t window_s, bool loop) {
    if (!s_on || !s_m || loop) return;
    char call[12], grid[7], me[12], my_grid[5];
    if (!parse(text, call, grid)) return;
    ft8_tx_station(me, my_grid);
    if (!strcmp(call, me)) return;  // hearing my own signal is not propagation data
    // audio 0 Hz in RF: the FPGA channel's FT8 dial (VFO + its offset, or the locked dial), or the VFO
    bridge_state_t bs;
    bridge_state_get(&bs);
    // a spot needs the radio's own VFO (CAT): never the manual one or a lock alone
    uint32_t dial_hz = !bs.last_vfo_hz ? 0 : ft8_rx_source_fpga() ? fpga_ft8_dial_rf_hz() : bs.last_vfo_hz;
    if (dial_hz < 1000000 || fpga_ft8_lock_out()) return;  // no real RF frequency: no spot
    int64_t now = now_s();
    xSemaphoreTake(s_lock, portMAX_DELAY);
    bool dup = false;
    for (int i = 0; i < MAX_QUEUED && !dup; i++)
        dup = s_m->recent[i].call[0] && now - s_m->recent[i].at < DEDUP_S && !strcmp(s_m->recent[i].call, call);
    for (int i = 0; i < s_queued && !dup; i++) dup = !strcmp(s_m->q[i].call, call);
    if (!dup) {
        if (s_queued == MAX_QUEUED) { memmove(s_m->q, s_m->q + 1, (MAX_QUEUED - 1) * sizeof(spot_t)); s_queued--; }
        spot_t *s = &s_m->q[s_queued++];
        strlcpy(s->call, call, sizeof(s->call));
        strlcpy(s->grid, grid, sizeof(s->grid));
        s->freq = dial_hz + (uint32_t)(audio_hz + 0.5f);
        s->snr = (int8_t)(snr < -128 ? -128 : snr > 127 ? 127 : snr);
        s->flow_start = (uint32_t)window_s;
    }
    xSemaphoreGive(s_lock);
}

// ── Packets ────────────────────────────────────────────────────────────────

static size_t put_str(uint8_t *p, const char *s) {
    size_t n = strlen(s);
    if (n > 254) n = 254;
    p[0] = (uint8_t)n;
    memcpy(p + 1, s, n);
    return n + 1;
}

static size_t put_u32(uint8_t *p, uint32_t v) {
    p[0] = v >> 24; p[1] = v >> 16; p[2] = v >> 8; p[3] = v;
    return 4;
}

// Closes a set started at `start`: its length, padded to 4 bytes (counted).
static size_t end_set(uint8_t *pkt, size_t start, size_t at) {
    while ((at - start) % 4) pkt[at++] = 0;
    pkt[start + 2] = (uint8_t)((at - start) >> 8);
    pkt[start + 3] = (uint8_t)(at - start);
    return at;
}

// One packet from the queue's front; *taken spots consumed. 0: nothing to send.
static size_t build(bool templates, int *taken) {
    char call[12], grid[5];
    ft8_tx_station(call, grid);
    if (!call[0] || !grid[0]) return 0;
    uint8_t *p = s_m->pkt;
    size_t at = 16;
    if (templates) {
        memcpy(p + at, RECEIVER_TEMPLATE, sizeof(RECEIVER_TEMPLATE)); at += sizeof(RECEIVER_TEMPLATE);
        memcpy(p + at, SENDER_TEMPLATE, sizeof(SENDER_TEMPLATE)); at += sizeof(SENDER_TEMPLATE);
    }
    size_t set = at;
    p[at] = 0x99; p[at + 1] = 0x92; at += 4;
    at += put_str(p + at, call);
    at += put_str(p + at, grid);
    at += put_str(p + at, "Signal-Decoder bridge " BRIDGE_FIRMWARE_VERSION);
    at = end_set(p, set, at);
    *taken = 0;
    set = at;
    p[at] = 0x99; p[at + 1] = 0x93; at += 4;
    for (int i = 0; i < s_queued; i++) {
        const spot_t *s = &s_m->q[i];
        size_t need = strlen(s->call) + 1 + 4 + 1 + 1 + 4 + 1 + strlen(s->grid) + 1 + 4;
        if (at + need + 4 > MAX_PACKET) break;
        at += put_str(p + at, s->call);
        at += put_u32(p + at, s->freq);
        p[at++] = (uint8_t)s->snr;
        p[at++] = 0;  // iMD: not measured
        at += put_str(p + at, "FT8");
        p[at++] = 1;  // informationSource: automatically extracted
        at += put_str(p + at, s->grid);
        at += put_u32(p + at, s->flow_start);
        (*taken)++;
    }
    if (!*taken) return 0;
    at = end_set(p, set, at);
    p[0] = 0x00; p[1] = 0x0a;  // IPFIX version 10
    p[2] = (uint8_t)(at >> 8); p[3] = (uint8_t)at;
    put_u32(p + 4, (uint32_t)now_s());
    put_u32(p + 8, s_seq++);
    put_u32(p + 12, s_session);
    return at;
}

static const char *udp_send(const uint8_t *data, size_t len, const char *port) {
    struct addrinfo hints = { .ai_family = AF_INET, .ai_socktype = SOCK_DGRAM };
    struct addrinfo *res = NULL;
    if (getaddrinfo(HOST, port, &hints, &res) != 0 || !res) return "could not resolve " HOST;
    int fd = socket(res->ai_family, res->ai_socktype, 0);
    const char *err = NULL;
    if (fd < 0) err = "no socket";
    else if (sendto(fd, data, len, 0, res->ai_addr, res->ai_addrlen) != (int)len) err = "send failed";
    if (fd >= 0) close(fd);
    freeaddrinfo(res);
    return err;
}

static void send_task(void *arg) {
    int64_t next = now_s() + 60;  // a first packet a minute after spots start coming
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(5000));
        if (!s_on || now_s() < next || now_s() < s_first_after) continue;
        xSemaphoreTake(s_lock, portMAX_DELAY);
        bool templates = s_packets < PRIMING_PACKETS || now_s() - s_last_templates >= TEMPLATE_EVERY_S;
        int taken = 0;
        size_t len = s_queued ? build(templates, &taken) : 0;
        xSemaphoreGive(s_lock);
        if (len) {
            const char *err = udp_send(s_m->pkt, len, PORT);
            xSemaphoreTake(s_lock, portMAX_DELAY);
            if (err) strlcpy(s_error, err, sizeof(s_error));
            else {
                int64_t now = now_s();
                for (int i = 0; i < taken; i++) {  // remembered for the 5-minute dedup
                    int slot = 0;
                    for (int k = 0; k < MAX_QUEUED; k++) if (s_m->recent[k].at < s_m->recent[slot].at) slot = k;
                    strlcpy(s_m->recent[slot].call, s_m->q[i].call, sizeof(s_m->recent[slot].call));
                    s_m->recent[slot].at = now;
                }
                memmove(s_m->q, s_m->q + taken, (s_queued - taken) * sizeof(spot_t));
                s_queued -= taken;
                s_packets++;
                s_spots += taken;
                s_last_sent = now;
                if (templates) s_last_templates = now;
                s_error[0] = '\0';
            }
            xSemaphoreGive(s_lock);
            if (err) ESP_LOGW(TAG, "%s", err);
            else ESP_LOGI(TAG, "reported %d spots (%u bytes)", taken, (unsigned)len);
            // A full packet sends the rest soon; a failure retries in a minute.
            if (err) { next = now_s() + 60; continue; }
            if (s_queued) { next = now_s() + 10; continue; }
        }
        next = now_s() + INTERVAL_S - JITTER_S + (int64_t)(esp_random() % (2 * JITTER_S + 1));
    }
}

// ── HTTP ───────────────────────────────────────────────────────────────────

static esp_err_t psk_get(httpd_req_t *req) {
    char b[256];
    xSemaphoreTake(s_lock, portMAX_DELAY);
    int n = snprintf(b, sizeof(b), "{\"on\":%s,\"queued\":%d,\"packets\":%lu,\"spots\":%lu,\"last_sent\":%lld,\"last_error\":\"%s\"}",
                     s_on ? "true" : "false", s_queued, (unsigned long)s_packets, (unsigned long)s_spots,
                     (long long)s_last_sent, s_error);
    xSemaphoreGive(s_lock);
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, b, n);
}

static esp_err_t psk_post(httpd_req_t *req) {
    char body[64] = { 0 };
    httpd_req_recv(req, body, req->content_len < sizeof(body) - 1 ? req->content_len : sizeof(body) - 1);
    if (strstr(body, "\"test\":true")) {
        // The queue as it is, with templates, to the test listener; nothing consumed.
        xSemaphoreTake(s_lock, portMAX_DELAY);
        int taken = 0;
        size_t len = s_queued ? build(true, &taken) : 0;
        EXT_RAM_BSS_ATTR static uint8_t copy[MAX_PACKET];  // sent outside the lock
        if (len) memcpy(copy, s_m->pkt, len);
        s_seq--;  // build() counted it: test packets do not use up the sequence
        xSemaphoreGive(s_lock);
        if (!len) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "nothing queued (or no station call and grid)");
        const char *err = udp_send(copy, len, TEST_PORT);
        char b[96];
        int n = snprintf(b, sizeof(b), "{\"test_sent\":%s,\"spots\":%d,\"bytes\":%u}", err ? "false" : "true", taken, (unsigned)len);
        httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
        httpd_resp_set_type(req, "application/json");
        return httpd_resp_send(req, b, n);
    }
    if (strstr(body, "\"on\":true")) { if (!s_on) s_first_after = now_s() + 60; s_on = true; }
    else if (strstr(body, "\"on\":false")) { s_on = false; xSemaphoreTake(s_lock, portMAX_DELAY); s_queued = 0; xSemaphoreGive(s_lock); }
    bridge_settings_set_str(NVS_ON, s_on ? "1" : "0");
    return psk_get(req);
}

void psk_report_start(void) {
    s_lock = xSemaphoreCreateMutex();
    s_m = heap_caps_calloc(1, sizeof(*s_m), MALLOC_CAP_SPIRAM);
    if (!s_lock || !s_m) { ESP_LOGE(TAG, "out of memory: no PSK Reporter uploads"); s_m = NULL; return; }
    char v[4];
    s_on = bridge_settings_get_str(NVS_ON, v, sizeof(v)) && v[0] == '1';
    s_session = esp_random();
    // A PSRAM stack: internal RAM is the converters'. Flash writes do not stop
    // the cache on this build (code runs from PSRAM), so that is safe.
    if (xTaskCreatePinnedToCoreWithCaps(send_task, "psk_report", 4096, NULL, 2, NULL, 0, MALLOC_CAP_SPIRAM) != pdPASS)
        ESP_LOGE(TAG, "no upload task");
    httpd_handle_t server = ws_server_get_httpd();
    httpd_uri_t get = { .uri = "/ft8/psk", .method = HTTP_GET, .handler = psk_get };
    httpd_uri_t post = { .uri = "/ft8/psk", .method = HTTP_POST, .handler = psk_post };
    if (httpd_register_uri_handler(server, &get) != ESP_OK || httpd_register_uri_handler(server, &post) != ESP_OK)
        ESP_LOGE(TAG, "could not register /ft8/psk");
    ESP_LOGI(TAG, "PSK Reporter uploads %s", s_on ? "on" : "off");
}
