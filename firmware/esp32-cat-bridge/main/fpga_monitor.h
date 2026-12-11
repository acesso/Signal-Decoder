// The band map from the FPGA's full-span monitor (design 0.14 and later;
// doc/plans/bridge-v3/PLAN.md, "Monitoring and channels on demand", step 2).
//
// The FPGA makes a 4096-point spectrum of the whole 96 kHz 46.9 times a
// second (23.4 Hz bins, mon_fft); the S3 reads the latest one ten times a
// second through port 3 (MON_PTR) and keeps, per bin, a short average
// (about 0.4 s) and when in the 15 s UTC window the bin is busy (6.75 dB over
// the floor, averaged over the last few windows). The floor is the 20th
// percentile of the short averages in each 1.5 kHz block (held within
// 2.25 dB of its neighbours' mean, so a crowded band cannot lift it),
// interpolated: the radio's audio filter makes it fall ~40 dB from the centre
// to the edges.
//
// From that it maps the span: runs of busy bins are signals, named by their
// timing and width where it fits (FT8: on 0.5-13 s of each window; FT4: on
// 0.5-5 and 8-12.5 s; a carrier: narrow and always on), and neighbouring FT8
// or FT4 signals make a sub-band. Offsets are from the I/Q centre (the
// radio's dial): RF = VFO + offset.
//
//   GET /fpga-monitor           {"active","spectra","torn","read_errors","windows","maps","utc",
//                                "bin_hz","vfo_hz","floor_db":[64 blocks],
//                                "signals":[{"lo_hz","hi_hz","snr_db","busy","kind","sideband",
//                                            "count","band","use","window","image","seen","by_second"}]}
//     The map is built once a window (at its end, every 15 s) from the long
//     views: each bin's busy share over the last ~4 windows and its ~6 s
//     average. Few, coarse kinds, each with its mode's fixed width:
//       ft8, ft4, js8, wspr: a sub-band, one entry for a known window (3 kHz
//         above its dial, WSPR 200 Hz) or for 2+ signals within 3 kHz
//         elsewhere; "count" its signals. A signal is digital by its timing
//         in the 15 s window (FT8 on 0.5-13 s, FT4 in two bursts) or by the
//         window it sits in, no wider than its mode (FT8/JS8 4 bins, FT4 6,
//         WSPR 2)
//       ssb: a voice's pieces merged across 300 Hz gaps, 1.5-3.6 kHz in all,
//         where the band plan allows phone (band_plan.h); "sideband" usb or
//         lsb from where the energy bunches (near the suppressed carrier)
//       cw: keyed, 187 Hz or less, in CW, all-mode and beacon segments;
//         data: the same in data segments
//       carrier: narrow and always on
//     CW, data, carriers and SSB need a peak 8 dB or more over the floor.
//     Anything else is left out (no AM or FM for now). An entry is listed once
//     found in three windows running, ~45 s ("seen": windows so far), and
//     kept through one window it is missing from. Offsets are from the VFO now (an entry
//     keeps its RF until the next map; a retune starts the map over).
//     busy: the share of the window it is on (0..1), by_second the same per
//     second (percent); snr_db: its peak over the floor on the ~6 s average.
//     "band", "use" (CW, data, beacons, all modes, broadcast), "window":
//     the band plan at its centre. "image": its mirrored offsets hold a
//     signal 15 dB or more stronger (the I/Q image, ~30 dB down). The DC bins
//     (0 Hz +-47 Hz) are skipped.
//   GET /fpga-monitor/spectrum  8192 bytes: the short average of each bin, then
//                                the floor there, 0.75 dB units, bin 0 = -48 kHz,
//                                2048 the centre.
//   GET /fpga-monitor/rows?after=S&lo=B&n=N&step=K&flat=F&every=E
//                                the waterfall: every spectrum the FPGA makes (46.9 a
//                                second, 21 ms apart; the last 32 are kept, the map takes
//                                one in ~5) after row number S (none: the last 32), each
//                                N values: value i the highest of bins
//                                lo + i * K .. + K - 1 (defaults lo 0, n 4096, step 1);
//                                flat (default 1): over the floor there, + 32 (the floor
//                                at 32), else the raw level; 0.75 dB units, 0..255. A
//                                24-byte header, little-endian u32s: the last row's number,
//                                rows | n << 16, the VFO (Hz), lo | step << 16, the last
//                                row's UTC (s), its ms | the row period (ms) << 16; then
//                                the rows, oldest first. At most 65536 bytes of rows.
//                                every (1-8, default 1): each row the highest of E spectra
//                                in a row (whole groups only; the last row's number is
//                                the group's last), for a slower waterfall.
#pragma once

#include <stdbool.h>

// one signal of the map, for the S3's own use (fpga_track's auto mode)
typedef struct { int lo_hz, hi_hz; float snr_db, busy; const char *kind; bool image; } fpga_mon_signal_t;
/** The map as GET /fpga-monitor gives it: up to max signals, low to high; 0 while inactive. */
int fpga_monitor_map(fpga_mon_signal_t *out, int max);

void fpga_monitor_start(void);
