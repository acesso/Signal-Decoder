// The SPI link to the bridge v3 FPGA (fpga_link.h).
#include "fpga_link.h"
#include "task_util.h"

#include <inttypes.h>
#include <math.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/param.h>
#include <sys/time.h>

#include "bridge_config.h"
#include "bridge_state.h"
#include "bridge_settings.h"
#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_memory_utils.h"
#include "esp_timer.h"
#include "fpga_ft8.h"
#include "driver/spi_master.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "ws_server.h"

static const char *TAG = "fpga_link";

#define MAX_DATA 63   // fpga_link_read/write; longer reads: fpga_link_read_dma
#define MAX_DMA  4096

static spi_device_handle_t s_dev;
static int s_sclk_hz = FPGA_LINK_SCLK_HZ;   // FPGA_LINK_SCLK_FAST_HZ for design 0.17 and later
static SemaphoreHandle_t s_lock;
static SemaphoreHandle_t s_port_lock;   // PORT_SEL and the reads after it (fpga_link_port_take)
static SemaphoreHandle_t s_window_lock; // TRK_ADDR and the TRK_DATA bytes after it (fpga_link_window_take)
static atomic_bool s_present;
static atomic_uint s_reads, s_read_errors;

// The bus uses DMA (long reads, fpga_link_read_dma): its buffers must be internal RAM and the receive
// buffer word-aligned, or the driver allocates bounce buffers for every transfer. These two are
// (the callers' stacks may be in PSRAM); s_lock guards them.
static DRAM_ATTR uint8_t s_tx[MAX_DATA + 1] __attribute__((aligned(4)));
static DRAM_ATTR uint8_t s_rx[MAX_DATA + 1] __attribute__((aligned(4)));

static esp_err_t xfer(uint8_t first, const uint8_t *out, uint8_t *in, size_t n) {
    if (!s_dev || n > MAX_DATA) return ESP_ERR_INVALID_STATE;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_tx[0] = first;
    if (out) memcpy(s_tx + 1, out, n);
    else memset(s_tx + 1, 0, n);
    spi_transaction_t t = { .length = 8 * (n + 1), .tx_buffer = s_tx, .rx_buffer = in ? s_rx : NULL };
    esp_err_t err = spi_device_polling_transmit(s_dev, &t);
    if (err == ESP_OK && in) memcpy(in, s_rx + 1, n);
    xSemaphoreGive(s_lock);
    return err;
}

esp_err_t fpga_link_read_dma(uint8_t addr, uint8_t *buf, size_t n) {
    if (!s_dev || n > MAX_DMA || ((uintptr_t)buf & 3) || !esp_ptr_dma_capable(buf)) return ESP_ERR_INVALID_ARG;
    atomic_fetch_add(&s_reads, 1);
    // one buffer both ways: only the address byte is sent for a read (the FPGA ignores the rest),
    // and the transmit side fetches each byte before the receive side writes it
    buf[0] = addr & 0x7F;
    spi_transaction_t t = { .length = 8 * (n + 1), .tx_buffer = buf, .rx_buffer = buf };
    xSemaphoreTake(s_lock, portMAX_DELAY);
    esp_err_t err = spi_device_polling_transmit(s_dev, &t);
    xSemaphoreGive(s_lock);
    if (err != ESP_OK) atomic_fetch_add(&s_read_errors, 1);
    return err;
}

esp_err_t fpga_link_read(uint8_t addr, uint8_t *buf, size_t n) {
    atomic_fetch_add(&s_reads, 1);
    esp_err_t err = xfer(addr & 0x7F, NULL, buf, n);
    if (err != ESP_OK) atomic_fetch_add(&s_read_errors, 1);
    return err;
}

esp_err_t fpga_link_write(uint8_t addr, const uint8_t *buf, size_t n) {
    return xfer(addr | 0x80, buf, NULL, n);
}

void fpga_link_port_take(uint8_t sel) {
    xSemaphoreTake(s_port_lock, portMAX_DELAY);
    fpga_link_write(0x5F, &sel, 1);
}

void fpga_link_port_give(void) { xSemaphoreGive(s_port_lock); }

void fpga_link_window_take(void) { xSemaphoreTake(s_window_lock, portMAX_DELAY); }
void fpga_link_window_give(void) { xSemaphoreGive(s_window_lock); }

bool fpga_link_present(void) { return atomic_load(&s_present); }

static uint32_t be(const uint8_t *p, int n) {
    uint32_t v = 0;
    for (int i = 0; i < n; i++) v = (v << 8) | p[i];
    return v;
}

static int32_t s24(const uint8_t *p) {
    int32_t v = (int32_t)be(p, 3);
    return (v & 0x800000) ? v - 0x1000000 : v;
}

static esp_err_t status_get(httpd_req_t *req) {
    uint8_t r[0x12] = { 0 };   // 0x00..0x11: ID, version, frames, status, rate, last I/Q
    bool ok = fpga_link_read(0x00, r, sizeof(r)) == ESP_OK;
    bool present = ok && r[0] == 0x42 && r[1] == 0x33;
    atomic_store(&s_present, present);

    // scratch round trip: a value that changes on every request
    static uint8_t probe = 0x5A;
    probe = (uint8_t)(probe * 37 + 11);
    uint8_t back = (uint8_t)~probe;
    bool scratch_ok = present && fpga_link_write(0x20, &probe, 1) == ESP_OK &&
                      fpga_link_read(0x20, &back, 1) == ESP_OK && back == probe;

    char body[512];
    int n = snprintf(body, sizeof(body),
        "{\"present\":%s,\"id\":\"%c%c\",\"version\":\"%u.%u\",\"frames\":%lu,"
        "\"bclk\":%s,\"frames_last_s\":%s,\"pll_locked\":%s,\"status\":%u,"
        "\"frame_rate\":%lu,\"last_i\":%ld,\"last_q\":%ld,\"scratch_ok\":%s,"
        "\"sclk_hz\":%d,\"reads\":%u,\"read_errors\":%u}",
        present ? "true" : "false",
        (r[0] >= 0x20 && r[0] < 0x7F) ? r[0] : '?', (r[1] >= 0x20 && r[1] < 0x7F) ? r[1] : '?',
        r[2], r[3], (unsigned long)be(r + 4, 4),
        (r[8] & 1) ? "true" : "false", (r[8] & 2) ? "true" : "false", (r[8] & 8) ? "true" : "false", r[8],
        (unsigned long)be(r + 9, 3), (long)s24(r + 0x0C), (long)s24(r + 0x0F),
        scratch_ok ? "true" : "false", s_sclk_hz,
        atomic_load(&s_reads), atomic_load(&s_read_errors));
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, body, n);
}

// ── The SD recorder (FPGA v0.3, rtl/sd_rec.v) ───────────────────────────────

#define REC_FPS        82        // frames per data sector
#define REC_FIFO       8192      // frames
#define REC_FIRST_LBA  2048      // sessions start 1 MB in, each on a 1 MB boundary
#define NVS_REC_LBA    "rec_lba"
#define NVS_REC_SESS   "rec_sess"

static const char *const REC_STATES[16] = { "off", "initializing", "ready", "recording", "stopping",
    "?5", "?6", "?7", "?8", "?9", "?10", "?11", "?12", "?13", "?14", "error" };
static const char *const REC_ERRS[] = { "", "CMD0 (no card?)", "CMD8 (not an SD v2 card)", "ACMD41 timeout",
    "CMD58", "CMD16", "CMD25", "data rejected", "busy timeout", "START before INIT" };

static esp_timer_handle_t s_rec_timer;
static _Atomic bool s_rec_pending;
static int64_t s_rec_at_us, s_rec_fired_us;  // the planned and the actual start, UTC µs
static uint32_t s_rec_session, s_rec_lba, s_rec_max;

static uint32_t nvs_u32(const char *key, uint32_t def) {
    char v[16];
    return bridge_settings_get_str(key, v, sizeof(v)) ? (uint32_t)strtoul(v, NULL, 10) : def;
}
static void nvs_set_u32(const char *key, uint32_t val) {
    char v[16];
    snprintf(v, sizeof(v), "%" PRIu32, val);
    bridge_settings_set_str(key, v);
}

static esp_err_t write_be(uint8_t addr, uint64_t v, int n) {
    uint8_t b[8];
    for (int i = 0; i < n; i++) b[i] = (uint8_t)(v >> (8 * (n - 1 - i)));
    return fpga_link_write(addr, b, n);
}

static int64_t utc_now_us(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (int64_t)tv.tv_sec * 1000000 + tv.tv_usec;
}

static void rec_fire(void *arg) {
    uint8_t cmd = 0x02;   // START
    fpga_link_write(0x22, &cmd, 1);
    s_rec_fired_us = utc_now_us();
    atomic_store(&s_rec_pending, false);
}

static esp_err_t rec_reply(httpd_req_t *req, int status_code, const char *msg) {
    uint8_t r[0x20] = { 0 };
    bool ok = fpga_link_read(0x00, r, sizeof(r)) == ESP_OK && r[0] == 0x42 && r[1] == 0x33;
    bool v03 = ok && (r[2] > 0 || r[3] >= 3);
    int st = r[0x12] & 0x0F;
    char body[768];
    int n = snprintf(body, sizeof(body),
        "{\"fpga\":%s,\"recorder\":%s,\"state\":\"%s\",\"err\":%u,\"err_text\":\"%s\",\"card_detect\":%u,"
        "\"sdhc\":%s,\"sectors\":%lu,\"dropped\":%lu,\"fifo_max\":%lu,\"fifo_size\":%d,\"frames_per_sector\":%d,"
        "\"session\":%lu,\"lba\":%lu,\"max_sectors\":%lu,\"start_pending\":%s,\"start_utc_us\":%lld,"
        "\"started_late_us\":%lld,\"next_lba\":%lu%s%s%s}",
        ok ? "true" : "false", v03 ? "true" : "false", REC_STATES[st], r[0x13],
        r[0x13] < sizeof(REC_ERRS) / sizeof(REC_ERRS[0]) ? REC_ERRS[r[0x13]] : "?", r[0x14] & 1,
        (r[0x14] & 2) ? "true" : "false", (unsigned long)be(r + 0x18, 4), (unsigned long)be(r + 0x1C, 4),
        (unsigned long)be(r + 0x15, 3), REC_FIFO, REC_FPS,
        (unsigned long)s_rec_session, (unsigned long)s_rec_lba, (unsigned long)s_rec_max,
        atomic_load(&s_rec_pending) ? "true" : "false", (long long)s_rec_at_us,
        (long long)(s_rec_fired_us ? s_rec_fired_us - s_rec_at_us : 0),
        (unsigned long)nvs_u32(NVS_REC_LBA, REC_FIRST_LBA),
        msg ? ",\"message\":\"" : "", msg ? msg : "", msg ? "\"" : "");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    httpd_resp_set_type(req, "application/json");
    if (status_code != 200) httpd_resp_set_status(req, "409 Conflict");
    return httpd_resp_send(req, body, n);
}

static esp_err_t rec_get(httpd_req_t *req) { return rec_reply(req, 200, NULL); }

static long json_num(const char *j, const char *key, long def) {
    char pat[24];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(j, pat);
    if (!p || !(p = strchr(p + strlen(pat), ':'))) return def;
    return strtol(p + 1, NULL, 10);
}

// POST /fpga-rec  {"init":true} | {"stop":true} | {"seconds":N, "align":S}
static esp_err_t rec_post(httpd_req_t *req) {
    char body[128] = { 0 };
    int len = httpd_req_recv(req, body, MIN(req->content_len, sizeof(body) - 1));
    if (len <= 0) return rec_reply(req, 409, "empty body");
    if (strstr(body, "\"init\"")) {
        uint8_t cmd = 0x01;
        fpga_link_write(0x22, &cmd, 1);
        vTaskDelay(pdMS_TO_TICKS(300));   // the card's power-up and ACMD41 loop
        return rec_reply(req, 200, "init sent");
    }
    if (strstr(body, "\"stop\"")) {
        if (atomic_exchange(&s_rec_pending, false)) esp_timer_stop(s_rec_timer);
        uint8_t cmd = 0x04;
        fpga_link_write(0x22, &cmd, 1);
        return rec_reply(req, 200, "stop sent");
    }
    long seconds = json_num(body, "seconds", 0), align = json_num(body, "align", 0);
    if (seconds <= 0 || seconds > 24 * 3600 || align < 0 || align > 3600) return rec_reply(req, 409, "want seconds 1..86400, align 0..3600");
    if (atomic_load(&s_rec_pending)) return rec_reply(req, 409, "a start is already pending");
    uint8_t r[0x15];
    if (fpga_link_read(0x00, r, sizeof(r)) != ESP_OK || (r[0x12] & 0x0F) != 2) return rec_reply(req, 409, "the recorder is not ready: POST {\"init\":true} first");
    uint32_t fs = be(r + 0x09, 3);
    if (fs < 8000) return rec_reply(req, 409, "no I/Q frames arriving");

    int64_t now = utc_now_us(), at = now + 300000;   // time for the registers to go in
    if (align > 0) at = (at + align * 1000000LL - 1) / (align * 1000000LL) * (align * 1000000LL);
    s_rec_session = nvs_u32(NVS_REC_SESS, 0) + 1;
    s_rec_lba = nvs_u32(NVS_REC_LBA, REC_FIRST_LBA);
    s_rec_max = (uint32_t)(((uint64_t)seconds * fs + REC_FPS - 1) / REC_FPS);
    if (write_be(0x24, s_rec_lba, 4) != ESP_OK || write_be(0x28, s_rec_max, 4) != ESP_OK ||
        write_be(0x2C, s_rec_session, 4) != ESP_OK || write_be(0x30, (uint64_t)at, 8) != ESP_OK)
        return rec_reply(req, 409, "SPI write failed");
    // the next session starts on the next 1 MB boundary after this one (header + data sectors)
    nvs_set_u32(NVS_REC_LBA, (s_rec_lba + 1 + s_rec_max + 2047) / 2048 * 2048);
    nvs_set_u32(NVS_REC_SESS, s_rec_session);
    s_rec_at_us = at;
    s_rec_fired_us = 0;
    if (!s_rec_timer) {
        const esp_timer_create_args_t a = { .callback = rec_fire, .name = "fpga_rec" };
        esp_timer_create(&a, &s_rec_timer);
    }
    atomic_store(&s_rec_pending, true);
    esp_timer_start_once(s_rec_timer, (uint64_t)(at - utc_now_us()));
    ESP_LOGI(TAG, "SD session %" PRIu32 ": %" PRIu32 " sectors from LBA %" PRIu32 ", starts in %lld ms",
             s_rec_session, s_rec_max, s_rec_lba, (long long)((at - now) / 1000));
    return rec_reply(req, 200, "start scheduled");
}

// Raw register access, for bench work:
//   GET  /fpga-reg?a=<addr>&n=<count>   -> {"a":64,"hex":"01040220..."}
//   POST /fpga-reg?a=<addr>&d=<hex bytes>   writes them from addr on
static int hexval(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static esp_err_t reg_req(httpd_req_t *req) {
    char q[160] = { 0 }, v[96] = { 0 };
    httpd_req_get_url_query_str(req, q, sizeof(q));
    long a = -1, n = 1;
    if (httpd_query_key_value(q, "a", v, sizeof(v)) == ESP_OK) a = strtol(v, NULL, 0);
    if (httpd_query_key_value(q, "n", v, sizeof(v)) == ESP_OK) n = strtol(v, NULL, 0);
    if (a < 0 || a > 0x7F || n < 1 || n > MAX_DATA) {
        httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "a: 0..0x7f, n: 1..32");
        return ESP_FAIL;
    }
    uint8_t buf[MAX_DATA];
    if (req->method == HTTP_POST) {
        v[0] = 0;
        httpd_query_key_value(q, "d", v, sizeof(v));
        size_t len = strlen(v);
        if (len == 0 || len % 2 || len / 2 > MAX_DATA) {
            httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "d: hex bytes");
            return ESP_FAIL;
        }
        for (size_t i = 0; i < len / 2; i++) {
            int hi = hexval(v[2 * i]), lo = hexval(v[2 * i + 1]);
            if (hi < 0 || lo < 0) {
                httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "d: hex bytes");
                return ESP_FAIL;
            }
            buf[i] = (uint8_t)(hi << 4 | lo);
        }
        if (fpga_link_write((uint8_t)a, buf, len / 2) != ESP_OK) {
            httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "SPI write failed");
            return ESP_FAIL;
        }
        n = (long)(len / 2);
    }
    if (fpga_link_read((uint8_t)a, buf, (size_t)n) != ESP_OK) {
        httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "SPI read failed");
        return ESP_FAIL;
    }
    char out[32 + 2 * MAX_DATA];
    int k = snprintf(out, sizeof(out), "{\"a\":%ld,\"hex\":\"", a);
    for (long i = 0; i < n; i++) k += snprintf(out + k, sizeof(out) - k, "%02x", buf[i]);
    snprintf(out + k, sizeof(out) - k, "\"}");
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, out);
}

// ── link test (hardware/bridge-v3/wiring.md, section 10, check 8) ─────────
// The link re-clocked to hz for n rounds, every other user of it waiting:
// each round reads ID, VERSION and FRAMES (the counter must never go back)
// and writes a new value to SCRATCH and reads it back. Then 4 MHz again.

static esp_err_t add_dev(int hz, int delay_ns) {
    spi_device_interface_config_t dev = {
        .mode = 0, .clock_speed_hz = hz, .spics_io_num = S3_FPGA_CS_PIN, .queue_size = 1,
        .input_delay_ns = delay_ns,   // MISO lags SCLK's falling edge (fpga_link.h)
    };
    return spi_bus_add_device(S3_FPGA_SPI_HOST, &dev, &s_dev);
}

static esp_err_t raw(uint8_t first, const uint8_t *out, uint8_t *in, size_t n) {
    uint8_t tx[12] __attribute__((aligned(4))) = { first }, rx[12] __attribute__((aligned(4)));
    if (out) memcpy(tx + 1, out, n);
    spi_transaction_t t = { .length = 8 * (n + 1), .tx_buffer = tx, .rx_buffer = rx };
    esp_err_t err = spi_device_polling_transmit(s_dev, &t);
    if (err == ESP_OK && in) memcpy(in, rx + 1, n);
    return err;
}

static bool flash_writer_present(void);

static esp_err_t link_test_post(httpd_req_t *req) {
    char body[96] = { 0 };
    httpd_req_recv(req, body, sizeof(body) - 1);
    const char *p = strstr(body, "\"hz\"");
    long hz = p && (p = strchr(p, ':')) ? strtol(p + 1, NULL, 10) : 0;
    p = strstr(body, "\"n\"");
    long n = p && (p = strchr(p, ':')) ? strtol(p + 1, NULL, 10) : 1000;
    p = strstr(body, "\"delay_ns\"");
    long dly = p && (p = strchr(p, ':')) ? strtol(p + 1, NULL, 10) : FPGA_LINK_DELAY_NS;
    if (hz < 100000 || hz > 20000000 || n < 1 || n > 20000 || dly < 0 || dly > 200)
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "hz 100000-20000000, n 1-20000, delay_ns 0-200");
    if (!s_dev) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "no link");
    uint32_t id_bad = 0, frames_back = 0, scratch_bad = 0, port_bad = 0, spi_err = 0, last = 0;
    bool port_test = flash_writer_present();   // the flash's page buffer (FL_DATA, a port): 0.9 and later
    int actual = 0;
    int64_t t0 = esp_timer_get_time();
    xSemaphoreTake(s_lock, portMAX_DELAY);
    spi_bus_remove_device(s_dev);
    esp_err_t e = add_dev((int)hz, (int)dly);
    if (e == ESP_OK) {
        spi_device_get_actual_freq(s_dev, &actual);
        for (long i = 0; i < n; i++) {
            uint8_t r[8], w = (uint8_t)(i * 37 + 11), b = 0;
            if (raw(0x00, NULL, r, 8) != ESP_OK) { spi_err++; continue; }
            if (r[0] != 0x42 || r[1] != 0x33) id_bad++;
            uint32_t f = be(r + 4, 4);
            if (i && f < last) frames_back++;
            last = f;
            if (raw(0xA0, &w, NULL, 1) != ESP_OK || raw(0x20, NULL, &b, 1) != ESP_OK) { spi_err++; continue; }
            if (b != w) scratch_bad++;
            if (port_test) {   // 8 bytes into the page buffer, read back in one transaction (a port read)
                uint8_t rw = 0x10, pat[8], got[8];
                for (int j = 0; j < 8; j++) pat[j] = (uint8_t)(i * 13 + j * 71 + 5);
                if (raw(0x80 | 0x22, &rw, NULL, 1) != ESP_OK || raw(0x80 | 0x23, pat, NULL, 8) != ESP_OK ||
                    raw(0x80 | 0x22, &rw, NULL, 1) != ESP_OK || raw(0x23, NULL, got, 8) != ESP_OK) { spi_err++; continue; }
                if (memcmp(pat, got, 8)) port_bad++;
            }
        }
        spi_bus_remove_device(s_dev);
    }
    if (add_dev(s_sclk_hz, FPGA_LINK_DELAY_NS) != ESP_OK) s_dev = NULL;
    xSemaphoreGive(s_lock);
    int64_t us = esp_timer_get_time() - t0;
    if (e != ESP_OK) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "could not re-clock the link");
    char out[256];
    snprintf(out, sizeof(out),
             "{\"hz\":%ld,\"delay_ns\":%ld,\"actual_khz\":%d,\"rounds\":%ld,\"id_bad\":%" PRIu32 ",\"frames_back\":%" PRIu32
             ",\"scratch_bad\":%" PRIu32 ",\"port_bad\":%" PRIu32 ",\"spi_errors\":%" PRIu32 ",\"ms\":%lld,\"ok\":%s}",
             hz, dly, actual, n, id_bad, frames_back, scratch_bad, port_bad, spi_err, (long long)(us / 1000),
             id_bad + frames_back + scratch_bad + port_bad + spi_err == 0 ? "true" : "false");
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, out);
}

// ── FPGA updates over the link (design 0.9 and later: flash_spi) ──────────
// The upload goes into the core board's configuration flash from address 0:
// the 64 KB blocks it needs erased first, then page by page as it arrives
// (pages of 0xFF skipped), then all of it read back and its CRC compared.
// The running design is untouched; the new one starts at the next
// reconfiguration (the Dock's reconfigure key, or a power cycle).

#define R_FL_STATE 0x12   // bit 0 busy, bit 1 error, bit 2 done
#define R_FL_ID    0x14
#define R_FL_CMD   0x22   // bit 0 erase 64 KB, 1 program, 2 read, 3 ID, 4 rewind
#define R_FL_DATA  0x23
#define R_FL_ADDR  0x24
#define FL_PAGE    256
#define FL_BLOCK   65536
#define FL_MAX     (2 * 1024 * 1024)
#define R_CAPS     0x4F   // 0.23: what the design has (bit 0 monitor, 1 slots, 2 FT8, 3 display, 4 ring)
#define R_KIND     0x5E   // 0.23: the design's kind (1 band)

static esp_err_t fl_cmd(uint8_t bits) { return fpga_link_write(R_FL_CMD, &bits, 1); }

static esp_err_t fl_addr(uint32_t a) {
    uint8_t b[3] = { (uint8_t)(a >> 16), (uint8_t)(a >> 8), (uint8_t)a };
    return fpga_link_write(R_FL_ADDR, b, 3);
}

// until the command finishes: ESP_OK; the flash's own timeout: ESP_FAIL; past timeout_ms: ESP_ERR_TIMEOUT
static esp_err_t fl_wait(int timeout_ms) {
    int64_t until = esp_timer_get_time() + (int64_t)timeout_ms * 1000;
    for (int n = 0;; n++) {
        uint8_t st = 0;
        if (fpga_link_read(R_FL_STATE, &st, 1) != ESP_OK) return ESP_FAIL;
        if (!(st & 1)) return (st & 2) ? ESP_FAIL : ESP_OK;
        if (esp_timer_get_time() > until) return ESP_ERR_TIMEOUT;
        if (n > 20) vTaskDelay(1);   // an erase takes a while: let the others run
    }
}

static esp_err_t fl_put_page(uint32_t a, const uint8_t *p) {
    esp_err_t e = fl_cmd(0x10);
    for (int i = 0; e == ESP_OK && i < FL_PAGE; i += 62) e = fpga_link_write(R_FL_DATA, p + i, MIN(62, FL_PAGE - i));
    if (e == ESP_OK) e = fl_addr(a);
    if (e == ESP_OK) e = fl_cmd(0x02);
    return e == ESP_OK ? fl_wait(100) : e;
}

static esp_err_t fl_get_page(uint32_t a, uint8_t *p) {
    esp_err_t e = fl_addr(a);
    if (e == ESP_OK) e = fl_cmd(0x04);
    if (e == ESP_OK) e = fl_wait(100);
    if (e == ESP_OK) e = fl_cmd(0x10);
    for (int i = 0; e == ESP_OK && i < FL_PAGE; i += 62) e = fpga_link_read(R_FL_DATA, p + i, MIN(62, FL_PAGE - i));
    return e;
}

static uint32_t crc32_upd(uint32_t c, const uint8_t *p, size_t n) {
    c = ~c;
    while (n--) {
        c ^= *p++;
        for (int k = 0; k < 8; k++) c = (c >> 1) ^ (0xEDB88320u & -(c & 1));
    }
    return ~c;
}

static bool flash_writer_present(void) {
    uint8_t id[4] = { 0 };
    return fpga_link_read(0x00, id, 4) == ESP_OK && id[0] == 0x42 && id[1] == 0x33 && (id[2] > 0 || id[3] >= 9);
}


// ── designs in the flash's slots (doc/plans/bridge-v3/MODE-DESIGNS.md) ──
// The configuration flash in 1 MB slots: slot 0 is the design the FPGA boots, 1..7 the designs kept
// to switch to. Each upload notes the design in a catalog (NVS "fslot<n>": name|version|crc|bytes|utc);
// a switch copies slot n over slot 0 (checked, erased, copied, verified) and the next
// reconfiguration (the Dock's KEY4 or a power cycle) starts it.
#define SLOT_BYTES (1024 * 1024)
#define NSLOTS     8
typedef struct { char name[16], version[8]; uint32_t crc, bytes; int64_t utc; } slot_info_t;

static bool slot_get(int n, slot_info_t *o) {
    char key[8], v[64];
    snprintf(key, sizeof key, "fslot%d", n);
    memset(o, 0, sizeof *o);
    if (!bridge_settings_get_str(key, v, sizeof v)) return false;
    char *f[5] = { 0 }, *p = v;
    for (int i = 0; i < 5 && p; i++) { f[i] = p; p = strchr(p, '|'); if (p) *p++ = '\0'; }
    if (!f[4]) return false;
    snprintf(o->name, sizeof o->name, "%s", f[0]);
    snprintf(o->version, sizeof o->version, "%s", f[1]);
    o->crc = (uint32_t)strtoul(f[2], NULL, 16);
    o->bytes = (uint32_t)strtoul(f[3], NULL, 10);
    o->utc = strtoll(f[4], NULL, 10);
    return o->bytes > 0;
}

static void slot_set(int n, const slot_info_t *i) {
    char key[8], v[64];
    snprintf(key, sizeof key, "fslot%d", n);
    snprintf(v, sizeof v, "%s|%s|%08" PRIx32 "|%" PRIu32 "|%lld", i->name, i->version, i->crc, i->bytes, (long long)i->utc);
    bridge_settings_set_str(key, v);
}

static int64_t utc_now_s(void) { struct timeval tv; gettimeofday(&tv, NULL); return tv.tv_sec; }

// one flash job at a time: an upload (ota_post) or a switch (copy_task)
static atomic_bool s_flash_busy;

static esp_err_t fl_get_page_r(uint32_t a, uint8_t *p);
static uint32_t flash_crc(uint32_t base, uint32_t len, uint8_t *page, volatile int *pct, int pct0, int pct1, const char **why) {
    uint32_t crc = 0;
    for (uint32_t a = 0; a < len; a += FL_PAGE) {
        if (fl_get_page_r(base + a, page) != ESP_OK) { *why = "read-back failed"; return 0; }   // retried: other link users
        crc = crc32_upd(crc, page, MIN(FL_PAGE, len - a));
        if (((a / FL_PAGE) & 63) == 63) { vTaskDelay(1); *pct = pct0 + (int)((int64_t)(pct1 - pct0) * a / len); }
    }
    return crc;
}

static struct {
    volatile int state;               // 0 idle, 1 checking, 2 erasing, 3 copying, 4 verifying, 5 done, 6 failed
    volatile int pct;
    int slot;
    char error[64];
    int64_t ms;
} s_copy = { .slot = -1 };
static const char *const COPY_STATE[] = { "idle", "checking", "erasing", "copying", "verifying", "done", "failed" };

// a page read or programmed, again on a link error (the deep FT8 pass's traffic: one copy failed after
// its erase, 2026-12-07)
static esp_err_t fl_get_page_r(uint32_t a, uint8_t *p) {
    esp_err_t e = ESP_FAIL;
    for (int t = 0; t < 3 && e != ESP_OK; t++) { if (t) vTaskDelay(1); e = fl_get_page(a, p); }
    return e;
}
static esp_err_t fl_put_page_r(uint32_t a, const uint8_t *p) {
    esp_err_t e = ESP_FAIL;
    for (int t = 0; t < 3 && e != ESP_OK; t++) { if (t) vTaskDelay(1); e = fl_put_page(a, p); }
    return e;
}

static void copy_task(void *arg) {
    int n = (int)(intptr_t)arg;
    int64_t t0 = esp_timer_get_time();
    slot_info_t info;
    const char *why = NULL;
    uint8_t *page = heap_caps_malloc(FL_PAGE, MALLOC_CAP_SPIRAM);
    if (!page) why = "no memory";
    if (!why && !slot_get(n, &info)) why = "the slot is empty";
    // the source first: a slot that does not read back its catalog's CRC never reaches slot 0
    if (!why) {
        s_copy.state = 1;
        uint32_t c = flash_crc((uint32_t)n * SLOT_BYTES, info.bytes, page, &s_copy.pct, 0, 25, &why);
        if (!why && c != info.crc) why = "the slot does not read back its catalog's CRC";
    }
    // erase, copy, verify; once more from the erase if any of it fails (slot 0 is not left half-written
    // by one bad moment on the link)
    for (int attempt = 0; attempt < 2 && !why; attempt++) {
        const char *w = NULL;
        s_copy.state = 2; s_copy.pct = 25;
        for (uint32_t a = 0; a < info.bytes && !w; a += FL_BLOCK)
            if (fl_addr(a) != ESP_OK || fl_cmd(0x01) != ESP_OK || fl_wait(4000) != ESP_OK) w = "erase failed";
        if (!w) {
            s_copy.state = 3; s_copy.pct = 30;
            for (uint32_t a = 0; a < info.bytes && !w; a += FL_PAGE) {
                if (fl_get_page_r((uint32_t)n * SLOT_BYTES + a, page) != ESP_OK) { w = "read failed"; break; }
                bool blank = true;
                for (int i = 0; i < FL_PAGE && blank; i++) blank = page[i] == 0xFF;
                if (!blank && fl_put_page_r(a, page) != ESP_OK) w = "program failed";
                if (((a / FL_PAGE) & 63) == 63) { vTaskDelay(1); s_copy.pct = 30 + (int)(55LL * a / info.bytes); }
            }
        }
        if (!w) {
            s_copy.state = 4;
            uint32_t c = flash_crc(0, info.bytes, page, &s_copy.pct, 85, 100, &w);
            if (!w && c != info.crc) w = "slot 0 does not read back what was copied";
        }
        if (!w) break;
        ESP_LOGW(TAG, "fpga-mode: slot %d to slot 0, attempt %d: %s", n, attempt + 1, w);
        if (attempt == 1) why = w;
    }
    free(page);
    s_copy.ms = (esp_timer_get_time() - t0) / 1000;
    if (why) {
        snprintf(s_copy.error, sizeof s_copy.error, "%s", why);
        s_copy.state = 6;
        ESP_LOGE(TAG, "fpga-mode: slot %d to slot 0: %s", n, why);
    } else {
        slot_set(0, &info);
        s_copy.state = 5; s_copy.pct = 100;
        ESP_LOGW(TAG, "fpga-mode: %s %s from slot %d is in slot 0 (%lld ms); it starts at the next reconfiguration",
                 info.name, info.version, n, (long long)s_copy.ms);
    }
    atomic_store(&s_flash_busy, false);
    vTaskDelete(NULL);
}

// GET /fpga-mode: the running design, the slots, the last switch; POST {"slot":n}: switch to slot n
static esp_err_t mode_get(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    char *b = heap_caps_malloc(2048, MALLOC_CAP_SPIRAM);
    if (!b) return httpd_resp_send_500(req);
    uint8_t id[4] = { 0 }, caps = 0, kind = 0;
    bool up = fpga_link_read(0x00, id, 4) == ESP_OK && id[0] == 0x42 && id[1] == 0x33;
    bool has_caps = up && (id[2] > 0 || id[3] >= 23);
    if (has_caps) { fpga_link_read(R_CAPS, &caps, 1); fpga_link_read(R_KIND, &kind, 1); }
    int p = snprintf(b, 2048, "{\"running\":");
    if (up) p += snprintf(b + p, 2048 - p, "{\"version\":\"%u.%u\",\"kind\":%u,\"caps\":%d}", id[2], id[3], kind, has_caps ? caps : -1);
    else p += snprintf(b + p, 2048 - p, "null");
    p += snprintf(b + p, 2048 - p, ",\"slots\":[");
    for (int n = 0; n < NSLOTS; n++) {
        slot_info_t i;
        if (slot_get(n, &i))
            p += snprintf(b + p, 2048 - p, "%s{\"slot\":%d,\"name\":\"%s\",\"version\":\"%s\",\"crc32\":\"%08" PRIx32 "\",\"bytes\":%" PRIu32 ",\"utc\":%lld}",
                          n ? "," : "", n, i.name, i.version, i.crc, i.bytes, (long long)i.utc);
        else p += snprintf(b + p, 2048 - p, "%s{\"slot\":%d,\"empty\":true}", n ? "," : "", n);
    }
    p += snprintf(b + p, 2048 - p, "],\"switch\":{\"state\":\"%s\",\"slot\":%d,\"pct\":%d,\"ms\":%lld,\"error\":\"%s\"}}",
                  COPY_STATE[s_copy.state], s_copy.slot, s_copy.pct, (long long)s_copy.ms, s_copy.error);
    httpd_resp_set_type(req, "application/json");
    esp_err_t e = httpd_resp_send(req, b, p);
    free(b);
    return e;
}

static esp_err_t mode_post(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    char body[64] = { 0 };
    if (httpd_req_recv(req, body, sizeof(body) - 1) <= 0) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "body");
    const char *sp = strstr(body, "\"slot\"");
    int n = sp && (sp = strchr(sp, ':')) ? atoi(sp + 1) : -1;
    slot_info_t i;
    if (n < 1 || n >= NSLOTS || !slot_get(n, &i)) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "a slot 1-7 with a design in it");
    if (!flash_writer_present()) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "the running design has no flash writer");
    bool idle = false;
    if (!atomic_compare_exchange_strong(&s_flash_busy, &idle, true)) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "the flash is busy (an upload or a switch)");
    s_copy.state = 1; s_copy.pct = 0; s_copy.slot = n; s_copy.error[0] = '\0'; s_copy.ms = 0;
    // below core 0's other tasks, as the uploads (they poll the FPGA too)
    if (task_create_caps(copy_task, "fpga_mode", 4096, (void *)(intptr_t)n, 1, NULL, 0, MALLOC_CAP_SPIRAM) != pdPASS) {
        atomic_store(&s_flash_busy, false);
        s_copy.state = 6;
        return httpd_resp_send_500(req);
    }
    return mode_get(req);
}

static esp_err_t ota_fail(httpd_req_t *req, const char *status, const char *why) {
    ESP_LOGE(TAG, "fpga-ota: %s", why);
    char b[160];
    snprintf(b, sizeof(b), "{\"ok\":false,\"error\":\"%s\"}", why);
    httpd_resp_set_status(req, status);
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, b);
}

static esp_err_t ota_post(httpd_req_t *req) {
    size_t len = req->content_len;
    // ?slot=n (0-7, default 0: the design the FPGA boots) &name= &version= (the catalog's)
    char q[96] = { 0 }, v[24];
    int slot = 0;
    slot_info_t info = { 0 };
    snprintf(info.name, sizeof info.name, "bridge");
    if (httpd_req_get_url_query_str(req, q, sizeof q) == ESP_OK) {
        if (httpd_query_key_value(q, "slot", v, sizeof v) == ESP_OK) slot = atoi(v);
        if (httpd_query_key_value(q, "name", v, sizeof v) == ESP_OK) snprintf(info.name, sizeof info.name, "%.15s", v);
        if (httpd_query_key_value(q, "version", v, sizeof v) == ESP_OK) snprintf(info.version, sizeof info.version, "%.7s", v);
    }
    if (slot < 0 || slot >= NSLOTS) return ota_fail(req, "400 Bad Request", "slot 0-7");
    const uint32_t base = (uint32_t)slot * SLOT_BYTES;
    if (len < FL_BLOCK || len > SLOT_BYTES) return ota_fail(req, "400 Bad Request", "the image is 64 KB to 1 MB (tools/fs2bin.ts: out/bridge.bin)");
    if (!flash_writer_present()) return ota_fail(req, "409 Conflict", "the running FPGA design has no flash writer (0.9 and later)");
    bool idle = false;
    if (!atomic_compare_exchange_strong(&s_flash_busy, &idle, true)) return ota_fail(req, "409 Conflict", "the flash is busy (a switch)");
    uint8_t jd[3] = { 0 };
    if (fl_cmd(0x08) != ESP_OK || fl_wait(100) != ESP_OK || fpga_link_read(R_FL_ID, jd, 3) != ESP_OK ||
        (jd[0] == 0x00 && jd[1] == 0x00) || (jd[0] == 0xFF && jd[1] == 0xFF))
        { atomic_store(&s_flash_busy, false); return ota_fail(req, "500 Internal Server Error", "the configuration flash does not answer"); }
    uint8_t *page = heap_caps_malloc(2 * FL_PAGE, MALLOC_CAP_SPIRAM);
    if (!page) { atomic_store(&s_flash_busy, false); return ota_fail(req, "500 Internal Server Error", "no memory"); }
    uint8_t *back = page + FL_PAGE;
    int64_t t0 = esp_timer_get_time();
    ESP_LOGW(TAG, "fpga-ota: %u bytes into slot %d, flash %02x %02x %02x: erasing", (unsigned)len, slot, jd[0], jd[1], jd[2]);
    // erase, program and verify poll the FPGA: below core 0's other tasks (they poll it too, and with
    // the httpd's priority above them the idle task starved: task watchdog), see clip_get
    UBaseType_t prio = uxTaskPriorityGet(NULL);
    vTaskPrioritySet(NULL, 1);
    const char *why = NULL;
    for (uint32_t a = 0; a < len && !why; a += FL_BLOCK)
        if (fl_addr(base + a) != ESP_OK || fl_cmd(0x01) != ESP_OK || fl_wait(4000) != ESP_OK) why = "erase failed";
    int64_t t_erase = esp_timer_get_time();
    uint32_t crc = 0, written = 0, skipped = 0;
    size_t got = 0, fill = 0;
    while (!why && got < len) {
        int n = httpd_req_recv(req, (char *)page + fill, MIN(FL_PAGE - fill, len - got));
        if (n == HTTPD_SOCK_ERR_TIMEOUT) continue;
        if (n <= 0) { why = "the upload broke off"; break; }
        crc = crc32_upd(crc, page + fill, n);
        got += n;
        fill += n;
        if (fill == FL_PAGE || got == len) {
            uint32_t a = (uint32_t)(got - fill);
            if (fill < FL_PAGE) memset(page + fill, 0xFF, FL_PAGE - fill);
            bool blank = true;
            for (int i = 0; i < FL_PAGE && blank; i++) blank = page[i] == 0xFF;
            if (blank) skipped++;
            else if (fl_put_page_r(base + a, page) != ESP_OK) why = "program failed";   // retried: other link users
            else written++;
            fill = 0;
            // over a fast link recv never waits and a page programs within fl_wait's
            // polls: sleep a tick now and then, or core 0's idle task starves (task watchdog, 5 s)
            if (((written + skipped) & 63) == 0) vTaskDelay(1);
        }
    }
    int64_t t_prog = esp_timer_get_time();
    uint32_t crc_back = 0;
    for (uint32_t a = 0; !why && a < len; a += FL_PAGE) {
        if (fl_get_page_r(base + a, back) != ESP_OK) { why = "read-back failed"; break; }
        crc_back = crc32_upd(crc_back, back, MIN(FL_PAGE, len - a));
        if (((a / FL_PAGE) & 63) == 63) vTaskDelay(1);   // as above
    }
    vTaskPrioritySet(NULL, prio);
    free(page);
    if (!why && crc_back != crc) why = "the flash does not read back what was sent";
    if (!why) { info.crc = crc; info.bytes = (uint32_t)len; info.utc = utc_now_s(); slot_set(slot, &info); }
    atomic_store(&s_flash_busy, false);
    if (why) return ota_fail(req, "500 Internal Server Error", why);
    int64_t t1 = esp_timer_get_time();
    ESP_LOGW(TAG, "fpga-ota: %u bytes written and verified (crc %08" PRIx32 "), %lld ms; it starts at the next reconfiguration",
             (unsigned)len, crc, (long long)((t1 - t0) / 1000));
    char b[480];
    snprintf(b, sizeof(b),
             "{\"ok\":true,\"slot\":%d,\"bytes\":%u,\"crc32\":\"%08" PRIx32 "\",\"flash_id\":\"%02x%02x%02x\",\"pages\":%" PRIu32
             ",\"blank_pages\":%" PRIu32 ",\"erase_ms\":%lld,\"program_ms\":%lld,\"verify_ms\":%lld,"
             "\"next\":\"%s\"}",
             slot, (unsigned)len, crc, jd[0], jd[1], jd[2], written, skipped, (long long)((t_erase - t0) / 1000),
             (long long)((t_prog - t_erase) / 1000), (long long)((t1 - t_prog) / 1000),
             slot ? "kept in its slot: switch to it on /mode (POST /fpga-mode)" : "press the Dock's reconfigure key or power-cycle to start it");
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, b);
}

// ── the I/Q ring in the DDR3 (design 0.11 and later: iq_ring) ─────────────
// The FPGA keeps the last 60 s of the WM8782's frames; the S3 reads them 128
// bytes (16 frames) at a time through RING_DATA. A frame is two int32 (I, Q,
// the 24-bit samples << 8), little-endian: a WAV's int32 stereo order.

#define R_FRAMES     0x04
#define R_RATE       0x09
#define R_RING_LOST  0x17
#define R_RING_DATA  0x1B
#define R_RING_CTRL  0x28   // bit 0 read 8 beats at RING_RD, bit 1 ring off
#define R_RING_STATE 0x29   // bit 0 calibrated, 1 a read pending, 2 DDR3 PLL locked, 3 running
#define R_RING_RD    0x2B
#define R_RING_HEAD  0x30   // HEAD, F0, ALIGN_FRAMES: 12 bytes
#define RING_BEATS   2880000u
#define RING_FRAMES  (2u * RING_BEATS)

typedef struct { uint8_t state; uint32_t head, f0, align, frames, rate; uint16_t lost; } ring_st_t;

static bool ring_present(void) {
    uint8_t id[4] = { 0 };
    return fpga_link_read(0x00, id, 4) == ESP_OK && id[0] == 0x42 && id[1] == 0x33 && (id[2] > 0 || id[3] >= 11);
}

static esp_err_t ring_state(ring_st_t *st) {
    uint8_t a[12], f[8], l[2];
    if (fpga_link_read(R_RING_STATE, &st->state, 1) != ESP_OK || fpga_link_read(R_RING_HEAD, a, 12) != ESP_OK ||
        fpga_link_read(R_FRAMES, f, 7) != ESP_OK || fpga_link_read(R_RING_LOST, l, 2) != ESP_OK)
        return ESP_FAIL;
    st->head = be(a, 4); st->f0 = be(a + 4, 4); st->align = be(a + 8, 4);
    st->frames = be(f, 4); st->rate = be(f + 5, 3); st->lost = (uint16_t)(l[0] << 8 | l[1]);
    return ESP_OK;
}

// 16 frames from ring block b (8 beats, b * 8 < RING_BEATS) into out[128]
static esp_err_t ring_block(uint32_t b, uint8_t *out) {
    uint32_t beat = b * 8;
    uint8_t rb[3] = { (uint8_t)(beat >> 16), (uint8_t)(beat >> 8), (uint8_t)beat }, go = 0x01, st = 0;
    if (fpga_link_write(R_RING_RD, rb, 3) != ESP_OK || fpga_link_write(R_RING_CTRL, &go, 1) != ESP_OK) return ESP_FAIL;
    for (int n = 0;; n++) {
        if (fpga_link_read(R_RING_STATE, &st, 1) != ESP_OK) return ESP_FAIL;
        if (!(st & 2)) break;
        if (n > 200) return ESP_ERR_TIMEOUT;
    }
    for (int i = 0; i < 128; i += 62)
        if (fpga_link_read(R_RING_DATA, out + i, MIN(62, 128 - i)) != ESP_OK) return ESP_FAIL;
    return ESP_OK;
}

// A stream from ring block b on (design 0.16): the FPGA keeps two 128-byte halves filled ahead,
// so RING_DATA reads on across blocks (and the ring's wrap) in long DMA transfers.
static bool ring_streams(void) {
    uint8_t id[4] = { 0 };
    return fpga_link_read(0x00, id, 4) == ESP_OK && id[0] == 0x42 && id[1] == 0x33 && (id[2] > 0 || id[3] >= 16);
}

#define SLOT_BASE  0x2C0000u    // the tracking slots' rings (0.18): 65536 beats each from here
#define SLOT_BEATS 65536u

// a region's first beat and its size in 8-beat blocks: 0 the I/Q ring, 1..4 tracking slot 0..3
static void region_of(uint8_t region, uint32_t *base, uint32_t *blocks) {
    if (region == 0) { *base = 0; *blocks = RING_BEATS / 8; }
    else { *base = SLOT_BASE + (region - 1u) * SLOT_BEATS; *blocks = SLOT_BEATS / 8; }
}

static esp_err_t ring_stream_start(uint8_t region, uint32_t b) {
    uint32_t base, blocks;
    region_of(region, &base, &blocks);
    uint32_t beat = base + (b % blocks) * 8;
    uint8_t rb[3] = { (uint8_t)(beat >> 16), (uint8_t)(beat >> 8), (uint8_t)beat }, st = 0;
    uint8_t go = (uint8_t)(0x05 | (region << 3));             // read + stream, the stream's region
    if (fpga_link_write(R_RING_RD, rb, 3) != ESP_OK || fpga_link_write(R_RING_CTRL, &go, 1) != ESP_OK) return ESP_FAIL;
    for (int n = 0;; n++) {                    // half 0 in (half 1 follows within a microsecond)
        if (fpga_link_read(R_RING_STATE, &st, 1) != ESP_OK) return ESP_FAIL;
        if (!(st & 2)) return ESP_OK;
        if (n > 200) return ESP_ERR_TIMEOUT;
    }
}

static bool ring_stream_underran(void) {
    uint8_t st = 0;
    return fpga_link_read(R_RING_STATE, &st, 1) != ESP_OK || (st & 0x10);
}

// the ring's read port is one: a reader holds it for its stream (the clip, the tracking slots)
static SemaphoreHandle_t s_ring_lock;
static DRAM_ATTR uint8_t s_ring_dma[32 * 128 + 4] __attribute__((aligned(4)));

esp_err_t fpga_link_ring_read(uint8_t region, uint32_t block, uint8_t *out, uint32_t nblocks, uint32_t *restarts) {
    if (!s_ring_lock || nblocks == 0) return ESP_ERR_INVALID_ARG;
    xSemaphoreTake(s_ring_lock, portMAX_DELAY);
    esp_err_t e = ring_stream_start(region, block);
    uint32_t retries = 0;
    for (uint32_t done = 0; done < nblocks && e == ESP_OK; ) {
        uint32_t nb = MIN(32u, nblocks - done);
        e = fpga_link_read_dma(R_RING_DATA, s_ring_dma, nb * 128);
        if (e == ESP_OK && ring_stream_underran()) {          // the FPGA fell behind: this chunk again
            if (++retries > 20) e = ESP_ERR_TIMEOUT;
            else e = ring_stream_start(region, block + done);
            continue;
        }
        if (e == ESP_OK) { memcpy(out + done * 128, s_ring_dma + 1, nb * 128); done += nb; }
    }
    xSemaphoreGive(s_ring_lock);
    if (restarts) *restarts += retries;
    return e;
}

bool fpga_link_ring_streams(void) { return ring_streams(); }

// the UTC (ms) of frame f, from the last align pulse; 0 when there was none
static int64_t frame_utc_ms(const ring_st_t *st, uint32_t f) {
    int64_t win_ms;
    float align_ms;
    if (!fpga_ft8_last_align(&win_ms, &align_ms) || !st->align) return 0;
    double at_mark = (double)st->align - align_ms * 96.0;     // the frame at the window start
    return win_ms + (int64_t)llround(((double)(int32_t)(f - (uint32_t)at_mark)) / 96.0);
}

static esp_err_t ring_get(httpd_req_t *req) {
    ring_st_t st;
    if (!ring_present() || ring_state(&st) != ESP_OK) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "needs FPGA design 0.11 or later");
    uint32_t have = st.head - st.f0;
    if (have > RING_FRAMES) have = RING_FRAMES;
    char b[360];
    snprintf(b, sizeof(b),
             "{\"calibrated\":%s,\"running\":%s,\"head\":%" PRIu32 ",\"f0\":%" PRIu32 ",\"frames\":%" PRIu32
             ",\"seconds\":%.1f,\"capacity_s\":%.1f,\"lost\":%u,\"align_frames\":%" PRIu32 ",\"head_utc_ms\":%lld,\"frame_rate\":%" PRIu32 "}",
             (st.state & 1) ? "true" : "false", (st.state & 8) ? "true" : "false", st.head, st.f0, st.frames,
             have / 96000.0, RING_FRAMES / 96000.0, st.lost, st.align, (long long)frame_utc_ms(&st, st.head), st.rate);
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, b);
}

// GET /fpga-iq-clip?seconds=S&ago=A: a WAV (2 x int32, 96 kHz) of S seconds ending A seconds ago
static esp_err_t clip_get(httpd_req_t *req) {
    char q[64] = { 0 }, v[16];
    double secs = 5, ago = 0;
    bool bits16 = false;               // ?bits=16: the top 16 bits of each sample (half the size)
    bool stream = true;                // ?stream=0: block by block even on 0.16+ (a check of the stream)
    if (httpd_req_get_url_query_str(req, q, sizeof(q)) == ESP_OK) {
        if (httpd_query_key_value(q, "seconds", v, sizeof(v)) == ESP_OK) secs = strtod(v, NULL);
        if (httpd_query_key_value(q, "ago", v, sizeof(v)) == ESP_OK) ago = strtod(v, NULL);
        if (httpd_query_key_value(q, "bits", v, sizeof(v)) == ESP_OK) bits16 = atoi(v) == 16;
        if (httpd_query_key_value(q, "stream", v, sizeof(v)) == ESP_OK) stream = atoi(v) != 0;
    }
    ring_st_t st;
    if (!ring_present() || ring_state(&st) != ESP_OK) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "needs FPGA design 0.11 or later");
    if (!(st.state & 8)) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "the ring is not running");
    uint32_t have = st.head - st.f0;
    if (have > RING_FRAMES - 4096) have = RING_FRAMES - 4096;      // keep clear of the frames being overwritten
    uint32_t want = (uint32_t)(secs * 96000), back = (uint32_t)(ago * 96000);
    if (secs <= 0 || secs > 60 || back >= have) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "seconds 0-60, ago within the ring");
    if (want > have - back) want = have - back;
    uint32_t end = st.head - back, start = end - want;
    uint32_t b0 = (start - st.f0) / 16, b1 = (end - st.f0 + 15) / 16;          // 16-frame blocks from f0
    uint32_t first = st.f0 + b0 * 16, n = (b1 - b0) * 16;
    // the WAV header
    uint8_t h[44] = { 'R', 'I', 'F', 'F', 0, 0, 0, 0, 'W', 'A', 'V', 'E', 'f', 'm', 't', ' ', 16, 0, 0, 0, 1, 0, 2, 0,
                      0x00, 0x77, 0x01, 0x00, 0x00, 0xB8, 0x0B, 0x00, 8, 0, 32, 0, 'd', 'a', 't', 'a', 0, 0, 0, 0 };
    uint32_t data = n * (bits16 ? 4 : 8), riff = data + 36;
    memcpy(h + 4, &riff, 4);
    memcpy(h + 40, &data, 4);
    if (bits16) {                      // byte rate 384000, block align 4, 16 bits
        uint32_t br = 384000;
        memcpy(h + 28, &br, 4);
        h[32] = 4; h[34] = 16;
    }
    char hdr[48];
    httpd_resp_set_type(req, "audio/wav");
    snprintf(hdr, sizeof(hdr), "%" PRIu32, first);
    httpd_resp_set_hdr(req, "X-IQ-First-Frame", hdr);
    char hdr2[24];
    snprintf(hdr2, sizeof(hdr2), "%lld", (long long)frame_utc_ms(&st, first));
    httpd_resp_set_hdr(req, "X-IQ-First-UTC-ms", hdr2);
    char cd[64];
    snprintf(cd, sizeof(cd), "attachment; filename=\"iq-%" PRIu32 ".wav\"", first);
    httpd_resp_set_hdr(req, "Content-Disposition", cd);
    if (httpd_resp_send_chunk(req, (const char *)h, sizeof(h)) != ESP_OK) return ESP_FAIL;
    // a stream (0.16): 32 blocks a read (fpga_link_ring_read), else block by block
    bool streamed = stream && ring_streams();
    uint8_t *buf = heap_caps_malloc(32 * 128, MALLOC_CAP_SPIRAM);
    if (!buf) return httpd_resp_send_chunk(req, NULL, 0);
    int64_t t0 = esp_timer_get_time();
    int fill = 0;
    esp_err_t e = ESP_OK;
    // the block reads poll the FPGA (~5 s of work per clip second) and never block: run them below
    // core 0's other tasks (they preempt at once and keep up) and pause each ~0.1 s so the idle task
    // (task watchdog) runs too
    UBaseType_t prio = uxTaskPriorityGet(NULL);
    vTaskPrioritySet(NULL, 1);
    uint32_t retries = 0;
    int64_t t_read = 0;                                          // in FPGA reads (the rest: sending)
    int64_t t_yield = esp_timer_get_time();
    if (streamed) {
        for (uint32_t b = b0; b < b1 && e == ESP_OK; ) {
            uint32_t nb = MIN(32u, b1 - b);
            int64_t tr = esp_timer_get_time();
            e = fpga_link_ring_read(0, b, buf, nb, &retries);
            t_read += esp_timer_get_time() - tr;
            if (e != ESP_OK) break;
            if (bits16)                  // 32 int32 a block -> their top halves, in place (forward: safe)
                for (uint32_t j = 0; j < nb * 32; j++) { buf[2 * j] = buf[4 * j + 2]; buf[2 * j + 1] = buf[4 * j + 3]; }
            e = httpd_resp_send_chunk(req, (const char *)buf, nb * (bits16 ? 64 : 128));
            b += nb;
            // a chunk polls ~3.5 ms; a tick asleep is 10 ms: once every 0.1 s, for the idle task (watchdog)
            if (esp_timer_get_time() - t_yield > 100000) { vTaskDelay(1); t_yield = esp_timer_get_time(); }
        }
        fill = 0;
    }
    for (uint32_t b = b0; !streamed && b < b1 && e == ESP_OK; b++) {
        uint8_t *blk = buf + fill * 128;
        e = ring_block(b % (RING_BEATS / 8), blk);
        if (e == ESP_OK && bits16) {   // 32 int32 -> their top halves, in place at the 64-byte slot
            uint8_t *o = buf + fill * 64;
            for (int k = 0; k < 32; k++) { o[2 * k] = blk[4 * k + 2]; o[2 * k + 1] = blk[4 * k + 3]; }
        }
        if (e == ESP_OK && ++fill == 32) { e = httpd_resp_send_chunk(req, (const char *)buf, 32 * (bits16 ? 64 : 128)); fill = 0; }
        if (((b - b0) & 127) == 127) vTaskDelay(1);
    }
    vTaskPrioritySet(NULL, prio);
    if (e == ESP_OK && fill) e = httpd_resp_send_chunk(req, (const char *)buf, fill * (bits16 ? 64 : 128));
    free(buf);
    ESP_LOGI(TAG, "iq clip: %" PRIu32 " frames from %" PRIu32 " in %lld ms%s%s (%" PRIu32 " restarts, %lld ms reading)", n, first,
             (long long)((esp_timer_get_time() - t0) / 1000), streamed ? ", streamed" : "", e == ESP_OK ? "" : " (cut short)", retries,
             (long long)(t_read / 1000));
    return httpd_resp_send_chunk(req, NULL, 0);
}

// GET /fpga-flash?addr=N: one page of the configuration flash, hex
static esp_err_t flash_page_get(httpd_req_t *req) {
    char q[48] = { 0 }, v[16] = { 0 };
    uint32_t a = 0;
    if (httpd_req_get_url_query_str(req, q, sizeof(q)) == ESP_OK && httpd_query_key_value(q, "addr", v, sizeof(v)) == ESP_OK)
        a = (uint32_t)strtoul(v, NULL, 0) & ~(uint32_t)(FL_PAGE - 1);
    if (!flash_writer_present()) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "needs FPGA design 0.9 or later");
    uint8_t p[FL_PAGE];
    if (fl_get_page(a, p) != ESP_OK) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "read failed");
    char out[32 + 2 * FL_PAGE];
    int k = snprintf(out, sizeof(out), "{\"addr\":%" PRIu32 ",\"hex\":\"", a);
    for (int i = 0; i < FL_PAGE; i++) k += snprintf(out + k, sizeof(out) - k, "%02x", p[i]);
    snprintf(out + k, sizeof(out) - k, "\"}");
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, out);
}

void fpga_link_clock_for(uint8_t major, uint8_t minor) {
    int want = (major > 0 || minor >= 17) ? FPGA_LINK_SCLK_FAST_HZ : FPGA_LINK_SCLK_HZ;
    if (!s_dev || want == s_sclk_hz) return;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    spi_bus_remove_device(s_dev);
    if (add_dev(want, FPGA_LINK_DELAY_NS) == ESP_OK) s_sclk_hz = want;
    else if (add_dev(s_sclk_hz, FPGA_LINK_DELAY_NS) != ESP_OK) s_dev = NULL;
    xSemaphoreGive(s_lock);
    ESP_LOGI(TAG, "link at %d Hz for design %u.%u", s_sclk_hz, major, minor);
}

// the receive side's VFO: CAT's, else the manual one (fpga_link.h)
static atomic_uint s_manual_vfo_hz;
static atomic_uint s_cat_at_manual;       // CAT's VFO when the manual one was set: CAT wins once it moves
static atomic_uint s_hold_vfo_hz;         // a split TX's dial hop: the receive side keeps this one

void fpga_link_vfo_hold(uint32_t hz) { atomic_store(&s_hold_vfo_hz, hz); }

// the manual VFO wins while CAT has none, or still the one it had when the manual one was set (the
// radio sends its VFO only now and then, and the bridge cannot ask it while CAT TX is broken)
bool fpga_link_vfo_manual(void) {
    bridge_state_t bs;
    bridge_state_get(&bs);
    return atomic_load(&s_manual_vfo_hz) && (!bs.last_vfo_hz || bs.last_vfo_hz == atomic_load(&s_cat_at_manual));
}

uint32_t fpga_link_vfo_hz(void) {
    uint32_t held = atomic_load(&s_hold_vfo_hz);
    if (held) return held;
    bridge_state_t bs;
    bridge_state_get(&bs);
    return fpga_link_vfo_manual() ? atomic_load(&s_manual_vfo_hz) : bs.last_vfo_hz;
}

static esp_err_t vfo_reply(httpd_req_t *req) {
    bridge_state_t bs;
    bridge_state_get(&bs);
    char b[128];
    snprintf(b, sizeof(b), "{\"vfo_hz\":%" PRIu32 ",\"source\":\"%s\",\"cat_hz\":%" PRIu32 ",\"manual_hz\":%u}",
             fpga_link_vfo_hz(), atomic_load(&s_hold_vfo_hz) ? "held" : fpga_link_vfo_manual() ? "manual" : bs.last_vfo_hz ? "cat" : "none",
             bs.last_vfo_hz, atomic_load(&s_manual_vfo_hz));
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, b);
}

// POST /fpga-vfo {"manual_hz":N}: the VFO while CAT gives none (0 clears it), saved
static esp_err_t vfo_post(httpd_req_t *req) {
    char body[64] = { 0 };
    int len = httpd_req_recv(req, body, sizeof(body) - 1);
    const char *p = len > 0 ? strstr(body, "\"manual_hz\"") : NULL;
    p = p ? strchr(p, ':') : NULL;
    if (!p) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "{\"manual_hz\":N}");
    unsigned long hz = strtoul(p + 1, NULL, 10);
    if (hz && (hz < 100000 || hz > 60000000)) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "manual_hz 0 or 0.1-60 MHz");
    atomic_store(&s_manual_vfo_hz, (unsigned)hz);
    bridge_state_t bs;
    bridge_state_get(&bs);
    atomic_store(&s_cat_at_manual, bs.last_vfo_hz);
    char v[12];
    snprintf(v, sizeof(v), "%lu", hz);
    bridge_settings_set_str("fpga_vfo", v);
    ESP_LOGI(TAG, "manual VFO %lu Hz", hz);
    return vfo_reply(req);
}

void fpga_link_start(void) {
    s_lock = xSemaphoreCreateMutex();
    s_ring_lock = xSemaphoreCreateMutex();
    char v[12];
    if (bridge_settings_get_str("fpga_vfo", v, sizeof(v))) atomic_store(&s_manual_vfo_hz, (unsigned)strtoul(v, NULL, 10));
    s_port_lock = xSemaphoreCreateMutex();
    s_window_lock = xSemaphoreCreateMutex();
    spi_bus_config_t bus = {
        .sclk_io_num = S3_FPGA_SCLK_PIN, .mosi_io_num = S3_FPGA_MOSI_PIN, .miso_io_num = S3_FPGA_MISO_PIN,
        .quadwp_io_num = -1, .quadhd_io_num = -1, .max_transfer_sz = MAX_DMA + 4,
    };
    spi_device_interface_config_t dev = {
        .mode = 0, .clock_speed_hz = FPGA_LINK_SCLK_HZ, .spics_io_num = S3_FPGA_CS_PIN, .queue_size = 1,
        .input_delay_ns = FPGA_LINK_DELAY_NS,   // MISO lags SCLK's falling edge (fpga_link.h)
    };
    if (spi_bus_initialize(S3_FPGA_SPI_HOST, &bus, SPI_DMA_CH_AUTO) != ESP_OK ||
        spi_bus_add_device(S3_FPGA_SPI_HOST, &dev, &s_dev) != ESP_OK) {
        ESP_LOGE(TAG, "SPI set-up failed: no FPGA link");
        s_dev = NULL;
    } else {
        uint8_t id[4] = { 0 };
        bool ok = fpga_link_read(0x00, id, sizeof(id)) == ESP_OK;
        atomic_store(&s_present, ok && id[0] == 0x42 && id[1] == 0x33);
        if (fpga_link_present()) {
            ESP_LOGI(TAG, "FPGA found: \"B3\" version %u.%u", id[2], id[3]);
            fpga_link_clock_for(id[2], id[3]);
        } else ESP_LOGW(TAG, "no FPGA answer (read %02x %02x): powered off, not loaded, or the cable", id[0], id[1]);
    }
    httpd_uri_t uris[] = {
        { .uri = "/fpga-status", .method = HTTP_GET, .handler = status_get },
        { .uri = "/fpga-rec", .method = HTTP_GET, .handler = rec_get },
        { .uri = "/fpga-rec", .method = HTTP_POST, .handler = rec_post },
        { .uri = "/fpga-reg", .method = HTTP_GET, .handler = reg_req },
        { .uri = "/fpga-reg", .method = HTTP_POST, .handler = reg_req },
        { .uri = "/fpga-link-test", .method = HTTP_POST, .handler = link_test_post },
        { .uri = "/fpga-ota", .method = HTTP_POST, .handler = ota_post },
        { .uri = "/fpga-mode", .method = HTTP_GET, .handler = mode_get },
        { .uri = "/fpga-mode", .method = HTTP_POST, .handler = mode_post },
        { .uri = "/fpga-flash", .method = HTTP_GET, .handler = flash_page_get },
        { .uri = "/fpga-ring", .method = HTTP_GET, .handler = ring_get },
        { .uri = "/fpga-iq-clip", .method = HTTP_GET, .handler = clip_get },
        { .uri = "/fpga-vfo", .method = HTTP_GET, .handler = vfo_reply },
        { .uri = "/fpga-vfo", .method = HTTP_POST, .handler = vfo_post },
    };
    for (size_t i = 0; i < sizeof(uris) / sizeof(uris[0]); i++)
        if (ws_server_register_on(ws_server_get_httpd(), &uris[i]) != ESP_OK) ESP_LOGE(TAG, "could not register %s", uris[i].uri);
}
