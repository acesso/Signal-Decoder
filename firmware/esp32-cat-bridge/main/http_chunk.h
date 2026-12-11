// A chunked HTTP reply written through one small buffer, for replies too large to build whole.
//
// The deep FT8 decoder takes most of the PSRAM for a second or two at the end of every window, so a
// handler that allocated its whole reply (16-96 KB) failed with a 500 then. With this, a handler
// needs only a buffer set aside at start (the HTTP server runs one task, so a module's handlers can
// share one). Write pieces with hc_printf()/hc_write(); each is sent when the buffer fills. Take
// locks around building a piece, never around a hc_* call: a send can wait on a slow Wi-Fi link.
#pragma once

#include <stdarg.h>
#include <stdio.h>
#include <string.h>

#include "esp_http_server.h"

typedef struct {
    httpd_req_t *req;
    char *b;
    size_t n, cap;
    esp_err_t e;                              // the first send error; later calls do nothing
} hchunk_t;

static inline hchunk_t hc_begin(httpd_req_t *req, void *buf, size_t cap, const char *type) {
    httpd_resp_set_type(req, type);
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    return (hchunk_t){ .req = req, .b = buf, .cap = cap, .e = ESP_OK };
}

static inline void hc_flush(hchunk_t *h) {
    if (h->e == ESP_OK && h->n) h->e = httpd_resp_send_chunk(h->req, h->b, h->n);
    h->n = 0;
}

static inline void hc_write(hchunk_t *h, const void *d, size_t len) {
    const char *p = d;
    while (len && h->e == ESP_OK) {
        if (h->n == h->cap) hc_flush(h);
        size_t k = h->cap - h->n < len ? h->cap - h->n : len;
        memcpy(h->b + h->n, p, k);
        h->n += k; p += k; len -= k;
    }
}

// one piece of text (at most the buffer's size)
static inline void hc_printf(hchunk_t *h, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
static inline void hc_printf(hchunk_t *h, const char *fmt, ...) {
    if (h->e != ESP_OK) return;
    for (int tries = 0; tries < 2; tries++) {
        va_list ap;
        va_start(ap, fmt);
        int k = vsnprintf(h->b + h->n, h->cap - h->n, fmt, ap);
        va_end(ap);
        if (k < 0) return;
        if ((size_t)k < h->cap - h->n) { h->n += (size_t)k; return; }
        hc_flush(h);                          // did not fit: send what is there, then again from empty
    }
}

static inline esp_err_t hc_end(hchunk_t *h) {
    hc_flush(h);
    if (h->e == ESP_OK) h->e = httpd_resp_send_chunk(h->req, NULL, 0);
    return h->e;
}
