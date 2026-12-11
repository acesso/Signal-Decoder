// What the band plan expects at a frequency (IARU Region 2 HF, simplified, plus
// the international broadcast bands heard on HF): the band map
// (fpga_monitor.c) checks the kind it measured against it, with each mode's
// fixed bandwidth:
//   CW and the narrow digital modes: under ~200 Hz (one FT8/FT4 signal 50/83 Hz,
//     inside a 3 kHz window above a fixed dial frequency)
//   SSB: ~2.4-3 kHz, only where phone is allowed
//   AM: ~6-10 kHz around a carrier, where phone is allowed and in broadcast bands
//   FM: ~10-16 kHz, on HF only at the top of 10 m (29.51-29.70 MHz)
#pragma once

#include <stdbool.h>
#include <stdint.h>

typedef enum {
    BP_NONE = 0,     // outside the amateur and broadcast bands in the table
    BP_CW,           // CW only (and narrow modes)
    BP_DATA,         // narrow digital modes and CW
    BP_BEACON,       // beacons: keep clear
    BP_ALL,          // all modes, phone included
    BP_BCAST,        // a broadcast band: AM stations
} bp_use_t;

typedef struct {
    const char *band;     // "40 m", "41 m (broadcast)"
    bp_use_t use;
    const char *window;   // a digital mode's window here ("FT8", "FT4", "WSPR", "JS8"), else NULL
    uint32_t win_dial;    // that window's dial frequency (Hz): the window is dial + 0..3000 (WSPR 1400..1600)
} bp_info_t;

/** The band plan at rf_hz. */
bp_info_t band_plan_at(uint32_t rf_hz);
/** "CW", "data", "beacons", "all modes", "broadcast" or "" (BP_NONE). */
const char *band_plan_use_name(bp_use_t u);
/** Phone (SSB, AM) is expected at rf_hz: all-mode segments and broadcast bands. */
bool band_plan_phone(uint32_t rf_hz);
