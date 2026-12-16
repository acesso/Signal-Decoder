#include "esp_attr.h"
#include "psk_report.h"
#include "fpga_ft8.h"
#include "fpga_track.h"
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
#include "json_flag.h"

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
#define NVS_ANT         "psk_ant"
#define SENT_KEEP       40       // the last spots sent, for GET /ft8/psk
#define LIST_QUEUED     25       // the queue's newest, for GET /ft8/psk
#define SAME_BAND_HZ    500000   // a call is one spot per band (per 5 minutes)

// The templates of ipfix.ts, byte for byte (PSK Reporter's enterprise 30351).
static const uint8_t RECEIVER_TEMPLATE[] = {  // receiverCallsign, receiverLocator, decoderSoftware
    0x00, 0x03, 0x00, 0x24, 0x99, 0x92, 0x00, 0x03, 0x00, 0x01,
    0x80, 0x02, 0xff, 0xff, 0x00, 0x00, 0x76, 0x8f,
    0x80, 0x04, 0xff, 0xff, 0x00, 0x00, 0x76, 0x8f,
    0x80, 0x08, 0xff, 0xff, 0x00, 0x00, 0x76, 0x8f,
    0x00, 0x00,
};
static const uint8_t RECEIVER_TEMPLATE_ANT[] = {  // ... plus antennaInformation
    0x00, 0x03, 0x00, 0x2c, 0x99, 0x92, 0x00, 0x04, 0x00, 0x01,
    0x80, 0x02, 0xff, 0xff, 0x00, 0x00, 0x76, 0x8f,
    0x80, 0x04, 0xff, 0xff, 0x00, 0x00, 0x76, 0x8f,
    0x80, 0x08, 0xff, 0xff, 0x00, 0x00, 0x76, 0x8f,
    0x80, 0x09, 0xff, 0xff, 0x00, 0x00, 0x76, 0x8f,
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
    uint8_t ch;            // the FT8 channel it was heard on (0: channel 1)
    uint8_t ft4;           // heard in FT4 (ft4_rx.c), else FT8
    uint16_t track;        // the track on that channel then (0: none, the audio source)
    uint32_t freq;
    int8_t snr;
    uint32_t flow_start;
} spot_t;

typedef struct {
    spot_t q[MAX_QUEUED];
    struct { char call[12]; uint32_t freq; int64_t at; uint8_t ft4; } recent[MAX_QUEUED];  // reported within DEDUP_S
    struct { spot_t s; int64_t at; } sent[SENT_KEEP];                         // the last sent, a ring
    uint8_t pkt[MAX_PACKET];
    char json[8192];
} psk_mem_t;
static psk_mem_t *s_m;  // PSRAM

static SemaphoreHandle_t s_lock;
static bool s_on;
static int s_queued, s_sent_head, s_sent_n;
static uint32_t s_seq, s_session, s_prime;  // s_prime: packets with the templates this session
static uint32_t s_packets, s_spots, s_by_ch[3];
static int64_t s_last_sent, s_last_templates;
static char s_error[64];
static char s_ant[41];                   // antennaInformation; empty: the template without it
static volatile int64_t s_first_after;  // turned on: the first packet waits a minute
static volatile int64_t s_next;         // the next packet's time (s)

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

void psk_report_offer(int ch, const char *text, float audio_hz, int snr, int64_t window_s) {
    psk_report_offer_mode(ch, false, text, audio_hz, snr, window_s);
}

void psk_report_offer_mode(int ch, bool ft4, const char *text, float audio_hz, int snr, int64_t window_s) {
    if (!s_on || !s_m || ch < 0 || ch > 2) return;
    char call[12], grid[7], me[12], my_grid[5];
    if (!parse(text, call, grid)) return;
    ft8_tx_station(me, my_grid);
    if (!strcmp(call, me)) return;  // hearing my own signal is not propagation data
    // audio 0 Hz in RF: the FPGA channel's FT8 dial (channel 1: the VFO + its offset, or the locked
    // dial; the others: their track's dial), or with the audio source (channel 1 only) the VFO
    bridge_state_t bs;
    bridge_state_get(&bs);
    // a spot needs the radio's own VFO (CAT): never the manual one or a lock alone
    if (!bs.last_vfo_hz) return;
    bool fpga = ft4 || ft8_rx_source_fpga();   // (FT4 comes from the FPGA's channels only)
    uint32_t dial_hz = fpga ? fpga_ft8_channel_dial(ch) : ch == 0 ? bs.last_vfo_hz : 0;
    if (dial_hz < 1000000 || (fpga && fpga_ft8_channel_out(ch))) return;  // no real RF frequency: no spot
    uint16_t trk[4] = { 0 };
    if (fpga) fpga_track_ft8_channels(trk, 4);
    uint32_t freq = dial_hz + (uint32_t)(audio_hz + 0.5f);
    int64_t now = now_s();
    xSemaphoreTake(s_lock, portMAX_DELAY);
    bool dup = false;  // the same call on the same band in the same mode
    for (int i = 0; i < MAX_QUEUED && !dup; i++)
        dup = s_m->recent[i].call[0] && now - s_m->recent[i].at < DEDUP_S && !strcmp(s_m->recent[i].call, call) &&
              llabs((int64_t)s_m->recent[i].freq - freq) < SAME_BAND_HZ && s_m->recent[i].ft4 == ft4;
    for (int i = 0; i < s_queued && !dup; i++)
        dup = !strcmp(s_m->q[i].call, call) && llabs((int64_t)s_m->q[i].freq - freq) < SAME_BAND_HZ && s_m->q[i].ft4 == ft4;
    if (!dup) {
        if (s_queued == MAX_QUEUED) { memmove(s_m->q, s_m->q + 1, (MAX_QUEUED - 1) * sizeof(spot_t)); s_queued--; }
        spot_t *s = &s_m->q[s_queued++];
        strlcpy(s->call, call, sizeof(s->call));
        strlcpy(s->grid, grid, sizeof(s->grid));
        s->ch = (uint8_t)ch;
        s->ft4 = ft4;
        s->track = trk[ch];
        s->freq = freq;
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
    char call[12], grid4[5], grid[7];
    ft8_tx_station(call, grid4);
    ft8_tx_locator(grid);  // 6 characters when saved so
    if (!call[0] || !grid[0]) return 0;
    uint8_t *p = s_m->pkt;
    size_t at = 16;
    if (templates) {
        if (s_ant[0]) { memcpy(p + at, RECEIVER_TEMPLATE_ANT, sizeof(RECEIVER_TEMPLATE_ANT)); at += sizeof(RECEIVER_TEMPLATE_ANT); }
        else { memcpy(p + at, RECEIVER_TEMPLATE, sizeof(RECEIVER_TEMPLATE)); at += sizeof(RECEIVER_TEMPLATE); }
        memcpy(p + at, SENDER_TEMPLATE, sizeof(SENDER_TEMPLATE)); at += sizeof(SENDER_TEMPLATE);
    }
    size_t set = at;
    p[at] = 0x99; p[at + 1] = 0x92; at += 4;
    at += put_str(p + at, call);
    at += put_str(p + at, grid);
    at += put_str(p + at, "Signal-Decoder bridge " BRIDGE_FIRMWARE_VERSION);
    if (s_ant[0]) at += put_str(p + at, s_ant);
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
        at += put_str(p + at, s->ft4 ? "FT4" : "FT8");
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
        s_next = next > s_first_after ? next : s_first_after;
        vTaskDelay(pdMS_TO_TICKS(5000));
        if (!s_on || now_s() < next || now_s() < s_first_after) continue;
        xSemaphoreTake(s_lock, portMAX_DELAY);
        bool templates = s_prime < PRIMING_PACKETS || now_s() - s_last_templates >= TEMPLATE_EVERY_S;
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
                    s_m->recent[slot].freq = s_m->q[i].freq;
                    s_m->recent[slot].ft4 = s_m->q[i].ft4;
                    s_m->recent[slot].at = now;
                    s_sent_head = (s_sent_head + 1) % SENT_KEEP;
                    s_m->sent[s_sent_head].s = s_m->q[i];
                    s_m->sent[s_sent_head].at = now;
                    if (s_sent_n < SENT_KEEP) s_sent_n++;
                    if (s_m->q[i].ch < 3) s_by_ch[s_m->q[i].ch]++;
                }
                memmove(s_m->q, s_m->q + taken, (s_queued - taken) * sizeof(spot_t));
                s_queued -= taken;
                s_packets++;
                s_spots += taken;
                s_last_sent = now;
                if (templates) { s_last_templates = now; s_prime++; }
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

static int put_spot(char *b, int n, int cap, const spot_t *s, int64_t sent_at, bool first) {
    return n + snprintf(b + n, cap - n, "%s{\"call\":\"%s\",\"grid\":\"%s\",\"rf_hz\":%lu,\"snr\":%d,\"mode\":\"%s\",\"ch\":%d,\"track\":%u,\"utc_s\":%lu,\"sent\":%lld}",
                        first ? "" : ",", s->call, s->grid, (unsigned long)s->freq, s->snr, s->ft4 ? "FT4" : "FT8", s->ch + 1, s->track,
                        (unsigned long)s->flow_start, (long long)sent_at);
}

static esp_err_t psk_get(httpd_req_t *req) {
    char *b = s_m ? s_m->json : NULL;
    if (!b) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "out of memory");
    const int cap = sizeof(s_m->json) - 4;
    char call[12], grid4[5], grid[7];
    ft8_tx_station(call, grid4);
    ft8_tx_locator(grid);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    int n = snprintf(b, cap, "{\"on\":%s,\"call\":\"%s\",\"grid\":\"%s\",\"antenna\":\"%s\",\"queued\":%d,\"packets\":%lu,\"spots\":%lu,"
                     "\"by_ch\":[%lu,%lu,%lu],\"last_sent\":%lld,\"next_at\":%lld,\"now\":%lld,\"interval_s\":%d,\"last_error\":\"%s\",\"recent\":[",
                     s_on ? "true" : "false", call, grid, s_ant, s_queued, (unsigned long)s_packets, (unsigned long)s_spots,
                     (unsigned long)s_by_ch[0], (unsigned long)s_by_ch[1], (unsigned long)s_by_ch[2], (long long)s_last_sent,
                     s_on ? (long long)s_next : 0LL, (long long)now_s(), INTERVAL_S, s_error);
    // the queue's newest, then the last sent: newest first each (sent 0: still queued)
    bool first = true;
    for (int i = s_queued - 1, k = 0; i >= 0 && k < LIST_QUEUED && n < cap - 160; i--, k++, first = false)
        n = put_spot(b, n, cap, &s_m->q[i], 0, first);
    for (int k = 0; k < s_sent_n && n < cap - 160; k++, first = false) {
        int i = (s_sent_head - k + SENT_KEEP) % SENT_KEEP;
        n = put_spot(b, n, cap, &s_m->sent[i].s, s_m->sent[i].at, first);
    }
    xSemaphoreGive(s_lock);
    n += snprintf(b + n, sizeof(s_m->json) - n, "]}");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, b, n);
}

// "key":"value" from a small JSON body; false when absent.
static bool json_str(const char *body, const char *key, char *out, size_t cap) {
    char k[24];
    snprintf(k, sizeof(k), "\"%s\"", key);
    const char *p = strstr(body, k);
    if (!p) return false;
    p += strlen(k);
    while (*p == ' ' || *p == ':') p++;
    if (*p++ != '"') return false;
    size_t n = 0;
    for (; *p && *p != '"' && n + 1 < cap; p++) {
        if (*p == '\\' && p[1]) p++;
        if ((unsigned char)*p >= 0x20 && *p != '"' && *p != '\\') out[n++] = *p;  // kept JSON-safe
    }
    out[n] = '\0';
    return true;
}

static esp_err_t psk_post(httpd_req_t *req) {
    char body[160] = { 0 };
    httpd_req_recv(req, body, req->content_len < sizeof(body) - 1 ? req->content_len : sizeof(body) - 1);
    if (json_flag(body, "test") == 1) {
        // The queue as it is, with templates, to the test listener; nothing consumed.
        xSemaphoreTake(s_lock, portMAX_DELAY);
        int taken = 0;
        size_t len = s_queued ? build(true, &taken) : 0;
        EXT_RAM_BSS_ATTR static uint8_t copy[MAX_PACKET];  // sent outside the lock
        if (len) { memcpy(copy, s_m->pkt, len); s_seq--; }  // build() counted it: test packets do not use up the sequence
        xSemaphoreGive(s_lock);
        if (!len) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "nothing queued (or no station call and grid)");
        const char *err = udp_send(copy, len, TEST_PORT);
        char b[128];
        int n = snprintf(b, sizeof(b), "{\"test_sent\":%s,\"spots\":%d,\"bytes\":%u,\"error\":\"%s\"}", err ? "false" : "true", taken,
                         (unsigned)len, err ? err : "");
        httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
        httpd_resp_set_type(req, "application/json");
        return httpd_resp_send(req, b, n);
    }
    char ant[sizeof(s_ant)];
    if (json_str(body, "antenna", ant, sizeof(ant)) && strcmp(ant, s_ant)) {
        xSemaphoreTake(s_lock, portMAX_DELAY);
        strlcpy(s_ant, ant, sizeof(s_ant));
        // the receiver record changes shape: a new session, which sends its templates again
        s_session = esp_random();
        s_seq = 0;
        s_prime = 0;
        xSemaphoreGive(s_lock);
        bridge_settings_set_str(NVS_ANT, s_ant);
    }
    if (json_flag(body, "on") == 1) { if (!s_on) s_first_after = now_s() + 60; s_on = true; }
    else if (json_flag(body, "on") == 0) { s_on = false; xSemaphoreTake(s_lock, portMAX_DELAY); s_queued = 0; xSemaphoreGive(s_lock); }
    bridge_settings_set_str(NVS_ON, s_on ? "1" : "0");
    return psk_get(req);
}

void psk_report_start(void) {
    s_lock = xSemaphoreCreateMutex();
    s_m = heap_caps_calloc(1, sizeof(*s_m), MALLOC_CAP_SPIRAM);
    if (!s_lock || !s_m) { ESP_LOGE(TAG, "out of memory: no PSK Reporter uploads"); s_m = NULL; return; }
    char v[4];
    s_on = bridge_settings_get_str(NVS_ON, v, sizeof(v)) && v[0] == '1';
    if (!bridge_settings_get_str(NVS_ANT, s_ant, sizeof(s_ant))) s_ant[0] = '\0';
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
