// The FPGA's LDPC engine: see fpga_ldpc.h.
#include "fpga_ldpc.h"

#include <inttypes.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>

#include "bridge_settings.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_rom_sys.h"
#include "esp_timer.h"
#include "fpga_link.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "ft8_deep.h"
#include "ws_server.h"
#include "json_flag.h"

static const char *TAG = "fpga_ldpc";

#define R_TRK_ADDR 0x1F
#define R_TRK_DATA 0x27
#define R_CAPS     0x4F
#define CAP_LDPC   0x20
#define CAP_OSD    0x40
#define N          174
#define NVS_USE    "ldpc_use"

static SemaphoreHandle_t s_mu;                  // one decode at a time (the deep decoder runs two workers)
static atomic_bool s_present, s_osd_present, s_use = true;
static atomic_uint s_osd_calls, s_osd_full, s_osd_errors;
static atomic_uint_fast64_t s_osd_us;
static atomic_uint s_calls, s_codewords, s_errors;
static atomic_uint_fast64_t s_total_us;
static atomic_uint s_max_us;

static uint8_t design_caps(void) {
    uint8_t id[4] = { 0 }, caps = 0;
    if (fpga_link_read(0x00, id, 4) != ESP_OK || id[0] != 0x42 || id[1] != 0x33) return 0;
    if (!(id[2] > 0 || id[3] >= 24)) return 0;
    return fpga_link_read(R_CAPS, &caps, 1) == ESP_OK ? caps : 0;
}

// The OSD engine (design 0.25, CAPS bit 6): TRK_ADDR 0x84 the LLRs, 0x85 the reference, 0x86 pairs then
// {depth, a reference} (starts it) and the status (bit 7 busy, 6 a full basis), 0x87 the distance (2
// bytes) and the winner (22)
int fpga_osd_run(const uint8_t *v, const uint8_t *ref, int depth, int pairs, int *best, uint8_t *cw) {
    if (!atomic_load(&s_osd_present) || !atomic_load(&s_use)) return -1;
    int64_t t0 = esp_timer_get_time();
    int r = -1;
    xSemaphoreTake(s_mu, portMAX_DELAY);
    fpga_link_window_take();
    uint8_t a = 0x84, st = 0x80, ctl[2] = { (uint8_t)pairs, (uint8_t)((depth & 3) | (ref ? 4 : 0)) };
    bool ok = fpga_link_write(R_TRK_ADDR, &a, 1) == ESP_OK;
    for (int i = 0; ok && i < N; i += 62) ok = fpga_link_write(R_TRK_DATA, v + i, N - i < 62 ? N - i : 62) == ESP_OK;
    if (ok && ref) {
        a = 0x85;
        ok = fpga_link_write(R_TRK_ADDR, &a, 1) == ESP_OK;
        for (int i = 0; ok && i < N; i += 62) ok = fpga_link_write(R_TRK_DATA, ref + i, N - i < 62 ? N - i : 62) == ESP_OK;
    }
    a = 0x86;
    ok = ok && fpga_link_write(R_TRK_ADDR, &a, 1) == ESP_OK && fpga_link_write(R_TRK_DATA, ctl, 2) == ESP_OK;
    while (ok && (st & 0x80)) {                 // ~0.21 ms
        ok = fpga_link_read(R_TRK_DATA, &st, 1) == ESP_OK;
        if (esp_timer_get_time() - t0 > 20000) { ok = false; break; }
        if (st & 0x80) { esp_rom_delay_us(50); taskYIELD(); }
    }
    if (ok && (st & 0x40)) {
        uint8_t b[24];
        a = 0x87;
        ok = fpga_link_write(R_TRK_ADDR, &a, 1) == ESP_OK && fpga_link_read(R_TRK_DATA, b, 24) == ESP_OK;
        if (ok) { *best = b[0] << 8 | b[1]; memcpy(cw, b + 2, 22); r = 1; }
    } else if (ok) r = 0;
    fpga_link_window_give();
    xSemaphoreGive(s_mu);
    atomic_fetch_add(&s_osd_calls, 1);
    if (r == 1) atomic_fetch_add(&s_osd_full, 1);
    if (r < 0) atomic_fetch_add(&s_osd_errors, 1);
    atomic_fetch_add(&s_osd_us, (uint64_t)(esp_timer_get_time() - t0));
    return r;
}

static int hook(const int8_t *lq, int max_iters, bool early, uint8_t *plain) {
    return atomic_load(&s_use) ? fpga_ldpc_bp(lq, max_iters, early, plain) : -1;
}

int fpga_ldpc_bp(const int8_t *lq, int max_iters, bool early, uint8_t *plain) {
    if (!atomic_load(&s_present)) return -1;
    int64_t t0 = esp_timer_get_time();
    int r = -1;
    xSemaphoreTake(s_mu, portMAX_DELAY);
    fpga_link_window_take();
    uint8_t a = 0x80, ctl = (uint8_t)((max_iters > 63 ? 63 : max_iters) | (early ? 0x40 : 0)), st = 0x80;
    bool ok = fpga_link_write(R_TRK_ADDR, &a, 1) == ESP_OK;
    for (int i = 0; ok && i < N; i += 62) ok = fpga_link_write(R_TRK_DATA, (const uint8_t *)lq + i, N - i < 62 ? N - i : 62) == ESP_OK;
    a = 0x81;
    ok = ok && fpga_link_write(R_TRK_ADDR, &a, 1) == ESP_OK && fpga_link_write(R_TRK_DATA, &ctl, 1) == ESP_OK;
    // 25 iterations: ~0.6 ms. Polled every 50 us with a yield between (a tick is 10 ms here: a
    // vTaskDelay would cost more than the engine saves)
    while (ok && (st & 0x80)) {
        ok = fpga_link_read(R_TRK_DATA, &st, 1) == ESP_OK;
        if (esp_timer_get_time() - t0 > 20000) { ok = false; break; }
        if (st & 0x80) { esp_rom_delay_us(50); taskYIELD(); }
    }
    if (ok && (st & 0x40)) {
        uint8_t b[22];
        a = 0x82;
        ok = fpga_link_write(R_TRK_ADDR, &a, 1) == ESP_OK && fpga_link_read(R_TRK_DATA, b, 22) == ESP_OK;
        for (int n = 0; ok && n < N; n++) plain[n] = (b[n >> 3] >> (n & 7)) & 1;
        r = ok ? 0 : -1;
    } else if (ok) r = 1;
    fpga_link_window_give();
    xSemaphoreGive(s_mu);
    uint32_t us = (uint32_t)(esp_timer_get_time() - t0);
    atomic_fetch_add(&s_calls, 1);
    if (r == 0) atomic_fetch_add(&s_codewords, 1);
    if (r < 0) atomic_fetch_add(&s_errors, 1);
    atomic_fetch_add(&s_total_us, us);
    if (us > atomic_load(&s_max_us)) atomic_store(&s_max_us, us);
    return r;
}

// every 5 s from the monitor's task (fpga_monitor.c): no task of its own, its control block in
// internal RAM was one too many at boot (2026-12-15: "no task for the probe", the engine unused)
void fpga_ldpc_probe(void) {
    if (!s_mu) return;   // before fpga_ldpc_start(): the monitor starts first, and present lets the decoder in
    {
        uint8_t caps = fpga_link_present() ? design_caps() : 0;
        bool p = caps & CAP_LDPC, po = caps & CAP_OSD;
        if (p != atomic_load(&s_present)) {
            atomic_store(&s_present, p);
            ft8d_bp_hw = p ? hook : NULL;
            ESP_LOGI(TAG, "%s", p ? "the FPGA has the LDPC engine: the deep decoder's BP goes to it" : "no LDPC engine in the FPGA design");
        }
        if (po != atomic_load(&s_osd_present)) {
            atomic_store(&s_osd_present, po);
            ft8d_osd_hw = po ? fpga_osd_run : NULL;
            ESP_LOGI(TAG, "%s", po ? "the FPGA has the OSD engine: the deep decoder's OSD goes to it" : "no OSD engine in the FPGA design");
        }
    }
}

static esp_err_t ldpc_get(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    char b[360];
    unsigned calls = atomic_load(&s_calls), oc = atomic_load(&s_osd_calls);
    snprintf(b, sizeof b, "{\"present\":%s,\"use\":%s,\"calls\":%u,\"codewords\":%u,\"errors\":%u,\"avg_us\":%u,\"max_us\":%u,"
             "\"osd\":{\"present\":%s,\"calls\":%u,\"full\":%u,\"errors\":%u,\"avg_us\":%u}}",
             atomic_load(&s_present) ? "true" : "false", atomic_load(&s_use) ? "true" : "false", calls,
             atomic_load(&s_codewords), atomic_load(&s_errors), calls ? (unsigned)(atomic_load(&s_total_us) / calls) : 0u,
             atomic_load(&s_max_us), atomic_load(&s_osd_present) ? "true" : "false", oc, atomic_load(&s_osd_full),
             atomic_load(&s_osd_errors), oc ? (unsigned)(atomic_load(&s_osd_us) / oc) : 0u);
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, b);
}

static esp_err_t ldpc_post(httpd_req_t *req) {
    char body[48] = { 0 };
    if (httpd_req_recv(req, body, sizeof(body) - 1) <= 0) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "body");
    if (json_flag(body, "use") == 0) atomic_store(&s_use, false);
    else if (json_flag(body, "use") == 1) atomic_store(&s_use, true);
    bridge_settings_set_str(NVS_USE, atomic_load(&s_use) ? "1" : "0");
    return ldpc_get(req);
}

bool fpga_ldpc_present(void) { return atomic_load(&s_present); }
bool fpga_ldpc_use(void) { return atomic_load(&s_use); }
void fpga_ldpc_set_use(bool on) {
    if (atomic_load(&s_use) == on) return;
    atomic_store(&s_use, on);
    bridge_settings_set_str(NVS_USE, on ? "1" : "0");
}

void fpga_ldpc_start(void) {
    static StaticSemaphore_t mu;   // static: the internal heap is next to empty here
    s_mu = xSemaphoreCreateMutexStatic(&mu);
    char v[4];
    if (bridge_settings_get_str(NVS_USE, v, sizeof v)) atomic_store(&s_use, v[0] == '1');
    httpd_uri_t uris[] = {
        { .uri = "/fpga-ldpc", .method = HTTP_GET, .handler = ldpc_get },
        { .uri = "/fpga-ldpc", .method = HTTP_POST, .handler = ldpc_post },
    };
    for (size_t i = 0; i < sizeof(uris) / sizeof(uris[0]); i++)
        ws_server_register(&uris[i]);
}
