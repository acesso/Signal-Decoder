// The FPGA's FT8 channel (bridge v3, firmware/fpga-bridge-v3/rtl/ft8_chan.v):
// the FPGA computes ft8_lib's spectrogram of the FT8 sub-band, 12.5 rows a
// second, and this side reads the rows over SPI into per-window buffers for
// the FT8 receiver (ft8_rx.c), which then only runs the candidate search,
// LDPC and unpacking.
//
// The FPGA's rows count hops from an align pulse, sent here on every 15 s
// UTC boundary (plus the channel's filter delay): row h of a window is the
// FFT of the 0.32 s ending (h + 1) * 80 ms into it, ft8_lib's own layout
// (time_osr 2, freq_osr 2, 200..3009 Hz).
//
//   GET  /fpga-ft8   the reader: rows read, lost, the level offset, the dial; "channels" (design
//                    0.27: 3) and "more", the channels past the first (a track's dial each)
//   POST /fpga-ft8   {"dial_offset_hz":5000} the FT8 dial against the VFO,
//                    {"lock":true} hold the FT8 dial at its RF frequency while the VFO is
//                    turned (the channel follows the VFO within +-40 kHz), {"lock_hz":N}, {"lock":false}
//                    {"align_ms":7.5} {"target":60} (the noise level the
//                    offset is trimmed to, 0.5 dB steps)
#pragma once
#include <stdbool.h>
#include <stdint.h>

#include <ft8/decode.h>

void fpga_ft8_start(void);
// the full-span monitor's common-mode canceller (CONTROL bit 1, design 0.26): on/off, saved
void fpga_ft8_set_cmc(bool on);
bool fpga_ft8_cmc(void);
/** The Dock LED wave (design 0.30, CONTROL bits 3:2): a decode starts (delta +1) or ends (-1);
 *  what 0 is a quick decode, 1 a deep pass that runs on the FPGA. */
void fpga_ft8_leds_busy(int what, int delta);
/** Picks the wave (TX first, then quick, then deep) and writes it when it changes; led_status's tick. */
void fpga_ft8_leds_update(bool keyed);
/** The FPGA answers and has the FT8 channel (design version 0.4 or later). */
bool fpga_ft8_active(void);
/** The FT8 dial above the VFO now, Hz: dial_offset_hz, or with the lock on, whatever keeps
 *  the dial at the locked frequency while the VFO moves. */
int fpga_ft8_dial_offset_hz(void);
/** The FT8 dial's RF frequency (audio 0 Hz of the decodes), Hz; 0 with no VFO known. */
uint32_t fpga_ft8_dial_rf_hz(void);
/** Locked, but the locked dial is out of the I/Q's reach (+-40 kHz of the VFO): no decoding. */
bool fpga_ft8_lock_out(void);
/** The FT8 dial is locked to an RF frequency (POST /fpga-ft8 {"lock":true}). */
bool fpga_ft8_locked(void);
/** A track's FT8 dial (RF Hz) the channel holds in place of the lock; 0 gives the channel back to
 *  the lock or the dial offset (tracks.h: one FT8 track decodes on the S3 or the FPGA at a time). */
void fpga_ft8_set_track_dial(uint32_t rf);
uint32_t fpga_ft8_track_dial(void);
/** The UTC window start (ms) the last align pulse marked, and the delay it was
 *  sent after it (align_ms): the FPGA latches FRAMES at the pulse (ALIGN_FRAMES). */
bool fpga_ft8_last_align(int64_t *win_ms, float *align_ms);
/** Fills wf (ft8_lib's FT8 waterfall, min_bin as the monitor's) with the
 *  rows of the window starting at win_ms (UTC), the first rows_wanted of
 *  them, waiting up to timeout_ms for them to arrive. A missing row is a
 *  copy of its neighbour. Returns the rows really received (0: none). */
int fpga_ft8_fill(int64_t win_ms, ftx_waterfall_t *wf, int min_bin, int rows_wanted, int timeout_ms);
/** The design's FT8 channels (0 without the FPGA's channel; 3 in the ft8 design from 0.27). Channel 0
 *  is the one above (the dial offset, the lock or the first FT8 track; its samples feed the deep pass);
 *  the others each follow a track's dial, set here (RF Hz, 0 off), and are decoded by ft8_rx's quick pass. */
int fpga_ft8_channels(void);
void fpga_ft8_set_channel_dial(int ch, uint32_t rf);
/** Channel ch's dial (RF Hz) while it runs; 0 when off or out of reach. */
uint32_t fpga_ft8_channel_dial(int ch);
/** Its dial is out of the I/Q's reach (+-40 kHz of the VFO). */
bool fpga_ft8_channel_out(int ch);
/** Whether an FT8 channel can sit on this dial: within +-36.8 kHz of the VFO (CAT's or the manual one);
 *  true while no VFO is known. */
bool fpga_ft8_in_reach(uint32_t dial);
/** fpga_ft8_fill for channel ch. */
int fpga_ft8_fill_ch(int ch, int64_t win_ms, ftx_waterfall_t *wf, int min_bin, int rows_wanted, int timeout_ms);
/** Copies the window's channel samples (3.2 kHz complex, sample 0 at the
 *  window start; design 0.5 and later) as floats, waiting up to timeout_ms
 *  for the last of them. Returns the samples copied (0: none). */
int fpga_ft8_iq(int64_t win_ms, float *re, float *im, int n, int timeout_ms);
// The first sample of the window starting at win_ms (-1: not marked), the count of samples read so
// far (gaps included: a sample keeps its number), and sample k (false: not held)
int64_t fpga_ft8_iq_first(int64_t win_ms);
int64_t fpga_ft8_iq_count(void);
bool fpga_ft8_iq_at(int64_t k, int32_t *i, int32_t *q);
