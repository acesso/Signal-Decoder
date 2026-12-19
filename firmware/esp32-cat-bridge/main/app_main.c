// ESP32 CAT bridge — sits between the uSDX BLACK_BRICK's CAT serial port
// and the Signal-Decoder web app, replacing a USB-serial cable with Wi-Fi.
// Target board: AI-Thinker ESP32-A1S Audio Kit — see bridge_config.h.
//
// Data path: radio <--UART2--> cat_bridge <--callback--> ws_server <--WS--> browser
// Status:    bridge_state (mutex-guarded snapshot) <-- http_control --> GET /status, POST /reset
// Control UI: control_page serves a standalone status/Wi-Fi/restart page at GET /
// PA safety: pa_watchdog forces the external miniPA70 off if it's sensed
//            energized for too long — see main/doc/PA_WATCHDOG_DESIGN.md
//
// Framework-pinned Wi-Fi/lwIP tasks run on core 0; the CAT UART reader is
// pinned exclusively to core 1 (see bridge_config.h's task-placement
// notes), so radio I/O timing is never contended with network stack activity.
#include "esp_log.h"
#include "esp_ota_ops.h"

#include "audio_monitor.h"
#include "audio_sniff.h"
#include "aux_serial.h"
#if CONFIG_BRIDGE_BOARD_S3
#include "iq_dsp.h"
#include "status_display.h"
#include "time_sync.h"
#include "ft8_rx.h"
#include "ft8_tx.h"
#include "ft8_auto.h"
#include "qso_log.h"
#include "psk_report.h"
#include "tx_control.h"
#include "log_ring.h"
#include "fpga_link.h"
#include "fpga_ft8.h"
#include "fpga_view.h"
#include "fpga_monitor.h"
#include "fpga_track.h"
#include "tracks.h"
#include "fpga_ldpc.h"
#include "fpga_demod.h"
#endif
#include "audio_ws.h"
#include "bridge_settings.h"
#include "bridge_state.h"
#include "cat_bridge.h"
#include "cat_log.h"
#include "control_page.h"
#include "cpu_monitor.h"
#include "http_control.h"
#include "led_status.h"
#include "pa_watchdog.h"
#include "io_routing.h"
#include "wifi_net.h"
#include "ws_server.h"
#include "cJSON.h"
#include "esp_heap_caps.h"

static const char *TAG = "app_main";

// cJSON in PSRAM first: the internal RAM is a few KB here, and a parse that runs out of it just returns
// nothing (the saved tracks loaded as none)
static void *cjson_alloc(size_t n) { return heap_caps_malloc_prefer(n, 2, MALLOC_CAP_SPIRAM, MALLOC_CAP_DEFAULT); }

void app_main(void) {
#if CONFIG_BRIDGE_BOARD_S3
    cJSON_InitHooks(&(cJSON_Hooks){ .malloc_fn = cjson_alloc, .free_fn = free });
#endif
#if CONFIG_BRIDGE_BOARD_S3
    log_ring_start();         // first: the console log kept for GET /log, boot included
#endif
    ESP_LOGI(TAG, "esp32-cat-bridge starting");

    bridge_settings_init();   // NVS init — must run before anything reads persisted settings
    bridge_state_init();
    cpu_monitor_start();      // pins CPU freq to its fixed boot value — no ordering dependency on anything else
    cat_log_init();           // before cat_bridge_start() so no early CAT frames are missed
    led_status_start();       // no ordering dependency — wifi_net/cat_bridge feed it state after
    pa_watchdog_start();       // after led_status_start() — calls led_status_set_pa_emergency()
    wifi_net_start();
    ws_server_start();
#if CONFIG_BRIDGE_BOARD_S3
    log_ring_register();      // GET /log, as early as the server exists
#endif
    audio_ws_start(ws_server_get_httpd()); // needs ws_server's httpd handle — after ws_server_start()
    audio_sniff_start(ws_server_get_httpd()); // read-only mic-to-radio tap — see audio_sniff.h
    http_control_start();     // needs ws_server's httpd handle — after ws_server_start()
    aux_serial_start(ws_server_get_httpd());  // S3 only: tuner + frequency-module serial lines (no-op on the A1S)
#if CONFIG_BRIDGE_BOARD_S3
    iq_dsp_start(ws_server_get_httpd());      // I/Q spectrum + passband streams (iq_dsp.h)
#endif
    control_page_start();     // standalone control UI — same httpd instance
    cat_bridge_start(ws_server_send_to_client);
    audio_monitor_start();    // needs audio_ws_start() already registered its rx callback slot
    io_routing_start(ws_server_get_httpd());  // /capabilities, /routing — after the audio backend and iq_dsp exist
#if CONFIG_BRIDGE_BOARD_S3
    status_display_start(ws_server_get_httpd());  // the edge-mounted LCD — draws what the modules above measure
    time_sync_start();        // SNTP + /time; after the converters, which need the internal RAM first
    ft8_rx_start();           // FT8 receiver + decode benchmark (ft8_rx.h) — after the audio backend
    ft8_tx_start();           // FT8 transmitter, one message by hand (ft8_tx.h)
    qso_log_start();          // the QSO log in flash (qso_log.h)
    ft8_auto_start();         // automatic QSOs, off at boot (ft8_auto.h)
    tx_control_start();       // who may transmit: the bridge or its clients (tx_control.h)
    psk_report_start();       // PSK Reporter uploads of what the receiver hears (psk_report.h)
    fpga_link_start();        // bridge v3: SPI to the FPGA, GET /fpga-status (fpga_link.h)
    fpga_ft8_start();         // bridge v3: the FPGA's FT8 spectrogram for ft8_rx (fpga_ft8.h)
    fpga_view_start();        // bridge v3: the station display's text views and the Dock's keys (fpga_view.h)
    fpga_monitor_start();     // bridge v3: the band map from the full-span monitor (fpga_monitor.h)
    fpga_track_start();       // bridge v3: the tracking slots, narrow channels on signals (fpga_track.h)
    tracks_start();           // bridge v3: the user's tracks on the band view (tracks.h)
    fpga_ldpc_start();        // bridge v3: the FPGA's LDPC engine for the deep FT8 decoder (fpga_ldpc.h)
    fpga_demod_start();       // and its demodulator for the deep decoder's first pass (fpga_demod.h)
#endif


    // OTA rollback gate (see partitions.csv / ota_handler()). With
    // CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE, an image written by POST /ota
    // boots exactly ONCE in ESP_OTA_IMG_PENDING_VERIFY; if it never marks
    // itself valid, the bootloader reverts to the previous slot on the next
    // reset. Marking here — at the END of app_main, after every subsystem
    // above has started — means a build that crashes or aborts during
    // bringup (the realistic way a bad flash bricks this unit, since the
    // bridge is normally out of UART reach) rolls itself back instead of
    // needing the cable. Deliberately NOT gated on WiFi having associated:
    // the bridge must stay recoverable when it boots somewhere its
    // configured AP doesn't exist, and rolling back over a missing network
    // would strand a perfectly good image.
    const esp_partition_t *running = esp_ota_get_running_partition();
    esp_ota_img_states_t ota_state;
    if (running && esp_ota_get_state_partition(running, &ota_state) == ESP_OK &&
        ota_state == ESP_OTA_IMG_PENDING_VERIFY) {
        esp_err_t mark_err = esp_ota_mark_app_valid_cancel_rollback();
        // the end of bringup has next to no internal RAM (its otadata mmap failed with ESP_ERR_NO_MEM
        // on 2026-12-12, leaving the image to roll back on the next reset): again as it frees up
        for (int i = 0; i < 30 && mark_err == ESP_ERR_NO_MEM; i++) {
            vTaskDelay(pdMS_TO_TICKS(1000));
            mark_err = esp_ota_mark_app_valid_cancel_rollback();
        }
        if (mark_err == ESP_OK) {
            ESP_LOGW(TAG, "OTA image on '%s' marked valid — rollback cancelled", running->label);
        } else {
            ESP_LOGE(TAG, "failed to mark OTA image valid (%s) — this build will roll back on next reset",
                     esp_err_to_name(mark_err));
        }
    }
    ws_server_set_ready();   // clients in only now (ws_server.c)
    ESP_LOGI(TAG, "bridge running");
}
