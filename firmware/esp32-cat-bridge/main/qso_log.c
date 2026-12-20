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
#include "bridge_settings.h"
#include "qso_adif.h"
#include "ws_server.h"

static const char *TAG = "qso_log";

#define LOG_LABEL    "qsolog"
#define LOG_OFFSET   0xC00000
#define LOG_SIZE     0x100000
#define SLOT         512  // a record is ~300 bytes (test/qso_adif_test.c); 256 held none
#define SLOTS        (LOG_SIZE / SLOT)
#define MAGIC        0x31534F51u  // "QSO1"
#define VOID         0x00000000u  // a record replaced by a later one (its magic cleared, no erase)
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
// The newest export by the page (GET /ft8/log.adi?mark=1, UTC s, NVS), and how many records ended since
#define NVS_EXPORTED "adif_last"
static int64_t s_exported_s;
static int s_new;

static bool slot_valid(const slot_t *s) {
    return s->magic == MAGIC && s->len > 0 && s->len <= DATA_MAX &&
           esp_rom_crc32_le(0, (const uint8_t *)s->data, s->len) == s->crc;
}

// A record's end (its QSO_DATE_OFF and TIME_OFF), UTC s; 0 when it has none.
static int64_t record_end_s(const char *data, int len) {
    char r[DATA_MAX + 1];
    if (len > DATA_MAX) len = DATA_MAX;
    memcpy(r, data, len);
    r[len] = '\0';
    const char *d = strstr(r, "<QSO_DATE_OFF:8>"), *t = strstr(r, "<TIME_OFF:6>");
    if (!d || !t) return 0;
    d += 16;
    t += 12;
    int y = (d[0] - '0') * 1000 + (d[1] - '0') * 100 + (d[2] - '0') * 10 + (d[3] - '0');
    int mo = (d[4] - '0') * 10 + (d[5] - '0'), dd = (d[6] - '0') * 10 + (d[7] - '0');
    int hh = (t[0] - '0') * 10 + (t[1] - '0'), mi = (t[2] - '0') * 10 + (t[3] - '0'), ss = (t[4] - '0') * 10 + (t[5] - '0');
    // days from 1970-01-01 (the civil calendar, H. Hinnant's days_from_civil)
    y -= mo <= 2;
    const int era = (y >= 0 ? y : y - 399) / 400, yoe = y - era * 400;
    const int doy = (153 * (mo + (mo > 2 ? -3 : 9)) + 2) / 5 + dd - 1, doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    const int64_t days = (int64_t)era * 146097 + doe - 719468;
    return days * 86400 + hh * 3600 + mi * 60 + ss;
}

bool qso_log_append(const qso_record_t *q) {
    if (!s_part) return false;
    slot_t s;
    memset(&s, 0xFF, sizeof(s));
    int n = qso_adif_format(q, s.data, sizeof(s.data));
    if (n <= 0) { ESP_LOGE(TAG, "could not log %s: the record does not fit a slot", q->call); return false; }
    s.magic = MAGIC;
    s.len = (uint16_t)n;
    s.reserved = 0;
    s.crc = esp_rom_crc32_le(0, (const uint8_t *)s.data, n);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    bool ok = s_next < SLOTS && esp_partition_write(s_part, (size_t)s_next * SLOT, &s, sizeof(s)) == ESP_OK;
    if (ok) { s_next++; s_count++; if (q->end_s >= s_exported_s) s_new++; }
    xSemaphoreGive(s_lock);
    if (ok) ESP_LOGI(TAG, "logged %s (%d records)", q->call, s_count);
    else ESP_LOGE(TAG, "could not log %s%s", q->call, s_next >= SLOTS ? ": the log is full" : "");
    return ok;
}

int qso_log_count(void) { return s_count; }

bool qso_log_void(const char *call, int64_t start_s, bool but_newest) {
    if (!s_part) return false;
    // the record's identity as qso_adif.c writes it: its call, date and time on
    char who[24], when[48], d[9], t[7];
    struct tm tm;
    time_t ts = (time_t)start_s;
    gmtime_r(&ts, &tm);
    strftime(d, sizeof(d), "%Y%m%d", &tm);
    strftime(t, sizeof(t), "%H%M%S", &tm);
    snprintf(who, sizeof(who), "<CALL:%u>%s ", (unsigned)strlen(call), call);
    snprintf(when, sizeof(when), "<QSO_DATE:8>%s <TIME_ON:6>%s ", d, t);
    slot_t *s = heap_caps_malloc(sizeof(slot_t), MALLOC_CAP_SPIRAM);
    if (!s) return false;
    bool done = false;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    for (int i = s_next - (but_newest ? 2 : 1); i >= 0 && !done; i--) {
        if (esp_partition_read(s_part, (size_t)i * SLOT, s, sizeof(*s)) != ESP_OK || !slot_valid(s)) continue;
        s->data[s->len < DATA_MAX ? s->len : DATA_MAX - 1] = '\0';
        if (strncmp(s->data, who, strlen(who)) || !strstr(s->data, when)) continue;
        const uint32_t v = VOID;
        if (esp_partition_write(s_part, (size_t)i * SLOT, &v, sizeof(v)) == ESP_OK) {
            s_count--;
            if (record_end_s(s->data, s->len) >= s_exported_s && s_new > 0) s_new--;
            done = true;
        }
    }
    xSemaphoreGive(s_lock);
    free(s);
    if (done) ESP_LOGI(TAG, "voided %s at %s %s (replaced)", call, d, t);
    return done;
}

// Calls each(record, len, ctx) for the valid records from slot `from`.
static void scan(int from, void (*each)(const char *, int, void *), void *ctx) {
    slot_t s;
    for (int i = from; i < s_next; i++) {
        if (esp_partition_read(s_part, (size_t)i * SLOT, &s, sizeof(s)) != ESP_OK) continue;
        if (slot_valid(&s)) each(s.data, s.len, ctx);
    }
}

typedef struct { httpd_req_t *req; bool json; int n; esp_err_t err; int64_t since; } out_t;

static void count_new(const char *data, int len, void *ctx) {
    if (record_end_s(data, len) >= s_exported_s) (*(int *)ctx)++;
}

static void send_record(const char *data, int len, void *ctx) {
    out_t *o = ctx;
    if (o->err != ESP_OK) return;
    if (o->since && record_end_s(data, len) < o->since) return;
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

// GET /ft8/log.adi[?since=S][&mark=1]: the records that ended at S (UTC s) or later ("last": since the
// newest marked export), all without; mark: this export becomes the newest (the page's Export buttons).
static esp_err_t adi_get(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    if (!s_part) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "no QSO log partition");
    char q[64], v[24];
    int64_t since = 0;
    bool mark = false;
    if (httpd_req_get_url_query_str(req, q, sizeof(q)) == ESP_OK) {
        if (httpd_query_key_value(q, "since", v, sizeof(v)) == ESP_OK) since = !strcmp(v, "last") ? s_exported_s : strtoll(v, NULL, 10);
        mark = httpd_query_key_value(q, "mark", v, sizeof(v)) == ESP_OK && !strcmp(v, "1");
    }
    if (since < 0) since = 0;
    const int64_t now = (int64_t)time(NULL);
    char fname[80] = "attachment; filename=\"bridge-ft8.adi\"";
    if (since) {
        struct tm tm;
        time_t ts = (time_t)since;
        gmtime_r(&ts, &tm);
        strftime(fname, sizeof(fname), "attachment; filename=\"bridge-ft8-since-%Y%m%d-%H%M.adi\"", &tm);
    }
    httpd_resp_set_type(req, "text/plain");
    httpd_resp_set_hdr(req, "Content-Disposition", fname);
    char head[160];
    int n = snprintf(head, sizeof(head),
                     "Signal-Decoder bridge, standalone FT8\n<ADIF_VER:5>3.1.4 <PROGRAMID:21>Signal-Decoder bridge "
                     "<PROGRAMVERSION:%u>%s <EOH>\n", (unsigned)strlen(BRIDGE_FIRMWARE_VERSION), BRIDGE_FIRMWARE_VERSION);
    if (httpd_resp_send_chunk(req, head, n) != ESP_OK) return ESP_FAIL;
    out_t o = { req, false, 0, ESP_OK, since };
    xSemaphoreTake(s_lock, portMAX_DELAY);
    scan(0, send_record, &o);
    xSemaphoreGive(s_lock);
    if (o.err != ESP_OK || httpd_resp_send_chunk(req, NULL, 0) != ESP_OK) return ESP_FAIL;
    if (mark && now > 1700000000) {   // sent whole, with the clock set: the newest export
        char sv[24];
        snprintf(sv, sizeof(sv), "%lld", (long long)now);
        bridge_settings_set_str(NVS_EXPORTED, sv);
        xSemaphoreTake(s_lock, portMAX_DELAY);
        s_exported_s = now;
        s_new = 0;
        scan(0, count_new, &s_new);   // a QSO that ended within this second
        xSemaphoreGive(s_lock);
        ESP_LOGI(TAG, "ADIF export of %d records since %lld marked", o.n, (long long)since);
    }
    return ESP_OK;
}

static esp_err_t log_get(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    httpd_resp_set_type(req, "application/json");
    char q[32], v[8];
    int last = 50;
    if (httpd_req_get_url_query_str(req, q, sizeof(q)) == ESP_OK && httpd_query_key_value(q, "last", v, sizeof(v)) == ESP_OK)
        last = atoi(v) > 0 ? atoi(v) : 50;
    char head[112];
    int n = snprintf(head, sizeof(head), "{\"count\":%d,\"capacity\":%d,\"last_export\":%lld,\"new\":%d,\"records\":[", s_count,
                     SLOTS, (long long)s_exported_s, s_new);
    if (httpd_resp_send_chunk(req, head, n) != ESP_OK) return ESP_FAIL;
    out_t o = { req, true, 0, ESP_OK, 0 };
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
        if (s && esp_partition_read(s_part, 0, s, sizeof(*s)) == ESP_OK && s->magic != MAGIC && s->magic != VOID &&
            s->magic != 0xFFFFFFFFu) {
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
        char sv[24];
        if (bridge_settings_get_str(NVS_EXPORTED, sv, sizeof(sv))) s_exported_s = strtoll(sv, NULL, 10);
        scan(0, count_new, &s_new);
        ESP_LOGI(TAG, "QSO log: %d records (%d since the last export), %d free slots", s_count, s_new, SLOTS - s_next);
    }
    httpd_handle_t server = ws_server_get_httpd();
    httpd_uri_t adi = { .uri = "/ft8/log.adi", .method = HTTP_GET, .handler = adi_get };
    httpd_uri_t log = { .uri = "/ft8/log", .method = HTTP_GET, .handler = log_get };
    if (ws_server_register_on(server, &adi) != ESP_OK || ws_server_register_on(server, &log) != ESP_OK)
        ESP_LOGE(TAG, "could not register /ft8/log");
}
