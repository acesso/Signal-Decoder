// The console log over Wi-Fi (S3): everything ESP_LOG prints is also kept in
// a 16 KB ring in PSRAM, so a bridge out of USB reach can be read remotely
// (a module that failed to start, a warning before a reboot).
//
//   GET /log   the ring's text, oldest first (text/plain)
#pragma once

/** Hooks ESP_LOG's output; call first in app_main, so the boot is caught. */
void log_ring_start(void);

/** Registers GET /log; after the HTTP server exists. */
void log_ring_register(void);
