// Central pin/parameter map for the ESP32 CAT bridge. Change wiring here,
// not scattered through the drivers.
//
// Target board: AI-Thinker ESP32-A1S Audio Kit. This is a WROVER-class
// module (8MB PSRAM — GPIO16/17 are internally reserved for it and not
// even broken out to the header) with an onboard ES8388 audio codec
// (I2C control on GPIO32/33, I2S audio on GPIO0/25/26/27/35) and status
// LEDs. Only 7 header GPIOs are nominally "free" (0, 5, 18, 19, 21, 22,
// 23) and all 7 are claimed: CAT UART (18/23), the codec's PA-enable line
// (21), the status LED (22), I2S MCLK (0), and — as of the PA safety
// watchdog below — PA_SENSE_PIN/PA_EMERGENCY_PIN (19/5), freed up from an
// earlier design that used the SD card slot's GPIO2/GPIO4/GPIO13 instead
// (no clean header/pin access there).
#pragma once

#include "driver/gpio.h"
#include "driver/i2c_master.h"
#include "driver/i2s_std.h"
#include "driver/uart.h"
#include "sdkconfig.h"

// ── Board ────────────────────────────────────────────────────────────────────
// Chosen by the target chip (main/Kconfig.projbuild): the AI-Thinker ESP32-A1S
// (ES8388 codec) or the ESP32-S3-N16R8 board with discrete converters (see
// main/doc/S3_PORT_PLAN.md). Pins below are grouped per board; everything not
// in an #if is shared.
#if CONFIG_BRIDGE_BOARD_S3
#define BRIDGE_BOARD_NAME "s3"
#else
#define BRIDGE_BOARD_NAME "a1s"
#endif

// ── Bridge firmware version + capabilities ──────────────────────────────────
// Follows the same versioning spirit as the radio firmware itself (queried
// over CAT via FV; — see firmware/usdxBLACKBRICK): a version string the web
// app can display/log, PLUS a capability list so it can gate UI on "does
// THIS bridge support X" instead of parsing/comparing version numbers.
// Bump BRIDGE_FIRMWARE_VERSION on any change to the HTTP control surface or
// wire protocol; add to BRIDGE_FEATURES (http_control.c) when a whole new
// capability lands (e.g. "audio" once WebRTC firmware exists) — features are
// additive and never removed once shipped, so an older web app talking to a
// newer bridge just ignores flags it doesn't recognize.
#define BRIDGE_FIRMWARE_VERSION "0.16.0"

// ── Wi-Fi (station mode) ────────────────────────────────────────────────────
// Credentials come from Kconfig (idf.py menuconfig -> "CAT Bridge Config"),
// not hardcoded here, so they aren't committed to the repo in plaintext.
#if CONFIG_BRIDGE_BOARD_S3
#define BRIDGE_HOSTNAME        "usdx-bridge-s3" // its own mDNS name, so both bridges can share a network
#else
#define BRIDGE_HOSTNAME        "usdx-bridge"   // usdx-bridge.local via mDNS
#endif
#define BRIDGE_WIFI_MAXIMUM_RETRY 10

// ── CAT UART (radio side) ───────────────────────────────────────────────────
// Plugs into the uSDX BLACK_BRICK's CAT cable in place of the USB-serial
// adapter. Kenwood TS-480-style ASCII protocol, semicolon-terminated frames,
// baud is configurable at the radio (menu) — the bridge just has to match it.
//
// GPIO18 (TX) / GPIO23 (RX) — chosen deliberately over the other free
// header pins: GPIO0 is a boot-strap pin (risky to also drive from an
// external UART), GPIO21 drives the onboard PA-enable, GPIO22 drives the
// status LED, and GPIO5/19 are now claimed by the PA safety watchdog below
// — no advantage to picking any of them instead. This leaves UART0
// (GPIO1/3, wired to the onboard USB-serial chip) completely free for
// flashing/ESP_LOG the whole time the CAT cable is connected.
#if CONFIG_BRIDGE_BOARD_S3
// S3: the data header follows the level shifter's LV row (LV1 LV2 LV GND
// LV3 LV4) and lands straight on pins 9-14. LV1 is taken as TX; if CAT stays
// silent, swap TX and RX here, no rewiring.
#define CAT_UART_TX_PIN        GPIO_NUM_9
#define CAT_UART_RX_PIN        GPIO_NUM_10
#define CAT_UART_PORT          UART_NUM_1
#else
#define CAT_UART_TX_PIN        GPIO_NUM_18
#define CAT_UART_RX_PIN        GPIO_NUM_23
#define CAT_UART_PORT          UART_NUM_2
#endif
#define CAT_UART_BAUD_DEFAULT  38400
#define CAT_UART_RX_BUF_SIZE   1024
#define CAT_UART_TX_BUF_SIZE   1024

// ── WebSocket server (browser side) ─────────────────────────────────────────
// The radio itself is a single shared resource, but multiple browser tabs/
// operators can watch the same session concurrently — bytes from the radio
// broadcast to every connected client, and a command from any of them goes
// straight to the radio (last writer wins on the wire, same as it would if
// two people fought over one physical knob).
#define WS_SERVER_PORT          80
#define WS_MAX_CLIENTS          4

// Separate route/client set from /cat (WS_MAX_CLIENTS above) — a browser
// tab debugging CAT doesn't necessarily want an open mic/speaker session,
// and vice versa. Same httpd instance/port, just a different URI.
// AUDIO_WS_MAX_CLIENTS is deliberately small: each open audio session
// means real, continuous UART/I2S-competing work (RMS + WS framing on
// every ~50ms buffer), unlike /cat's near-idle text frames.
#define AUDIO_WS_MAX_CLIENTS    2

// ── Audio codec (ES8388, onboard) ───────────────────────────────────────────
// Pin map + I2C address cross-verified against community A1S v2.2 board
// support files (ESP-ADF forks, arduino-audiokit) — Espressif's own esp-adf
// repo no longer ships a board file for this exact board, so no primary
// source could be checked. PA polarity (ES8388_PA_REVERTED) is the one
// unconfirmed value — no source gave an explicit active-high/active-low
// statement, only circumstantial evidence pointing to active-high (false).
// Revisit if the amp turns out to be permanently on or permanently silent.
#if CONFIG_BRIDGE_BOARD_A1S
#define ES8388_I2C_PORT         I2C_NUM_0
#define ES8388_I2C_SDA_PIN      GPIO_NUM_33
#define ES8388_I2C_SCL_PIN      GPIO_NUM_32
#define ES8388_I2C_ADDR         0x20            // 8-bit form; esp_codec_dev right-shifts internally
#define ES8388_I2S_PORT         I2S_NUM_0
#define ES8388_I2S_MCLK_PIN     GPIO_NUM_0
#define ES8388_I2S_BCLK_PIN     GPIO_NUM_27
#define ES8388_I2S_WS_PIN       GPIO_NUM_25
#define ES8388_I2S_DOUT_PIN     GPIO_NUM_26     // ESP32 -> codec DAC (audio out)
#define ES8388_I2S_DIN_PIN      GPIO_NUM_35     // codec ADC -> ESP32 (audio in)
#define ES8388_PA_ENABLE_PIN    GPIO_NUM_21
#define ES8388_PA_REVERTED      false           // unconfirmed — see note above
// The /audio WebSocket's wire rate IS the codec/I2S hardware's actual
// rate — no oversampling layer (an earlier 4x-fixed-oversample design was
// tried and then dropped: A/B testing on real hardware showed the
// averaging-vs-naive-decimation toggle it enabled made no audible/visible
// difference, so it was pure complexity for no measured benefit — see
// bridge_settings.h's sample-rate comment for what actually mattered).
// Live-switchable via POST /sample-rate, but NOT reconfigured on the fly:
// changing it persists the new rate to NVS and reboots the bridge, same
// pattern as changing WiFi credentials — a live I2S/codec reclock was
// deliberately avoided after discovering esp_codec_dev_open() silently
// resets other state on every call (see audio_monitor.c's RX-slot
// re-apply comment for that history); rebooting sidesteps repeating that
// class of bug rather than trying to reconfigure this exact hardware path
// live a third time. This #define is only the FIRST-BOOT fallback (no
// Kconfig-level default exists for this any more than for WiFi
// credentials) — see bridge_settings_get_sample_rate_hz() for the actual
// value used once anything has been saved.
#define ES8388_SAMPLE_RATE_HZ   8000
#define ES8388_MASTER_MODE      true            // ESP32 drives I2S clocks, ES8388 is I2S slave
#endif // CONFIG_BRIDGE_BOARD_A1S

#if CONFIG_BRIDGE_BOARD_S3
// S3 converters (S3_PORT_PLAN.md "Clocking" and "Draft pin map"); used once the
// audio stages land. I/Q: the WM8782 module is the clock master and I2S0 its
// slave. Audio: I2S1 is master at 48 kHz, clocked by the module's 24.576 MHz
// crystal on S3_EXT_MCLK_PIN (also wired to the PCM1808's SCKI).
// Order matches the WM8782 module's header as mounted (draft 4: reading
// B LR D CLK under S3 pins 4 5 6 7 — hardware/bridge-s3/wiring.md), so the
// wires run straight across without crossing. CLK reaches GPIO7 through the
// 74LVC1G157 buffer; the S3 takes its external master clock on any pin.
#define S3_EXT_MCLK_PIN         GPIO_NUM_7
#define S3_EXT_MCLK_HZ          24576000
#define S3_IQ_I2S_PORT          I2S_NUM_0
#define S3_IQ_BCLK_PIN          GPIO_NUM_4
#define S3_IQ_WS_PIN            GPIO_NUM_5
#define S3_IQ_DIN_PIN           GPIO_NUM_6
#define S3_AUDIO_I2S_PORT       I2S_NUM_1
// Order chosen so the bottom-face wires to the PCM1808 (BCK OUT LRC, left to
// right) and on to the PCM5102A never cross (hardware/bridge-s3/wiring.md):
#define S3_AUDIO_DOUT_PIN       GPIO_NUM_15     // S3 -> PCM5102 DIN
#define S3_AUDIO_BCLK_PIN       GPIO_NUM_16
#define S3_AUDIO_DIN_PIN        GPIO_NUM_17     // PCM1808 DOUT -> S3
#define S3_AUDIO_WS_PIN         GPIO_NUM_18
#define S3_DAC_XSMT_PIN         GPIO_NUM_8      // PCM5102 soft mute (low = muted)
// Generic serial lines for the tuner and the frequency-sensing module (last
// priority; 9600 8N1 until the devices are known).
#define S3_TUNER_UART_PORT      UART_NUM_2
#define S3_TUNER_TX_PIN         GPIO_NUM_12
#define S3_TUNER_RX_PIN         GPIO_NUM_13
#define S3_FREQ_UART_PORT       UART_NUM_0
#define S3_FREQ_TX_PIN          GPIO_NUM_47     // moved off GPIO1/2 for the status LCD
#define S3_FREQ_RX_PIN          GPIO_NUM_21
// Status LCD (Nokia 5110, PCD8544) soldered onto the top-edge pads beside the
// free J3 header, hanging up (doc/plans/s3-status-lcd/PLAN.md, wiring.md
// section 11): each pad links straight to the J3 pin beside it. 43/44 are
// UART0's pins, free because the console is on USB-Serial/JTAG; 41/42 are
// JTAG, free because debugging runs over USB too.
// Bridge v3: the SPI link to the FPGA, on H_SPI (hardware/bridge-v3/wiring.md,
// section 4). MISO and MOSI pass through 330 Ω on floor −1 (R1, R5).
#define S3_FPGA_SPI_HOST        SPI3_HOST
#define S3_FPGA_SCLK_PIN        GPIO_NUM_38
#define S3_FPGA_MOSI_PIN        GPIO_NUM_39
#define S3_FPGA_MISO_PIN        GPIO_NUM_40
#define S3_FPGA_CS_PIN          GPIO_NUM_3
#define S3_LCD_SPI_HOST         SPI2_HOST
#define S3_LCD_LED_PIN          GPIO_NUM_43     // backlight, driven directly (under 20 mA), PWM
#define S3_LCD_CLK_PIN          GPIO_NUM_44
#define S3_LCD_DIN_PIN          GPIO_NUM_1
#define S3_LCD_DC_PIN           GPIO_NUM_2
#define S3_LCD_RST_PIN          GPIO_NUM_42
#define S3_LCD_CE_PIN           GPIO_NUM_41
#endif // CONFIG_BRIDGE_BOARD_S3

// ── Status LED (onboard, shared with a button — see wiring notes in the
// README) ───────────────────────────────────────────────────────────────────
// Single LED on GPIO22 (an independent pin, not shared with any button).
// Used to be two LEDs (GPIO22 in + GPIO19 out, showing per-direction audio
// RMS level) — GPIO19 was freed to give the PA safety watchdog below a
// real header pin instead of the SD-card pads, so audio-level display was
// dropped rather than trying to fold two independent levels onto one LED.
// Wi-Fi connecting/AP-fallback/PA-emergency states still show as distinct
// blink patterns on this one LED — see led_status.c for the priority order.
#if CONFIG_BRIDGE_BOARD_S3
#define LED_STATUS_PIN          GPIO_NUM_48     // onboard WS2812 RGB LED (led_strip over RMT)
#else
#define LED_STATUS_PIN          GPIO_NUM_22
#endif
#define LED_PWM_FREQ_HZ         2000
#define LED_PWM_RESOLUTION      LEDC_TIMER_8_BIT

// ── PA safety watchdog ───────────────────────────────────────────────────────
// Guards against the uSDX hanging with the external miniPA70 amplifier's PTT
// still asserted — see main/doc/PA_WATCHDOG_DESIGN.md for the full design
// and the miniPA70/GPIO research it's based on.
//
// PA_SENSE_PIN reads a signal the user's own interface board derives from
// the miniPA70's OWN energized 12V leg (after their level-shifting down to
// safe logic) — not the uSDX's PA-send command line. The miniPA70 itself
// (a bare, undocumented kit amp — two-pin PTT-in via a PNP-driven relay, no
// feedback of its own) can't be sensed directly; this is the one signal
// that proves the PA hardware is truly on, independent of whether the
// uSDX's command line or the interface board's own level-shifting are
// behaving correctly. That independence is the entire point of a watchdog.
//
// Both lines are switched by an NPN (2N2222) low-side transistor on the
// interface board behind forward-biased isolation diodes, so both have
// non-obvious polarity — pa_watchdog.c's polarity block is the single
// source of truth. PA_SENSE_PIN is ACTIVE LOW: the collector floats and the
// level shifter's pull-up holds it HIGH while the PA is idle, and grounds
// it LOW once the PA is energized.
//
// PA_EMERGENCY_PIN is a clamp line driving that transistor's base — LOW
// (idle) leaves the isolation diode unbiased so the radio's own signal
// controls the PA normally; driven HIGH only once PA_MAX_ON_SECONDS of
// continuous PA_SENSE_PIN=energized has elapsed, biasing the base on,
// grounding the PA keying loop and forcing the PA off regardless of what
// the radio is doing. Latches HIGH until manually cleared (see
// POST /pa-emergency-clear) — deliberately does not auto-recover once
// PA_SENSE_PIN returns to idle, so a real hardware fault can't flap
// silently. LOW-when-idle also suits GPIO5 being an ESP32 strapping pin.
//
// Both pins are now on the main header, not the SD-card pads — GPIO19 (was
// LED_AUDIO_OUT_PIN, freed above) for PA_SENSE_PIN, GPIO5 (previously the
// one genuinely unused header pin) for PA_EMERGENCY_PIN. This replaces an
// earlier design that used GPIO13/GPIO2/GPIO4 (all SD-card pads, with no
// clean header/pin access) — see git history for that design's own
// hard-won pull-up findings (GPIO2 in particular reads a permanent false
// HIGH from the board's own SD-bus pull-up) if these header pins ever turn
// out to have similar surprises. NEITHER of these header pins has been
// bench-verified yet with the real interface board wired up — confirm both
// read/drive as expected before trusting the watchdog on real hardware.
#if CONFIG_BRIDGE_BOARD_S3
#define PA_SENSE_PIN            GPIO_NUM_14   // LV4
#define PA_EMERGENCY_PIN        GPIO_NUM_11   // LV3
#else
#define PA_SENSE_PIN            GPIO_NUM_19
#define PA_EMERGENCY_PIN        GPIO_NUM_5
#endif
// Master enable for actually ASSERTING the emergency clamp. Set to 0 while
// the interface board's clamp diode sits on the transistor's base junction:
// in that topology asserting the clamp turns the switching transistor ON,
// grounding the PA key line, which KEYS the amplifier instead of shutting it
// down (confirmed on hardware 2026-08-31 — see pa_watchdog.h's KNOWN
// LIMITATION 2). Sensing, state publishing, logging and the manual
// clear endpoint all remain fully functional; only the automatic assert is
// suppressed. Set back to 1 once the hardware has a genuine shutdown path
// (base-steal NPN across base-emitter, or a series interrupt in the key line).
#define PA_WATCHDOG_TRIP_ENABLED 0

#define PA_MAX_ON_SECONDS       300     // placeholder — tune to the longest
                                        // realistic legitimate transmission
                                        // for this station, with real margin

// ── Task placement ───────────────────────────────────────────────────────────
// Two-core split, deliberately along "what this bridge fundamentally does"
// lines: core 0 owns Wi-Fi/network/control — the framework's own Wi-Fi/lwIP
// tasks, pinned there by sdkconfig (CONFIG_ESP_WIFI_TASK_PINNED_TO_CORE_0
// is the ESP-IDF default, CONFIG_LWIP_TCPIP_TASK_AFFINITY_CPU0=y makes lwIP
// match it explicitly rather than floating); the httpd worker task,
// EXPLICITLY pinned there too (ws_server.c's config.core_id = 0) since it's
// what actually sends every /cat and /audio broadcast frame — if it drifted
// onto core 1 it would contend directly with the tasks core-1 isolation
// exists to protect; and led_status, purely cosmetic visual feedback with
// no timing requirement core-sharing would ever break, left unpinned.
// Core 1 owns every task that's actually the bridge's real-time "relay"
// work — CAT UART, audio codec I/O, and the PA safety watchdog's polling —
// grouped deliberately so none of it is ever contended by Wi-Fi/network activity.
//
// Priority order on RELAY_TASK_CORE (highest wins): CAT UART reader (radio
// protocol correctness — a dropped/garbled CAT byte breaks the whole
// session, the highest possible stakes here) > PA watchdog (safety-
// critical timing, but genuinely light work — one GPIO read per 100ms) >
// audio codec I/O (a dropped audio buffer is a barely-perceptible glitch,
// tolerant of occasional scheduling jitter the other two aren't). All
// three use blocking-with-timeout calls under the hood (uart_read_bytes'
// own 20ms timeout, esp_codec_dev's DMA-backed I2S, GPIO polling's own
// vTaskDelay) — none of them busy-wait, so this is normal FreeRTOS
// preemption between real tasks, not a risk of one starving another.
#define RELAY_TASK_CORE          1
#define CAT_BRIDGE_TASK_CORE     RELAY_TASK_CORE
#define CAT_BRIDGE_TASK_PRIO     10
#define PA_WATCHDOG_TASK_CORE    RELAY_TASK_CORE
#define PA_WATCHDOG_TASK_PRIO    4
#define AUDIO_MONITOR_TASK_CORE  RELAY_TASK_CORE
#define AUDIO_MONITOR_TASK_PRIO  3

// POST /tx-play's one-shot buffer-playback task (audio_monitor.c's
// tx_play_task()) — same core as the rest of the real-time relay work and
// the SAME priority as audio_task itself: it feeds
// audio_monitor_report_out_samples() (-> esp_codec_dev_write()) at the
// exact same READ_WINDOW_MS-scale cadence audio_task's RX side reads at,
// so it's the same class of "steady, blocking-with-timeout, real-time
// audio I/O" work, not busy-work that needs to be kept below it. Explicitly
// NOT run on the httpd worker (core 0) — see UPSAMPLE_SINC_HALF_WIDTH's
// comment in audio_monitor.c for the real watchdog-reboot incident that
// happened the one time CPU-heavy work landed in that shared context
// during TX.
#define TX_PLAY_TASK_CORE        RELAY_TASK_CORE
#define TX_PLAY_TASK_PRIO        AUDIO_MONITOR_TASK_PRIO
