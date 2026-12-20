// The tracking slots (FPGA design 0.18 and later; doc/plans/bridge-v3/PLAN.md,
// "Monitoring and channels on demand", step 3): four narrow channels the FPGA
// mixes and decimates (trk_chan) into their own DDR3 rings, which the S3 reads
// to follow one signal each: its exact frequency, level, width and drift.
//
// A slot: an offset from the VFO (its centre) and a rate, 12000, 6000 or
// 3000 Hz (complex; the middle half is clean). Once a second the last 2048
// samples go through an FFT (Hann): the peak in the middle half (interpolated),
// its SNR over the median, the occupied width (from the peak, on the power
// averaged over ~4 s: bins 6 dB over its median, gaps up to 50 Hz), the level,
// and the drift of the peak's RF frequency over the last ~16 s (once there are
// 10 s of a clear peak; absent before). "follow" keeps
// to the signal it started on (the peak within 30 Hz of the last one, not the
// strongest) and re-centres the slot when it leaves the middle quarter. "auto"
// points the slots at the band map's strongest SSB, CW and data signals that
// are not images, every 15 s, at a rate for their width, outside the user's
// tracks (tracks.h).
//
// Who gets a slot, checked every second: first the tracks that want one (held,
// recording, or decoding in a browser), in their order: a track keeps its slot,
// else takes a free one, an auto one, then the zoom's; then the zoom (a free
// slot, else an auto one); then auto tracking. A track's slot is centred on
// its range (FT8/FT4 at 12 kHz, the others by width: up to 1.2 kHz at 3 kHz,
// 2.8 kHz at 6 kHz, else 12 kHz) and set again when the track changes. The
// first FT8 track decoding on the S3 or the FPGA holds the FT8 channel's dial
// (its range's low edge) and turns the S3's receiver on, on the FPGA's samples.
//
//   GET  /fpga-track    {"active","auto","vfo_hz","slots":[{"slot","on","auto",
//                         "follow","hz","rate","head","samples","peak_hz",
//                         "peak_rf_hz","snr_db","bw_hz","level_dbfs",
//                         "drift_hz_min","gain_db","kind","zoom","track"}]}
//                         (track: the id of the track it serves)
//   POST /fpga-track    {"slot":k,"hz":N,"rate":R,"on":bool,"follow":bool} or
//                       {"auto":bool}; hz: the centre's offset from the VFO
//   GET  /fpga-track/spectrum?slot=k   2048 bytes: the slot's last spectrum,
//                       0.5 dB steps from its lowest bin (-rate/2) up
//   GET  /fpga-track/iq?slot=k&from=N[&v=2]   the slot's samples from N (the
//                       FPGA's count) on, for listening: a 20-byte header (LE u32
//                       start, u32 count, u32 rate, i32 hz: the slot's centre,
//                       i16 the DC to add in 1/256 LSB: 0.18's -0.625 LSB, u8
//                       the gain in 12 dB steps, u8 0) and count int16 I/Q
//                       pairs, at most 2 s; the last 0.5 s when N is missing or
//                       no longer kept (32768 samples: 2.7 s at 12 kHz). v=2
//                       adds an i64 to the header (28 bytes): the first
//                       sample's UTC in ms (0 before NTP), for decoders that
//                       keep the FT8 windows.
//   POST /fpga-track/zoom {"hz":N,"rate":R}   one slot as a fine waterfall for the
//                       page: at N from the VFO, R 3000, 6000 or 12000 (a free
//                       slot, the last first, else an auto one; the same slot
//                       moves on a new call; a track may take it back);
//                       {"on":false} lets it go, as does 10 s without a GET.
//   GET  /fpga-track/zoom?after=S   its rows after row S (none: the last 64): a
//                       32-byte header (LE u32: the last row's number, rows |
//                       bins << 16, the centre (Hz from the VFO, signed), the rate,
//                       the VFO, the last row's UTC s and ms, the slot or 0xFF),
//                       then rows of 1024 bins (the slot's clean middle half,
//                       rate / 2048 Hz each, low to high) in the monitor rows' flat
//                       units (0.75 dB, the floor at 32); a row every 512 samples
//                       (2048-point FFTs, 75 % overlapped): 23 a second at 12 kHz.
//
// The gain (0.19): each slot's output is the input's level times 0, 12, 24 or
// 36 dB (a quiet band's noise is under 1 LSB at 3 kHz without it). A new slot
// starts at 24 dB; once a second a step down when the second's peak passed
// 20000, up after 3 s under 3000. "gain_db" in the slot's JSON; the levels and
// spectra are at the input's scale.
#pragma once

#include <stdint.h>

void fpga_track_start(void);
/** What the decoders can have (the page's "free" figures): slots in use of NSLOT, the FT8 channel's track (0 none). */
void fpga_track_capacity(int *slots_used, int *slots_max, uint16_t *ft8_track);
/** The FT8 channels' tracks (0: none), channel 0 first; returns the channels there are. */
int fpga_track_ft8_channels(uint16_t *tracks, int max);
/** The FT8 channel (0-based) a track is on, -1 none. */
int fpga_track_channel_of(uint16_t id);
/** FT8 channel ch's track when it is an FT4 track decoding on the S3 (ft4_rx.c), else 0. */
uint16_t fpga_track_ft4_track(int ch);
