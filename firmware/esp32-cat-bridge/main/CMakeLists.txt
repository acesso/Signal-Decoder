# Board-specific sources and components: the A1S drives its ES8388 through
# esp_codec_dev; the S3 board has discrete converters and an RGB status LED
# (led_strip). Keyed on IDF_TARGET, not CONFIG_BRIDGE_BOARD_*: ESP-IDF resolves
# component requirements before sdkconfig exists, and the board follows the
# target one-to-one (main/Kconfig.projbuild).
if(IDF_TARGET STREQUAL "esp32s3")
    set(board_srcs "audio_monitor_s3.c" "iq_dsp.c" "ws_fanout.c" "lcd_pcd8544.c" "lcd_gfx.c" "status_display.c" "time_sync.c")
    set(board_requires led_strip esp-dsp lwip espcoredump spi_flash)
    # ft8_lib (lib/ft8_lib) for the FT8 receiver (ft8_rx.c).
    set(ft8lib "${CMAKE_CURRENT_SOURCE_DIR}/../../../lib/ft8_lib")
    set(ft8lib_srcs
        "${ft8lib}/ft8/constants.c" "${ft8lib}/ft8/crc.c" "${ft8lib}/ft8/decode.c" "${ft8lib}/ft8/encode.c"
        "${ft8lib}/ft8/ldpc.c" "${ft8lib}/ft8/message.c" "${ft8lib}/ft8/text.c" "${ft8lib}/common/monitor.c"
        "${ft8lib}/fft/kiss_fft.c" "${ft8lib}/fft/kiss_fftr.c" "ft8_deep.c")
    list(APPEND board_srcs "ft8_rx.c" "ft8_tx.c" "ft8_seq.c" "ft8_auto.c" "qso_log.c" "qso_adif.c" "band_sched.c" "psk_report.c" "tx_control.c" "log_ring.c" "fpga_link.c" "fpga_ft8.c" "fpga_view.c" "fpga_monitor.c" "fpga_track.c" "track_dec.c" "sdec.c" "fpga_ldpc.c" "fpga_demod.c" "ft4_deep.c" "ft4_rx.c" "band_plan.c" ${ft8lib_srcs})
    set(board_includes "${ft8lib}")
else()
    set(board_srcs "audio_monitor.c")
    set(board_includes "")
    set(board_requires esp_codec_dev)
endif()

idf_component_register(
    SRCS
        ${board_srcs}
        "app_main.c"
        "bridge_state.c"
        "bridge_settings.c"
        "wifi_net.c"
        "cat_bridge.c"
        "ws_server.c"
        "http_control.c"
        "io_routing.c"
        "control_page.c"
        "led_status.c"
        "audio_ws.c"
        "audio_sniff.c"
        "audio_iq.c"
        "pa_watchdog.c"
        "cpu_monitor.c"
        "cat_log.c"
        "radio_ota.c"
        "mem_bench.c"
        "aux_serial.c"
        "tracks.c"
    INCLUDE_DIRS "."
    PRIV_INCLUDE_DIRS ${board_includes}
    REQUIRES
        esp_wifi
        esp_netif
        esp_event
        esp_system
        nvs_flash
        driver
        mdns
        esp_http_server
        esp_timer
        freertos
        spiffs
        ${board_requires}
        esp_pm
        json
        heap
        esp_partition
        app_update
)

# ft8_lib: built for speed (the rest of the firmware is -Og), its allocations
# in PSRAM (ft8_psram.h), and its own warnings left to upstream.
if(IDF_TARGET STREQUAL "esp32s3")
    set_source_files_properties(${ft8lib_srcs} PROPERTIES COMPILE_OPTIONS
        "-O2;-include;${CMAKE_CURRENT_SOURCE_DIR}/ft8_psram.h;-w")
    set_source_files_properties("ft8_rx.c" "ft8_tx.c" "sdec.c" PROPERTIES COMPILE_OPTIONS "-O2")
    # the FT4 decoder (ft4_rx.c): ft8_lib's allocation rule (its buffers in PSRAM), our warnings kept
    set_source_files_properties("ft4_deep.c" PROPERTIES COMPILE_OPTIONS "-O2;-include;${CMAKE_CURRENT_SOURCE_DIR}/ft8_psram.h")
endif()

# Bakes spiffs_data/ (the standalone control page's HTML/CSS/JS) into a
# SPIFFS image fitted to the "storage" partition in partitions.csv, flashed
# alongside the app under `idf.py flash`. The files go in gzipped (gzip_pages.cmake:
# NAME.gz, sent with Content-Encoding: gzip). See main/control_page.c.
set(pages_gz "${CMAKE_BINARY_DIR}/spiffs_gz")
add_custom_target(pages_gz
    COMMAND ${CMAKE_COMMAND} -DSRC=${CMAKE_CURRENT_SOURCE_DIR}/../spiffs_data -DDST=${pages_gz}
            -P ${CMAKE_CURRENT_SOURCE_DIR}/gzip_pages.cmake
    COMMENT "Gzipping the control page's files"
    VERBATIM)
spiffs_create_partition_image(storage ${pages_gz} FLASH_IN_PROJECT)
add_dependencies(spiffs_storage_bin pages_gz)
