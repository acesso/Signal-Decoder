// The FPGA's demodulator (bridge v3, the ft8 design 0.29; fpga-bridge-v3 ft8_demod + dm_link): the
// deep FT8 decoder's first pass, each candidate's downsampling to 200 Hz, fine sync and 79 x 8 symbol
// DFTs, from the window's samples in the FPGA's DDR3 (ch_store keeps the channels' last 81.9 s),
// bit for bit ft8_deep.c's mode 3. The S3 then reads 632 DFTs (6 bytes each) and makes its bit
// metrics from them; its own spectrum and downsampling stay for the second pass (the samples after
// subtraction exist only here).
//
// Behind the TRK window (TRK_ADDR 0x1F, TRK_DATA 0x27): 0x88 the parameters (14 bytes), 0x89 a write
// starts it and a read is the status (bit 7 busy, 6 the reader ran dry, 5 the reader's beat in, 0
// present), 0x8A the result (best, tot 7 bytes each, bi, bd), 0x8B the DDR3 reader's start (a beat in
// 3 bytes, then bytes a beat), 0x8C the reader's bytes, 0x8D the channels' latest instant (3 bytes).
//
// The window's place in the DDR3: the S3 numbers the channel's samples as they come (fpga_ft8.c),
// the FPGA its instants (mod 2^18); the two differ by a constant, found by matching a run of the
// FPGA's samples against the S3's and checked at each window's start.
//   GET  /fpga-demod   {"present","use","aligned","calls","errors","underruns","avg_us","max_us",
//                       "windows","windows_failed","aligns"}
//   POST /fpga-demod   {"use":false} the S3's own first pass (comparisons); saved
#pragma once

#include <stdbool.h>
#include <stdint.h>

void fpga_demod_start(void);
/** Is the demodulator in the FPGA design? Every 5 s, from fpga_monitor.c's task. */
void fpga_demod_probe(void);
/** The running design has the demodulator. */
bool fpga_demod_present(void);
/** Get the window starting at win_ms ready on the FPGA (its samples found in the DDR3): true when the
 *  deep decoder's first pass may go there (cfg.dm_hw). */
bool fpga_demod_window(int64_t win_ms);
/** Channel ch's (0..2) samples from the S3's sample number k0 (fpga_ft8_iq_first's count) on, n of
 *  them, as floats (the DDR3's 18-bit scale), waiting up to timeout_ms for the last to be stored.
 *  Read from the DDR3 through the TRK window (ch_store keeps all three channels' last 81.9 s): the
 *  FT4 receiver's (ft4_rx.c) source. Returns n, or 0 (no design with it, not found, too slow). */
int fpga_demod_read_ch(int ch, int64_t k0, int n, float *re, float *im, int timeout_ms);
