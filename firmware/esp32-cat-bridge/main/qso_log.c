#include "qso_log.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "esp_flash.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_partition.h"
#include "esp_rom_crc.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

#include "bridge_config.h"
#include "ws_server.h"

static const char *TAG = "qso_log";

#define LOG_LABEL    "qsolog"
#define LOG_OFFSET   0xC00000
#define LOG_SIZE     0x100000
#define SLOT         256
#define SLOTS        (LOG_SIZE / SLOT)
#define MAGIC        0x31534F51u  // "QSO1"
#define DATA_MAX     (SLOT - 12)

typedef struct {
    uint32_t magic;
    uint16_t len;
    uint16_t reserved;
    uint32_t crc;
    char data[DATA_MAX];
} slot_t;

static const esp_partition_t *s_part;
static SemaphoreHandle_t s_lock;
static int s_next;   // the first empty slot
static int s_count;  // valid records

static bool slot_valid(const slot_t *s) {
    return s->magic == MAGIC && s->len > 0 && s->len <= DATA_MAX &&
           esp_rom_crc32_le(0, (const uint8_t *)s->data, s->len) == s->crc;
}

static const char *band_of(uint32_t hz) {
    static const struct { uint32_t lo, hi; const char *band; } B[] = {
        { 1800000, 2000000, "160m" }, { 3500000, 4000000, "80m" }, { 5250000, 5450000, "60m" }, { 7000000, 7300000, "40m" },
        { 10100000, 10150000, "30m" }, { 14000000, 14350000, "20m" }, { 18068000, 18168000, "17m" },
        { 21000000, 21450000, "15m" }, { 24890000, 24990000, "12m" }, { 28000000, 29700000, "10m" },
    };
    for (size_t i = 0; i < sizeof(B) / sizeof(B[0]); i++) if (hz >= B[i].lo && hz <= B[i].hi) return B[i].band;
    return "";
}

static int field(char *out, size_t cap, const char *name, const char *v) {
    if (!v || !v[0]) return 0;
    return snprintf(out, cap, "<%s:%u>%s ", name, (unsigned)strlen(v), v);
}

// One QSO as an ADIF record (without the header).
static int format(const qso_record_t *q, char *out, size_t cap) {
    char d_on[9], t_on[7], d_off[9], t_off[7], freq[16], ss[8], sr[8];
    struct tm tm;
    time_t t = (time_t)q->start_s;
    gmtime_r(&t, &tm);
    strftime(d_on, sizeof(d_on), "%Y%m%d", &tm);
    strftime(t_on, sizeof(t_on), "%H%M%S", &tm);
    t = (time_t)q->end_s;
    gmtime_r(&t, &tm);
    strftime(d_off, sizeof(d_off), "%Y%m%d", &tm);
    strftime(t_off, sizeof(t_off), "%H%M%S", &tm);
    snprintf(freq, sizeof(freq), "%.6f", (q->dial_hz + q->tx_hz) / 1e6);
    snprintf(ss, sizeof(ss), "%+03d", q->rst_sent);
    snprintf(sr, sizeof(sr), "%+03d", q->rst_rcvd);
    int n = 0;
    n += field(out + n, cap - n, "CALL", q->call);
    n += field(out + n, cap - n, "GRIDSQUARE", q->grid);
    n += field(out + n, cap - n, "MODE", "FT8");
    n += field(out + n, cap - n, "QSO_DATE", d_on);
    n += field(out + n, cap - n, "TIME_ON", t_on);
    n += field(out + n, cap - n, "QSO_DATE_OFF", d_off);
    n += field(out + n, cap - n, "TIME_OFF", t_off);
    n += field(out + n, cap - n, "BAND", band_of(q->dial_hz));
    n += field(out + n, cap - n, "FREQ", freq);
    n += field(out + n, cap - n, "RST_SENT", ss);
    n += field(out + n, cap - n, "RST_RCVD", sr);
    n += field(out + n, cap - n, "STATION_CALLSIGN", q->station);
    n += field(out + n, cap - n, "OPERATOR", q->station);
    n += field(out + n, cap - n, "MY_GRIDSQUARE", q->my_grid);
    n += field(out + n, cap - n, "COMMENT", "bridge standalone");
    n += snprintf(out + n, cap - n, "<EOR>");
    return n;
}

bool qso_log_append(const qso_record_t *q) {
    if (!s_part) return false;
    slot_t s;
    memset(&s, 0xFF, sizeof(s));
    int n = format(q, s.data, sizeof(s.data));
    if (n <= 0 || n >= DATA_MAX) return false;
    s.magic = MAGIC;
    s.len = (uint16_t)n;
    s.reserved = 0;
    s.crc = esp_rom_crc32_le(0, (const uint8_t *)s.data, n);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    bool ok = s_next < SLOTS && esp_partition_write(s_part, (size_t)s_next * SLOT, &s, sizeof(s)) == ESP_OK;
    if (ok) { s_next++; s_count++; }
    xSemaphoreGive(s_lock);
    if (ok) ESP_LOGI(TAG, "logged %s (%d records)", q->call, s_count);
    else ESP_LOGE(TAG, "could not log %s%s", q->call, s_next >= SLOTS ? ": the log is full" : "");
    return ok;
}

int qso_log_count(void) { return s_count; }

// Calls each(record, len, ctx) for the valid records from slot `from`.
static void scan(int from, void (*each)(const char *, int, void *), void *ctx) {
    slot_t s;
    for (int i = from; i < s_next; i++) {
        if (esp_partition_read(s_part, (size_t)i * SLOT, &s, sizeof(s)) != ESP_OK) continue;
        if (slot_valid(&s)) each(s.data, s.len, ctx);
    }
}

typedef struct { httpd_req_t *req; bool json; int n; esp_err_t err; } out_t;

static void send_record(const char *data, int len, void *ctx) {
    out_t *o = ctx;
    if (o->err != ESP_OK) return;
    if (o->json) {
        char esc[DATA_MAX * 2 + 4];
        int k = 0;
        esc[k++] = o->n ? ',' : ' ';
        esc[k++] = '"';
        for (int i = 0; i < len; i++) {
            if (data[i] == '"' || data[i] == '\\') esc[k++] = '\\';
            esc[k++] = data[i];
        }
        esc[k++] = '"';
        o->err = httpd_resp_send_chunk(o->req, esc, k);
    } else {
        o->err = httpd_resp_send_chunk(o->req, data, len);
        if (o->err == ESP_OK) o->err = httpd_resp_send_chunk(o->req, "\n", 1);
    }
    o->n++;
}

static esp_err_t adi_get(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    if (!s_part) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "no QSO log partition");
    httpd_resp_set_type(req, "text/plain");
    httpd_resp_set_hdr(req, "Content-Disposition", "attachment; filename=\"bridge-ft8.adi\"");
    char head[160];
    int n = snprintf(head, sizeof(head),
                     "Signal-Decoder bridge, standalone FT8\n<ADIF_VER:5>3.1.4 <PROGRAMID:21>Signal-Decoder bridge "
                     "<PROGRAMVERSION:%u>%s <EOH>\n", (unsigned)strlen(BRIDGE_FIRMWARE_VERSION), BRIDGE_FIRMWARE_VERSION);
    if (httpd_resp_send_chunk(req, head, n) != ESP_OK) return ESP_FAIL;
    out_t o = { req, false, 0, ESP_OK };
    xSemaphoreTake(s_lock, portMAX_DELAY);
    scan(0, send_record, &o);
    xSemaphoreGive(s_lock);
    return o.err == ESP_OK ? httpd_resp_send_chunk(req, NULL, 0) : ESP_FAIL;
}

static esp_err_t log_get(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    httpd_resp_set_type(req, "application/json");
    char q[32], v[8];
    int last = 50;
    if (httpd_req_get_url_query_str(req, q, sizeof(q)) == ESP_OK && httpd_query_key_value(q, "last", v, sizeof(v)) == ESP_OK)
        last = atoi(v) > 0 ? atoi(v) : 50;
    char head[64];
    int n = snprintf(head, sizeof(head), "{\"count\":%d,\"capacity\":%d,\"records\":[", s_count, SLOTS);
    if (httpd_resp_send_chunk(req, head, n) != ESP_OK) return ESP_FAIL;
    out_t o = { req, true, 0, ESP_OK };
    if (s_part) {
        xSemaphoreTake(s_lock, portMAX_DELAY);
        scan(s_next > last ? s_next - last : 0, send_record, &o);
        xSemaphoreGive(s_lock);
    }
    if (o.err != ESP_OK || httpd_resp_send_chunk(req, "]}", 2) != ESP_OK) return ESP_FAIL;
    return httpd_resp_send_chunk(req, NULL, 0);
}

void qso_log_start(void) {
    s_lock = xSemaphoreCreateMutex();
    s_part = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_ANY, LOG_LABEL);
    if (!s_part) {
        // The table on the board predates the log: claim the space after the last partition.
        esp_err_t e = esp_partition_register_external(esp_flash_default_chip, LOG_OFFSET, LOG_SIZE, LOG_LABEL,
                                                      ESP_PARTITION_TYPE_DATA, 0x41, &s_part);
        if (e != ESP_OK) { ESP_LOGE(TAG, "no room for the QSO log (%s)", esp_err_to_name(e)); s_part = NULL; }
    }
    if (s_part) {
        // The first never-written slot ends the log; count the valid ones before it.
        slot_t *s = heap_caps_malloc(sizeof(slot_t), MALLOC_CAP_SPIRAM);
        if (s && esp_partition_read(s_part, 0, s, sizeof(*s)) == ESP_OK && s->magic != MAGIC && s->magic != 0xFFFFFFFFu) {
            // Never used for the log, and not erased: slots can only be written over erased flash.
            ESP_LOGW(TAG, "first use: erasing the QSO log area");
            esp_partition_erase_range(s_part, 0, LOG_SIZE);
        }
        for (s_next = 0; s && s_next < SLOTS; s_next++) {
            if (esp_partition_read(s_part, (size_t)s_next * SLOT, s, sizeof(*s)) != ESP_OK) break;
            if (s->magic == 0xFFFFFFFFu) break;
            if (slot_valid(s)) s_count++;
        }
        free(s);
        ESP_LOGI(TAG, "QSO log: %d records, %d free slots", s_count, SLOTS - s_next);
    }
    httpd_handle_t server = ws_server_get_httpd();
    httpd_uri_t adi = { .uri = "/ft8/log.adi", .method = HTTP_GET, .handler = adi_get };
    httpd_uri_t log = { .uri = "/ft8/log", .method = HTTP_GET, .handler = log_get };
    if (httpd_register_uri_handler(server, &adi) != ESP_OK || httpd_register_uri_handler(server, &log) != ESP_OK)
        ESP_LOGE(TAG, "could not register /ft8/log");
}
