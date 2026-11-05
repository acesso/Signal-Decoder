#include "log_ring.h"

#include <stdarg.h>
#include <stdio.h>
#include <string.h>

#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

#include "ws_server.h"

#define RING_BYTES (16 * 1024)

static char *s_ring;          // PSRAM
static size_t s_head;         // next write position
static bool s_wrapped;
static SemaphoreHandle_t s_lock;
static vprintf_like_t s_console;  // the original output (the UART/USB console)
static char s_line[192];          // formatting buffer, under s_lock

static void ring_put(const char *s, size_t n) {
    for (size_t i = 0; i < n; i++) {
        s_ring[s_head++] = s[i];
        if (s_head == RING_BYTES) { s_head = 0; s_wrapped = true; }
    }
}

static int hook(const char *fmt, va_list ap) {
    va_list copy;
    va_copy(copy, ap);
    int r = s_console ? s_console(fmt, ap) : 0;
    // Never from an interrupt, never waiting: a busy ring loses a line, not the system.
    if (s_ring && !xPortInIsrContext() && xSemaphoreTake(s_lock, 0) == pdTRUE) {
        int n = vsnprintf(s_line, sizeof(s_line), fmt, copy);
        if (n > 0) ring_put(s_line, (size_t)n < sizeof(s_line) ? (size_t)n : sizeof(s_line) - 1);
        xSemaphoreGive(s_lock);
    }
    va_end(copy);
    return r;
}

void log_ring_start(void) {
    s_ring = heap_caps_malloc(RING_BYTES, MALLOC_CAP_SPIRAM);
    s_lock = xSemaphoreCreateMutex();
    if (!s_ring || !s_lock) { s_ring = NULL; return; }
    s_console = esp_log_set_vprintf(hook);
}

static esp_err_t log_get(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    httpd_resp_set_type(req, "text/plain");
    if (!s_ring) return httpd_resp_sendstr(req, "no log ring\n");
    char *copy = heap_caps_malloc(RING_BYTES, MALLOC_CAP_SPIRAM);
    if (!copy) return httpd_resp_send_500(req);
    size_t n;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (s_wrapped) {  // oldest first
        memcpy(copy, s_ring + s_head, RING_BYTES - s_head);
        memcpy(copy + RING_BYTES - s_head, s_ring, s_head);
        n = RING_BYTES;
    } else {
        memcpy(copy, s_ring, s_head);
        n = s_head;
    }
    xSemaphoreGive(s_lock);
    esp_err_t r = httpd_resp_send(req, copy, n);
    free(copy);
    return r;
}

void log_ring_register(void) {
    httpd_uri_t g = { .uri = "/log", .method = HTTP_GET, .handler = log_get };
    httpd_register_uri_handler(ws_server_get_httpd(), &g);
}
