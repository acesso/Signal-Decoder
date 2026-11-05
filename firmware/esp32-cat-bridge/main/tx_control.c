#include "tx_control.h"

#include <stdatomic.h>
#include <stdio.h>
#include <string.h>

#include "esp_http_server.h"
#include "esp_log.h"

#include "audio_monitor.h"
#include "bridge_settings.h"
#include "ft8_auto.h"
#include "ft8_tx.h"
#include "ws_server.h"

static const char *TAG = "tx_control";

#define NVS_OWNER "tx_owner"

static atomic_int s_owner = TX_OWNER_BRIDGE;

tx_owner_t tx_control_owner(void) { return (tx_owner_t)atomic_load(&s_owner); }

size_t tx_control_filter_client(const uint8_t *data, size_t len, uint8_t *out, bool *dropped) {
    *dropped = false;
    if (atomic_load(&s_owner) != TX_OWNER_BRIDGE) {
        memcpy(out, data, len);
        return len;
    }
    // Frame by frame (';'-terminated): a frame starting "TX" keys the radio.
    size_t kept = 0, start = 0;
    for (size_t i = 0; i <= len; i++) {
        if (i < len && data[i] != ';') continue;
        size_t end = i < len ? i + 1 : len;  // with its ';', or a trailing partial frame
        size_t s = start;
        while (s < end && (data[s] == ' ' || data[s] == '\r' || data[s] == '\n')) s++;
        bool tx = end - s >= 2 && (data[s] == 'T' || data[s] == 't') && (data[s + 1] == 'X' || data[s + 1] == 'x');
        if (tx) *dropped = true;
        else { memcpy(out + kept, data + start, end - start); kept += end - start; }
        start = end;
    }
    return kept;
}

static esp_err_t send_json(httpd_req_t *req, const char *status, const char *body) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    httpd_resp_set_type(req, "application/json");
    if (status) httpd_resp_set_status(req, status);
    return httpd_resp_sendstr(req, body);
}

static esp_err_t get(httpd_req_t *req) {
    char b[80];
    audio_monitor_tx_status_t st;
    audio_monitor_tx_get_status(&st);
    snprintf(b, sizeof(b), "{\"owner\":\"%s\",\"keyed\":%s}", atomic_load(&s_owner) == TX_OWNER_BRIDGE ? "bridge" : "client",
             ft8_tx_radio_keyed() || st.playing ? "true" : "false");
    return send_json(req, NULL, b);
}

static esp_err_t post(httpd_req_t *req) {
    char body[64] = { 0 };
    httpd_req_recv(req, body, req->content_len < sizeof(body) - 1 ? req->content_len : sizeof(body) - 1);
    int want;
    if (strstr(body, "\"bridge\"")) want = TX_OWNER_BRIDGE;
    else if (strstr(body, "\"client\"")) want = TX_OWNER_CLIENT;
    else return send_json(req, "400 Bad Request", "{\"error\":\"owner is bridge or client\"}");
    if (want != atomic_load(&s_owner)) {
        audio_monitor_tx_status_t st;
        audio_monitor_tx_get_status(&st);
        if (ft8_tx_radio_keyed() || st.playing || ft8_tx_busy())
            return send_json(req, "409 Conflict", "{\"error\":\"not while something transmits: try again after it\"}");
        if (want == TX_OWNER_CLIENT && ft8_auto_is_on())
            return send_json(req, "409 Conflict", "{\"error\":\"the bridge's automatic QSOs are on: stop them first\"}");
        atomic_store(&s_owner, want);
        bridge_settings_set_str(NVS_OWNER, want == TX_OWNER_BRIDGE ? "bridge" : "client");
        ESP_LOGW(TAG, "TX control: %s", want == TX_OWNER_BRIDGE ? "the bridge" : "clients (the web app)");
    }
    return get(req);
}

void tx_control_start(void) {
    char v[8];
    if (bridge_settings_get_str(NVS_OWNER, v, sizeof(v))) atomic_store(&s_owner, strcmp(v, "client") ? TX_OWNER_BRIDGE : TX_OWNER_CLIENT);
    httpd_handle_t server = ws_server_get_httpd();
    httpd_uri_t g = { .uri = "/tx-control", .method = HTTP_GET, .handler = get };
    httpd_uri_t p = { .uri = "/tx-control", .method = HTTP_POST, .handler = post };
    if (httpd_register_uri_handler(server, &g) != ESP_OK || httpd_register_uri_handler(server, &p) != ESP_OK)
        ESP_LOGE(TAG, "could not register /tx-control");
    ESP_LOGI(TAG, "TX control: %s", atomic_load(&s_owner) == TX_OWNER_BRIDGE ? "the bridge" : "clients");
}
