// The FPGA's demodulator: see fpga_demod.h.
#include "fpga_demod.h"

#include <inttypes.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "bridge_settings.h"
#include "esp_http_server.h"
#include "esp_attr.h"
#include "esp_log.h"
#include "esp_rom_sys.h"
#include "esp_timer.h"
#include "fpga_ft8.h"
#include "fpga_link.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "ft8_deep.h"
#include "ws_server.h"

static const char *TAG = "fpga_demod";

#define R_TRK_ADDR 0x1F
#define R_TRK_DATA 0x27
#define A_PAR      0x88
#define A_STAT     0x89
#define A_RES      0x8A
#define A_RD       0x8B
#define A_RD_DATA  0x8C
#define A_INST     0x8D
#define ST_BUSY    0x80
#define ST_UNDER   0x40
#define ST_PRESENT 0x01
#define RING_MASK  ((1u << 18) - 1)   // ch_store's ring of instants
#define OBASE      0x043000u          // ft8_demod's DFTs (buffer 0)
#define NZ         (79 * 8)
#define CHUNK      60                 // bytes a read (fpga_link_read's 63 at most; whole beats)
#define RUN        64                 // samples matched to find the window
#define NVS_USE    "dm_use"

static SemaphoreHandle_t s_mu;        // one run at a time (the deep decoder's two workers)
static atomic_bool s_present, s_use = true;
static bool s_aligned;                // s_k is good
static uint32_t s_k;                  // the FPGA's instant of the S3's sample n: (n + s_k) mod 2^18
static uint32_t s_win;                // the window's first instant
static atomic_uint s_calls, s_errors, s_under, s_windows, s_win_failed, s_aligns;
static atomic_uint_fast64_t s_total_us;
static atomic_uint s_max_us;

static bool trk(uint8_t a) { return fpga_link_write(R_TRK_ADDR, &a, 1) == ESP_OK; }

static uint8_t status(void) {
    uint8_t st = 0;
    fpga_link_window_take();
    bool ok = trk(A_STAT) && fpga_link_read(R_TRK_DATA, &st, 1) == ESP_OK;
    fpga_link_window_give();
    return ok ? st : 0;
}

// n beats from beat b, w bytes of each (their low ones, the top first), into out (n * w bytes); the
// caller holds the window. Read again once if the reader ran dry.
static bool read_beats(uint32_t b, int n, int w, uint8_t *out) {
    for (int attempt = 0; attempt < 2; attempt++) {
        const uint8_t cfg[4] = { (uint8_t)(b >> 16), (uint8_t)(b >> 8), (uint8_t)b, (uint8_t)w };
        if (!trk(A_RD) || fpga_link_write(R_TRK_DATA, cfg, 4) != ESP_OK || !trk(A_RD_DATA)) return false;
        const int total = n * w, chunk = CHUNK / w * w;
        for (int i = 0; i < total; i += chunk)
            if (fpga_link_read(R_TRK_DATA, out + i, total - i < chunk ? total - i : chunk) != ESP_OK) return false;
        uint8_t st = 0;
        if (!trk(A_STAT) || fpga_link_read(R_TRK_DATA, &st, 1) != ESP_OK) return false;
        if (!(st & ST_UNDER)) return true;
        atomic_fetch_add(&s_under, 1);
    }
    return false;
}

static int32_t sx18(uint32_t v) { return (int32_t)(v << 14) >> 14; }
static int32_t sx24(uint32_t v) { return (int32_t)(v << 8) >> 8; }

// channel 0's samples of n instants from instant m (5 bytes a beat: its low 40 bits, {I, Q} 18 each)
static bool read_samples(uint32_t m, int n, int32_t *si, int32_t *sq) {
    uint8_t b[RUN * 5];
    if (n > RUN) return false;
    fpga_link_window_take();
    bool ok = read_beats(m & RING_MASK, n, 5, b);
    fpga_link_window_give();
    for (int k = 0; ok && k < n; k++) {
        const uint8_t *p = b + 5 * k;
        uint64_t v = (uint64_t)p[0] << 32 | (uint64_t)p[1] << 24 | (uint64_t)p[2] << 16 | (uint64_t)p[3] << 8 | p[4];
        si[k] = sx18((uint32_t)(v >> 18) & 0x3FFFF);
        sq[k] = sx18((uint32_t)v & 0x3FFFF);
    }
    return ok;
}

// do the FPGA's instants from m on match the S3's samples from j on?
static bool same_run(const int32_t *si, const int32_t *sq, int n, int64_t j) {
    for (int k = 0; k < n; k++) {
        int32_t i, q;
        if (!fpga_ft8_iq_at(j + k, &i, &q) || i != si[k] || q != sq[k]) return false;
    }
    return true;
}

// s_k from a run of the FPGA's samples ~2 s old, found among the S3's last 10 s
static bool align(void) {
    uint8_t b[3];
    fpga_link_window_take();
    bool ok = trk(A_INST) && fpga_link_read(R_TRK_DATA, b, 3) == ESP_OK;
    fpga_link_window_give();
    if (!ok) return false;
    const uint32_t m = ((uint32_t)b[0] << 16 | b[1] << 8 | b[2]) - 6400;
    int32_t si[RUN], sq[RUN];
    if (!read_samples(m, RUN, si, sq)) return false;
    bool any = false;
    for (int k = 0; k < RUN && !any; k++) any = si[k] || sq[k];
    if (!any) return false;                       // a silent channel: nothing to match
    const int64_t last = fpga_ft8_iq_count() - RUN;
    for (int64_t j = last; j >= 0 && j > last - 32000; j--) {
        int32_t i, q;
        if (!fpga_ft8_iq_at(j, &i, &q) || i != si[0] || q != sq[0]) continue;
        if (!same_run(si, sq, RUN, j)) continue;
        s_k = (m - (uint32_t)j) & RING_MASK;
        atomic_fetch_add(&s_aligns, 1);
        ESP_LOGI(TAG, "the channel's samples found in the DDR3: instant %" PRIu32 " is sample %" PRId64, m & RING_MASK, j);
        return true;
    }
    return false;
}

bool fpga_demod_window(int64_t win_ms) {
    if (!atomic_load(&s_present) || !atomic_load(&s_use)) return false;
    const int64_t idx = fpga_ft8_iq_first(win_ms);
    if (idx < 0) return false;
    int32_t si[8], sq[8];
    for (int attempt = 0; attempt < 2; attempt++) {
        if (!s_aligned) s_aligned = align();
        if (!s_aligned) break;
        const uint32_t w = (uint32_t)(idx + s_k) & RING_MASK;
        if (read_samples(w, 8, si, sq) && same_run(si, sq, 8, idx)) {
            s_win = w;
            atomic_fetch_add(&s_windows, 1);
            return true;
        }
        s_aligned = false;                        // moved (samples dropped, a reload): find it again
    }
    atomic_fetch_add(&s_win_failed, 1);
    return false;
}

static atomic_uint s_rd_calls, s_rd_failed, s_rd_waits;
static atomic_uint s_rd_last_ms;

static bool latest_instant(uint32_t *v) {
    uint8_t b[3];
    fpga_link_window_take();
    bool ok = trk(A_INST) && fpga_link_read(R_TRK_DATA, b, 3) == ESP_OK;
    fpga_link_window_give();
    if (ok) *v = ((uint32_t)b[0] << 16 | b[1] << 8 | b[2]) & RING_MASK;
    return ok;
}

int fpga_demod_read_ch(int ch, int64_t k0, int n, float *re, float *im, int timeout_ms) {
    static const uint8_t W[3] = { 5, 9, 14 };     // bytes a beat that reach channel ch's 36 bits
    if (ch < 0 || ch > 2 || n <= 0 || n > (1 << 17) || k0 < 0 || !atomic_load(&s_present)) return 0;
    atomic_fetch_add(&s_rd_calls, 1);
    const int64_t t0 = esp_timer_get_time();
    // where k0 is in the DDR3: the S3's channel-0 samples there matched as for the deep pass
    uint32_t m0 = 0;
    bool placed = false;
    int32_t si[8], sq[8];
    xSemaphoreTake(s_mu, portMAX_DELAY);
    for (int attempt = 0; attempt < 2 && !placed; attempt++) {
        if (!s_aligned) s_aligned = align();
        if (!s_aligned) break;
        m0 = (uint32_t)(k0 + s_k) & RING_MASK;
        placed = read_samples(m0, 8, si, sq) && same_run(si, sq, 8, k0);
        if (!placed) s_aligned = false;
    }
    xSemaphoreGive(s_mu);
    if (!placed) { atomic_fetch_add(&s_rd_failed, 1); return 0; }
    // the last instant must be in (the ring holds 81.9 s, so the newest is at most 2^17 ahead)
    const uint32_t last = (m0 + (uint32_t)n - 1) & RING_MASK;
    for (;;) {
        uint32_t v;
        if (!latest_instant(&v)) { atomic_fetch_add(&s_rd_failed, 1); return 0; }
        if (((v - last) & RING_MASK) < (1u << 17)) break;
        if (esp_timer_get_time() - t0 > (int64_t)timeout_ms * 1000) { atomic_fetch_add(&s_rd_failed, 1); return 0; }
        atomic_fetch_add(&s_rd_waits, 1);
        vTaskDelay(pdMS_TO_TICKS(50));
    }
    const int w = W[ch], sh = 36 * ch;
    uint8_t buf[RUN * 14];
    int got = 0;
    int64_t t_yield = esp_timer_get_time();
    while (got < n) {
        const int nb = n - got < RUN ? n - got : RUN;            // <= 64: the ring's end is mirrored past it
        fpga_link_window_take();
        bool ok = read_beats((m0 + (uint32_t)got) & RING_MASK, nb, w, buf);
        fpga_link_window_give();
        if (!ok) break;
        for (int k = 0; k < nb; k++) {
            const uint8_t *p = buf + w * k;
            // the beat's low w bytes, the top first: channel ch is bits 36ch.., {I, Q} 18 each
            uint64_t lo = 0, hi = 0;                              // bits 0..63, 64..111
            for (int j = 0; j < w; j++) {
                const int bit = 8 * (w - 1 - j);
                if (bit >= 64) hi |= (uint64_t)p[j] << (bit - 64);
                else lo |= (uint64_t)p[j] << bit;
            }
            uint64_t x = sh == 0 ? lo : sh < 64 ? (lo >> sh | hi << (64 - sh)) : hi >> (sh - 64);
            x &= (1ull << 36) - 1;
            re[got + k] = (float)sx18((uint32_t)(x >> 18) & 0x3FFFF);
            im[got + k] = (float)sx18((uint32_t)x & 0x3FFFF);
        }
        got += nb;
        if (esp_timer_get_time() - t_yield > 200000) { vTaskDelay(1); t_yield = esp_timer_get_time(); }   // (the idle task too)
    }
    // still the same run at the end (no reload of the design meanwhile)
    if (got == n && !(read_samples(last - 7, 8, si, sq) && same_run(si, sq, 8, k0 + n - 8))) got = 0;
    if (got < n) { atomic_fetch_add(&s_rd_failed, 1); return 0; }
    atomic_store(&s_rd_last_ms, (unsigned)((esp_timer_get_time() - t0) / 1000));
    return n;
}

// the last calls, for GET /fpga-demod?dbg=1 (comparisons with the PC model on the same window)
#define DBG_N 8
static struct { uint32_t win, step, ph0, busy_us; int ys, bi, bd, ok; int64_t best, tot; int32_t z[2][8][2]; } s_dbg[DBG_N];
static unsigned s_dbg_n;

// ft8d_dm_hw: one candidate
static int run(const ft8d_dm_in_t *in, ft8d_dm_out_t *o) {
    if (!atomic_load(&s_present) || !atomic_load(&s_use)) return -1;
    xSemaphoreTake(s_mu, portMAX_DELAY);
    int64_t t0 = esp_timer_get_time();          // (after the other worker's call)
    const uint16_t ys = (uint16_t)in->ys & 0x1FFF;
    const uint8_t par[14] = { (uint8_t)(in->step >> 24), (uint8_t)(in->step >> 16), (uint8_t)(in->step >> 8), (uint8_t)in->step,
                              (uint8_t)(in->ph0 >> 24), (uint8_t)(in->ph0 >> 16), (uint8_t)(in->ph0 >> 8), (uint8_t)in->ph0,
                              (uint8_t)(ys >> 8), (uint8_t)ys,
                              (uint8_t)(s_win >> 16), (uint8_t)(s_win >> 8), (uint8_t)s_win, 0 };   // obuf 0, channel 0
    uint8_t go = 1, st = ST_BUSY;
    // a call that timed out may have left it running: a go now would be dropped
    for (int i = 0; i < 100 && (status() & ST_BUSY); i++) esp_rom_delay_us(200);
    fpga_link_window_take();
    bool ok = trk(A_PAR) && fpga_link_write(R_TRK_DATA, par, sizeof par) == ESP_OK && trk(A_STAT) &&
              fpga_link_write(R_TRK_DATA, &go, 1) == ESP_OK;
    fpga_link_window_give();
    const int64_t tg = esp_timer_get_time();
    uint32_t busy_us = 0;
    // ~2.5 ms: polled every 200 us with a yield between (the window free for the LDPC and OSD meanwhile)
    while (ok && (st & ST_BUSY)) {
        esp_rom_delay_us(200);
        taskYIELD();
        st = status();
        if (!(st & ST_BUSY)) busy_us = (uint32_t)(esp_timer_get_time() - tg);
        if (esp_timer_get_time() - t0 > 30000) ok = false;
    }
    EXT_RAM_BSS_ATTR static uint8_t z[NZ * 6];    // (s_mu; PSRAM: internal RAM is Wi-Fi's)
    uint8_t r[16];
    if (ok) {
        fpga_link_window_take();
        ok = trk(A_RES) && fpga_link_read(R_TRK_DATA, r, 16) == ESP_OK && read_beats(OBASE, NZ, 6, z);
        fpga_link_window_give();
    }
    if (ok) {
        o->best = o->tot = 0;
        for (int i = 0; i < 7; i++) { o->best = o->best << 8 | r[i]; o->tot = o->tot << 8 | r[7 + i]; }
        o->bi = r[14]; o->bd = r[15];
        for (int n = 0; n < NZ; n++) {
            const uint8_t *p = z + 6 * n;
            o->z[n >> 3][n & 7][0] = sx24((uint32_t)p[0] << 16 | p[1] << 8 | p[2]);
            o->z[n >> 3][n & 7][1] = sx24((uint32_t)p[3] << 16 | p[4] << 8 | p[5]);
        }
    }
    {
        unsigned d = s_dbg_n++ % DBG_N;
        s_dbg[d].win = s_win; s_dbg[d].step = in->step; s_dbg[d].ph0 = in->ph0; s_dbg[d].ys = in->ys; s_dbg[d].ok = ok; s_dbg[d].busy_us = busy_us;
        s_dbg[d].best = ok ? o->best : 0; s_dbg[d].tot = ok ? o->tot : 0; s_dbg[d].bi = ok ? o->bi : 0; s_dbg[d].bd = ok ? o->bd : 0;
        if (ok) memcpy(s_dbg[d].z, o->z, sizeof(s_dbg[d].z));
    }
    xSemaphoreGive(s_mu);
    uint32_t us = (uint32_t)(esp_timer_get_time() - t0);
    atomic_fetch_add(&s_calls, 1);
    if (!ok) atomic_fetch_add(&s_errors, 1);
    atomic_fetch_add(&s_total_us, us);
    if (us > atomic_load(&s_max_us)) atomic_store(&s_max_us, us);
    return ok ? 0 : -1;
}

static bool design_has_it(void) {
    uint8_t id[4] = { 0 };
    if (fpga_link_read(0x00, id, 4) != ESP_OK || id[0] != 0x42 || id[1] != 0x33) return false;
    if (!(id[2] > 0 || id[3] >= 29)) return false;
    return status() & ST_PRESENT;
}

static void probe_task(void *arg) {
    for (;;) {
        bool p = fpga_link_present() && design_has_it();
        if (p != atomic_load(&s_present)) {
            atomic_store(&s_present, p);
            s_aligned = false;
            ft8d_dm_hw = p ? run : NULL;
            ESP_LOGI(TAG, "%s", p ? "the FPGA has the demodulator: the deep decoder's first pass goes to it" : "no demodulator in the FPGA design");
        }
        vTaskDelay(pdMS_TO_TICKS(5000));
    }
}

static esp_err_t dbg_get(httpd_req_t *req) {
    EXT_RAM_BSS_ATTR static char b[DBG_N * 900];
    int n = snprintf(b, sizeof b, "[");
    xSemaphoreTake(s_mu, portMAX_DELAY);
    for (unsigned k = 0; k < DBG_N && k < s_dbg_n; k++) {
        unsigned d = (s_dbg_n - 1 - k) % DBG_N;
        n += snprintf(b + n, sizeof b - n, "%s{\"win\":%" PRIu32 ",\"step\":%" PRIu32 ",\"ph0\":%" PRIu32 ",\"ys\":%d,\"ok\":%d,\"best\":%" PRId64
                      ",\"tot\":%" PRId64 ",\"bi\":%d,\"bd\":%d,\"busy_us\":%" PRIu32 ",\"z\":[", k ? "," : "", s_dbg[d].win, s_dbg[d].step, s_dbg[d].ph0,
                      s_dbg[d].ys, s_dbg[d].ok, s_dbg[d].best, s_dbg[d].tot, s_dbg[d].bi, s_dbg[d].bd, s_dbg[d].busy_us);
        for (int i = 0; i < 16; i++)
            n += snprintf(b + n, sizeof b - n, "%s[%" PRId32 ",%" PRId32 "]", i ? "," : "", s_dbg[d].z[i >> 3][i & 7][0], s_dbg[d].z[i >> 3][i & 7][1]);
        n += snprintf(b + n, sizeof b - n, "]}");
    }
    xSemaphoreGive(s_mu);
    snprintf(b + n, sizeof b - n, "]");
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, b);
}

static esp_err_t dm_get(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    char q[64], v[16];
    if (httpd_req_get_url_query_str(req, q, sizeof q) == ESP_OK) {
        if (strstr(q, "dbg")) return dbg_get(req);
        // a window register's bytes (debugging: 0x8E, the channel store's and arbiters' state, see spi_regs.v)
        if (httpd_query_key_value(q, "reg", v, sizeof v) == ESP_OK) {
            const uint8_t a = (uint8_t)strtoul(v, NULL, 0);
            int n = httpd_query_key_value(q, "n", v, sizeof v) == ESP_OK ? atoi(v) : 1;
            if (n < 1) n = 1;
            if (n > 64) n = 64;
            uint8_t r[64];
            char t[64 * 2 + 2];
            xSemaphoreTake(s_mu, portMAX_DELAY);
            fpga_link_window_take();
            bool ok = trk(a) && fpga_link_read(R_TRK_DATA, r, n) == ESP_OK;
            fpga_link_window_give();
            xSemaphoreGive(s_mu);
            if (!ok) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "read failed");
            for (int i = 0; i < n; i++) snprintf(t + 2 * i, 3, "%02x", r[i]);
            t[2 * n] = '\n'; t[2 * n + 1] = 0;
            httpd_resp_set_type(req, "text/plain");
            return httpd_resp_sendstr(req, t);
        }
        if (httpd_query_key_value(q, "beat", v, sizeof v) == ESP_OK) {   // raw beats (debugging): hex, a line each
            const uint32_t b = strtoul(v, NULL, 0);
            int n = httpd_query_key_value(q, "n", v, sizeof v) == ESP_OK ? atoi(v) : 8;
            int w = httpd_query_key_value(q, "w", v, sizeof v) == ESP_OK ? atoi(v) : 16;
            if (n < 1) n = 1;
            if (n > 256) n = 256;
            if (w < 1 || w > 16) w = 16;
            EXT_RAM_BSS_ATTR static uint8_t raw[256 * 16];
            EXT_RAM_BSS_ATTR static char t[256 * 34];
            xSemaphoreTake(s_mu, portMAX_DELAY);
            fpga_link_window_take();
            bool ok = read_beats(b, n, w, raw);
            fpga_link_window_give();
            xSemaphoreGive(s_mu);
            if (!ok) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "read failed");
            int m = 0;
            for (int i = 0; i < n; i++) {
                for (int j = 0; j < w; j++) m += snprintf(t + m, sizeof t - m, "%02x", raw[i * w + j]);
                m += snprintf(t + m, sizeof t - m, "\n");
            }
            httpd_resp_set_type(req, "text/plain");
            return httpd_resp_sendstr(req, t);
        }
    }
    char b[400];
    unsigned calls = atomic_load(&s_calls);
    snprintf(b, sizeof b, "{\"present\":%s,\"use\":%s,\"aligned\":%s,\"calls\":%u,\"errors\":%u,\"underruns\":%u,\"avg_us\":%u,\"max_us\":%u,"
             "\"windows\":%u,\"windows_failed\":%u,\"aligns\":%u,\"reads\":{\"calls\":%u,\"failed\":%u,\"waits\":%u,\"last_ms\":%u}}",
             atomic_load(&s_present) ? "true" : "false", atomic_load(&s_use) ? "true" : "false", s_aligned ? "true" : "false",
             calls, atomic_load(&s_errors), atomic_load(&s_under), calls ? (unsigned)(atomic_load(&s_total_us) / calls) : 0u,
             atomic_load(&s_max_us), atomic_load(&s_windows), atomic_load(&s_win_failed), atomic_load(&s_aligns),
             atomic_load(&s_rd_calls), atomic_load(&s_rd_failed), atomic_load(&s_rd_waits), atomic_load(&s_rd_last_ms));
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, b);
}

static esp_err_t dm_post(httpd_req_t *req) {
    char body[48] = { 0 };
    if (httpd_req_recv(req, body, sizeof(body) - 1) <= 0) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "body");
    if (strstr(body, "\"use\":false")) atomic_store(&s_use, false);
    else if (strstr(body, "\"use\":true")) atomic_store(&s_use, true);
    bridge_settings_set_str(NVS_USE, atomic_load(&s_use) ? "1" : "0");
    return dm_get(req);
}

bool fpga_demod_present(void) { return atomic_load(&s_present); }

void fpga_demod_start(void) {
    s_mu = xSemaphoreCreateMutex();
    char v[4];
    if (bridge_settings_get_str(NVS_USE, v, sizeof v)) atomic_store(&s_use, v[0] == '1');
    if (xTaskCreatePinnedToCoreWithCaps(probe_task, "fpga_demod", 3072, NULL, 1, NULL, 0, MALLOC_CAP_SPIRAM) != pdPASS)
        ESP_LOGE(TAG, "no task for the probe");
    httpd_uri_t uris[] = {
        { .uri = "/fpga-demod", .method = HTTP_GET, .handler = dm_get },
        { .uri = "/fpga-demod", .method = HTTP_POST, .handler = dm_post },
    };
    for (size_t i = 0; i < sizeof(uris) / sizeof(uris[0]); i++)
        if (httpd_register_uri_handler(ws_server_get_httpd(), &uris[i]) != ESP_OK) ESP_LOGE(TAG, "could not register %s", uris[i].uri);
}
