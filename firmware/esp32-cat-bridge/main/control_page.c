#include "control_page.h"

#include <stdio.h>
#include <string.h>

#include "esp_log.h"
#include "esp_spiffs.h"

#include "ws_server.h"

static const char *TAG = "control_page";

// Reads one whole file from the mounted SPIFFS partition straight into the
// HTTP response, in 512-byte chunks. The image holds the files gzipped (PATH.gz, made at build
// time by gzip_pages.cmake): that one goes out as it is, with Content-Encoding: gzip, and the
// browser unpacks it. An older image's plain PATH still works.
static esp_err_t send_file(httpd_req_t *req, const char *path, const char *content_type) {
    char gz[48];
    bool zipped = false;
    FILE *f = NULL;
    if (snprintf(gz, sizeof(gz), "%s.gz", path) < (int)sizeof(gz)) {
        f = fopen(gz, "r");
        zipped = f != NULL;
    }
    if (!f) f = fopen(path, "r");
    if (!f) {
        ESP_LOGE(TAG, "failed to open %s", path);
        httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "file not found");
        return ESP_FAIL;
    }

    httpd_resp_set_type(req, content_type);
    if (zipped) httpd_resp_set_hdr(req, "Content-Encoding", "gzip");
    char buf[512];
    size_t n;
    esp_err_t ret = ESP_OK;
    while ((n = fread(buf, 1, sizeof(buf), f)) > 0) {
        if (httpd_resp_send_chunk(req, buf, n) != ESP_OK) {
            ret = ESP_FAIL;
            break;
        }
    }
    fclose(f);
    if (ret == ESP_OK) {
        httpd_resp_send_chunk(req, NULL, 0); // terminate the chunked response
    }
    return ret;
}

static esp_err_t index_handler(httpd_req_t *req) {
    return send_file(req, "/spiffs/index.html", "text/html");
}

static esp_err_t style_handler(httpd_req_t *req) {
    return send_file(req, "/spiffs/style.css", "text/css");
}

static esp_err_t app_js_handler(httpd_req_t *req) {
    return send_file(req, "/spiffs/app.js", "application/javascript");
}

// Collapsible, movable panels: every page (the control page, /band, /ft8)
static esp_err_t panels_js_handler(httpd_req_t *req) {
    return send_file(req, "/spiffs/panels.js", "application/javascript");
}

#if CONFIG_BRIDGE_BOARD_S3
// The FT8 receiver's page (ft8_rx.h).
static esp_err_t ft8_page_handler(httpd_req_t *req) {
    return send_file(req, "/spiffs/ft8.html", "text/html");
}

static esp_err_t ft8_js_handler(httpd_req_t *req) {
    return send_file(req, "/spiffs/ft8.js", "application/javascript");
}

// The FPGA's designs live in the control page's Tang 20k block (tang.js); /mode, their old page, sends
// there.
static esp_err_t mode_page_handler(httpd_req_t *req) {
    httpd_resp_set_status(req, "302 Found");
    httpd_resp_set_hdr(req, "Location", "/#tang");
    return httpd_resp_send(req, NULL, 0);
}

// The band view's tracks, their browser decoders and those decoders' files (tracks.h): one handler,
// the file and its type in the route's user_ctx.
typedef struct { const char *path, *type; } static_file_t;
static const static_file_t BAND_FILES[] = {
    { "/spiffs/callcolor.js", "application/javascript" },   // the FT8 page too
    { "/spiffs/colors.js", "application/javascript" },      // track colours: every page
    { "/spiffs/tracks.js", "application/javascript" },
    { "/spiffs/engines.js", "application/javascript" },
    { "/spiffs/decoders.js", "application/javascript" },
    { "/spiffs/ftworker.js", "application/javascript" },
    { "/spiffs/ft8lib.js", "application/javascript" },
    { "/spiffs/ft8lib.wasm", "application/wasm" },
    { "/spiffs/geo.js", "application/javascript" },         // the FT8 page's map: outlines, prefixes
    { "/spiffs/ftmap.js", "application/javascript" },       // the FT8 page's map and contacts
};
static esp_err_t static_file_handler(httpd_req_t *req) {
    const static_file_t *f = req->user_ctx;
    httpd_resp_set_hdr(req, "Cache-Control", "max-age=60");
    return send_file(req, f->path, f->type);
}

// The new look's files (spiffs_data/ui/: the shared style and scripts, the fonts, the new views'
// own files): GET /ui/NAME is /spiffs/ui/NAME, its type by extension. Fonts never change (a year's
// cache); the rest a minute's, as the other files.
static const char *type_of(const char *name) {
    const char *e = strrchr(name, '.');
    if (!e) return "application/octet-stream";
    if (!strcmp(e, ".js")) return "application/javascript";
    if (!strcmp(e, ".css")) return "text/css";
    if (!strcmp(e, ".html")) return "text/html";
    if (!strcmp(e, ".woff2")) return "font/woff2";
    if (!strcmp(e, ".wasm")) return "application/wasm";
    if (!strcmp(e, ".json")) return "application/json";
    if (!strcmp(e, ".svg")) return "image/svg+xml";
    if (!strcmp(e, ".txt")) return "text/plain";
    return "application/octet-stream";
}

static esp_err_t ui_file_handler(httpd_req_t *req) {
    const size_t n = strcspn(req->uri, "?#");
    char path[48];
    if (n < 5 || n > 28 || strstr(req->uri, "..") ||
        snprintf(path, sizeof(path), "/spiffs%.*s", (int)n, req->uri) >= (int)sizeof(path)) {
        httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "file not found");
        return ESP_FAIL;
    }
    const char *type = type_of(path);
    httpd_resp_set_hdr(req, "Cache-Control", !strcmp(type, "font/woff2") ? "max-age=31536000, immutable" : "max-age=60");
    return send_file(req, path, type);
}

// The new look's views, beside the old pages (doc/plans/bridge-web-ui/PLAN.md): /v2/band the band
// monitor (its own page), /v2 and /v2/ft8 the bridge and FT8 pages themselves, which take the new
// look when their path starts with /v2.
static esp_err_t v2_page_handler(httpd_req_t *req) {
    const size_t n = strcspn(req->uri, "?#");
    const char *file = n == 8 && !strncmp(req->uri, "/v2/band", 8) ? "/spiffs/ui/band.html"
                     : n == 7 && !strncmp(req->uri, "/v2/ft8", 7)  ? "/spiffs/ft8.html"
                     : (n == 3 || (n == 4 && req->uri[3] == '/'))   ? "/spiffs/index.html"
                                                                    : NULL;
    if (!file) {
        httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "no such view");
        return ESP_FAIL;
    }
    return send_file(req, file, "text/html");
}

static esp_err_t tang_js_handler(httpd_req_t *req) {
    return send_file(req, "/spiffs/tang.js", "application/javascript");
}

// The band monitor's page (the FPGA's full-span monitor, fpga_monitor.h).
static esp_err_t band_page_handler(httpd_req_t *req) {
    return send_file(req, "/spiffs/band.html", "text/html");
}

static esp_err_t band_js_handler(httpd_req_t *req) {
    return send_file(req, "/spiffs/band.js", "application/javascript");
}
#endif

static bool s_mounted = false;

void control_page_storage_unmount(void) {
    if (!s_mounted) return;
    esp_vfs_spiffs_unregister("storage");
    s_mounted = false;
    ESP_LOGW(TAG, "\"storage\" SPIFFS unmounted");
}

bool control_page_storage_mount(void) {
    if (s_mounted) return true;
    esp_vfs_spiffs_conf_t conf = {
        .base_path = "/spiffs",
        .partition_label = "storage",
        .max_files = 3,
        .format_if_mount_failed = false,  // never wipe it: a bad image stays fixable by re-uploading
    };
    esp_err_t ret = esp_vfs_spiffs_register(&conf);
    if (ret != ESP_OK) {
        ESP_LOGE(TAG, "failed to mount \"storage\" SPIFFS partition (%s) — control page unavailable",
                  esp_err_to_name(ret));
        return false;
    }
    s_mounted = true;
    size_t total = 0, used = 0;
    esp_spiffs_info(conf.partition_label, &total, &used);
    FILE *f = fopen("/spiffs/index.html.gz", "r");
    if (!f) f = fopen("/spiffs/index.html", "r");
    if (f) fclose(f);
    ESP_LOGI(TAG, "control page storage mounted (SPIFFS: %u/%u bytes used, index.html %s)",
             (unsigned)used, (unsigned)total, f ? "present" : "MISSING");
    return f != NULL;
}

void control_page_start(void) {
    control_page_storage_mount();  // failure logged inside; routes are registered regardless

    httpd_handle_t server = ws_server_get_httpd();
    if (!server) {
        ESP_LOGE(TAG, "ws_server_get_httpd() returned NULL — call control_page_start() after ws_server_start()");
        return;
    }

    httpd_uri_t index_uri = { .uri = "/",          .method = HTTP_GET, .handler = index_handler };
    httpd_uri_t style_uri = { .uri = "/style.css", .method = HTTP_GET, .handler = style_handler };
    httpd_uri_t app_js_uri = { .uri = "/app.js",   .method = HTTP_GET, .handler = app_js_handler };
    ESP_ERROR_CHECK(ws_server_register_on(server, &index_uri));
    ESP_ERROR_CHECK(ws_server_register_on(server, &style_uri));
    ESP_ERROR_CHECK(ws_server_register_on(server, &app_js_uri));
    httpd_uri_t panels_uri = { .uri = "/panels.js", .method = HTTP_GET, .handler = panels_js_handler };
    ESP_ERROR_CHECK(ws_server_register_on(server, &panels_uri));
#if CONFIG_BRIDGE_BOARD_S3
    httpd_uri_t ft8_uri = { .uri = "/ft8", .method = HTTP_GET, .handler = ft8_page_handler };
    httpd_uri_t ft8_js_uri = { .uri = "/ft8.js", .method = HTTP_GET, .handler = ft8_js_handler };
    ESP_ERROR_CHECK(ws_server_register_on(server, &ft8_uri));
    ESP_ERROR_CHECK(ws_server_register_on(server, &ft8_js_uri));
    httpd_uri_t band_uri = { .uri = "/band", .method = HTTP_GET, .handler = band_page_handler };
    httpd_uri_t band_js_uri = { .uri = "/band.js", .method = HTTP_GET, .handler = band_js_handler };
    ESP_ERROR_CHECK(ws_server_register_on(server, &band_uri));
    ESP_ERROR_CHECK(ws_server_register_on(server, &band_js_uri));
    httpd_uri_t mode_uri = { .uri = "/mode", .method = HTTP_GET, .handler = mode_page_handler };
    httpd_uri_t tang_js_uri = { .uri = "/tang.js", .method = HTTP_GET, .handler = tang_js_handler };
    ESP_ERROR_CHECK(ws_server_register_on(server, &mode_uri));
    ESP_ERROR_CHECK(ws_server_register_on(server, &tang_js_uri));
    for (size_t i = 0; i < sizeof BAND_FILES / sizeof *BAND_FILES; i++) {
        httpd_uri_t u = { .uri = BAND_FILES[i].path + 7, .method = HTTP_GET, .handler = static_file_handler,
                          .user_ctx = (void *)&BAND_FILES[i] };       // the path without "/spiffs"
        if (ws_server_register_on(server, &u) != ESP_OK) ESP_LOGE(TAG, "could not register %s", u.uri);
    }
    httpd_uri_t ui_uri = { .uri = "/ui/*", .method = HTTP_GET, .handler = ui_file_handler };
    httpd_uri_t v2_uri = { .uri = "/v2*", .method = HTTP_GET, .handler = v2_page_handler };
    if (ws_server_register_on(server, &ui_uri) != ESP_OK) ESP_LOGE(TAG, "could not register /ui/*");
    if (ws_server_register_on(server, &v2_uri) != ESP_OK) ESP_LOGE(TAG, "could not register /v2*");
#endif
    ESP_LOGI(TAG, "control page routes registered at GET /");
}
