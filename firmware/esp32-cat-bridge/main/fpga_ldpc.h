// The FPGA's LDPC (174,91) engine (design 0.24's ft8 design, CAPS bit 5; fpga-bridge-v3 ldpc_bp):
// belief propagation for the deep FT8 decoder (ft8_deep.c), bit for bit its integer model there
// (bp_fixed: 6-bit LLRs at 3 steps a unit), in ~0.6 ms a call (25 iterations; the S3's floats, by the
// deep pass's profile, take ~10 ms).
//
// Behind the TRK window (TRK_ADDR 0x1F with bit 7, TRK_DATA 0x27): 0x80 the 174 LLRs, 0x81 a write
// starts it (bits 5:0 iterations, bit 6 early stop) and a read is its status (bit 7 busy, 6 a
// codeword, 5:0 iterations run), 0x82 the 22 bytes of hard decisions.
//
// While a design has the engine, ft8_deep's BP calls (try_bp) go to it; a link error falls back to
// the S3's own BP for that call.
// The OSD engine (0.25, CAPS bit 6; osd_eng) the same way for the deep decoder's OSD (osd_decode),
// bit for bit its model there (osd_decode_q: 6-bit reliabilities at 3 steps a unit), ~0.6 ms a call
// with the link (the S3's floats: ~2 ms a run on the PC, many times that here).
//   GET  /fpga-ldpc    {"present","use","calls","codewords","errors","avg_us","max_us",
//                       "osd":{"present","calls","full","errors","avg_us"}}
//   POST /fpga-ldpc    {"use":false} the S3's own BP even with the engine there (comparisons); saved
#pragma once

#include <stdbool.h>
#include <stdint.h>

void fpga_ldpc_start(void);
/** Is the engine in the FPGA design (and so the deep decoder's)? Every 5 s, from fpga_monitor.c's task. */
void fpga_ldpc_probe(void);
/** The running design has the LDPC engine (CAPS bit 5). */
bool fpga_ldpc_present(void);
/** ft8_deep's BP on the engine (true) or on the S3 (false); saved, as POST /fpga-ldpc {"use"}. */
void fpga_ldpc_set_use(bool on);
bool fpga_ldpc_use(void);
/** One decode: lq the 174 LLRs (-31..31), at most max_iters iterations. 0 a codeword (plain: its
 *  174 bits), 1 none, -1 the engine did not answer. */
int fpga_ldpc_bp(const int8_t *lq, int max_iters, bool early, uint8_t *plain);
/** One OSD (see ft8_deep.h's ft8d_osd_hw): 1 the winner in cw and best, 0 no full basis, -1 not done. */
int fpga_osd_run(const uint8_t *v, const uint8_t *ref, int depth, int pairs, int *best, uint8_t *cw);
