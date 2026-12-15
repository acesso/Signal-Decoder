// The SPI link to the bridge v3 FPGA (Tang Primer 20K), doc/plans/bridge-v3/DESIGN.md,
// "SPI link". The S3 is the master on SPI3 (the status LCD has SPI2): mode 0, MSB
// first. A transaction starts with an address byte, bit 7 set for a write; data
// bytes follow and the address increments after each. On a read the FPGA sends
// register[addr] during the second byte. It copies every readable register when
// CS goes low, so one transaction always reads a coherent set.
//
// The clock: 4 MHz (FPGA_LINK_SCLK_HZ), 10 MHz with design 0.17 and later
// (FPGA_LINK_SCLK_FAST_HZ). The FPGA samples SCLK with its 108 MHz clock: after
// an address byte its first data byte takes ~5 clocks to load, so a half clock
// must be longer than that: 10 MHz (80/8, 50 ns halves) passes, 11.4 MHz (80/7,
// a 37.5 ns half) fails (POST /fpga-link-test). Before 0.17 a port's next byte
// (flash buffer, ring, monitor, FT8 FIFOs) loaded ~5 clocks after a byte's end
// and came out zero past 4 MHz; the link test reads registers only.
//
//   GET /fpga-status  {"present":bool,"id":"B3","version":"0.2","frames":N,
//                      "bclk":bool,"frames_last_s":bool,"pll_locked":bool,
//                      "frame_rate":N,"last_i":N,"last_q":N,"scratch_ok":bool,
//                      "sclk_hz":N,"reads":N,"read_errors":N}
//     present: the ID bytes read "B3". scratch_ok: a value written to the
//     scratch register read back unchanged (the MOSI path works too).
//
//   POST /fpga-link-test {"hz":10000000,"n":1000}   the link re-clocked for n
//                     rounds (ID, VERSION, FRAMES never going back, SCRATCH written
//                     and read back, 8 bytes through the flash's page buffer read back
//                     in one transaction: a port read), then the link's own clock again
//                     ({"delay_ns":N} tries another MISO delay): {"hz","delay_ns",
//                     "actual_khz","rounds","id_bad","frames_back","scratch_bad","port_bad",
//                     "spi_errors","ms","ok"}
//
//   POST /fpga-ota   the body: a new FPGA image (firmware/fpga-bridge-v3: make
//                     out/bridge.bin, or make ota-bridge), design 0.9 or later running.
//                     Erased, written page by page as it arrives, read back, CRC
//                     compared: {"ok":true,"bytes","crc32","flash_id","pages","blank_pages",
//                     "erase_ms","program_ms","verify_ms","next"} or {"ok":false,"error"}.
//                     The new design starts at the next reconfiguration (the Dock's
//                     reconfigure key, or a power cycle).
//   GET  /fpga-flash?addr=N   one 256-byte page of the configuration flash, hex
//   GET  /fpga-ring   the I/Q ring in the FPGA's DDR3 (design 0.11 and later): the last 60 s
//                     of frames: {"running","head","f0","seconds","capacity_s","lost",
//                     "align_frames","head_utc_ms","frame_rate",...}
//   GET  /fpga-iq-clip?seconds=S&ago=A[&bits=16][&stream=0]   a WAV (2 x int32, or int16 with bits=16, 96 kHz, I and Q) of S seconds (up
//                     to 60) ending A seconds ago, out of the ring; headers X-IQ-First-Frame
//                     and X-IQ-First-UTC-ms (from the last FT8 align pulse)
//
//   The SD recorder (FPGA designs 0.3-0.7; gone from 0.8, its state reads off):
//   raw I/Q sessions on the core board's microSD
//   card (format: firmware/fpga-bridge-v3/rtl/sd_rec.v; read back on a PC with
//   scripts/sd-iq-extract.ts).
//   GET  /fpga-rec   {"state":"off|initializing|ready|recording|stopping|error",
//                     "err":N,"err_text":"...","sectors":N,"dropped":N,"fifo_max":N,
//                     "session":N,"lba":N,"max_sectors":N,"start_pending":bool,
//                     "start_utc_us":N,"started_late_us":N,"next_lba":N, ...}
//   POST /fpga-rec   {"init":true}   bring the card up (once after each FPGA load)
//                    {"seconds":N,"align":S}   record N s from the next UTC
//                        multiple of S s (FT8: 15); sessions follow each other
//                        on the card from LBA 2048, each on a 1 MB boundary
//                    {"stop":true}
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"

#define FPGA_LINK_SCLK_HZ 4000000         // designs before 0.17
#define FPGA_LINK_SCLK_FAST_HZ 10000000   // 0.17 and later (a port's next byte ready at a byte's end)
#define FPGA_LINK_DELAY_NS 60

/** Read n bytes from address addr (n <= 32). */
esp_err_t fpga_link_read(uint8_t addr, uint8_t *buf, size_t n);
/** A long read (n <= 4096) by DMA: buf is internal, DMA-capable, word-aligned, n + 1 bytes;
 *  buf[0] is overwritten (the address byte) and the data lands at buf + 1. */
esp_err_t fpga_link_read_dma(uint8_t addr, uint8_t *buf, size_t n);
/** Write n bytes from address addr (n <= 32). */
esp_err_t fpga_link_write(uint8_t addr, const uint8_t *buf, size_t n);
/** The read port (0x60 and up) serves whichever source PORT_SEL (0x5F) names:
 *  take selects one and keeps it for the caller until give (the FT8 rows, its
 *  samples and the monitor's spectrum share it). */
void fpga_link_port_take(uint8_t sel);
void fpga_link_port_give(void);
/** The TRK window (TRK_ADDR 0x1F, TRK_DATA 0x27): the tracking slots' bytes and, with TRK_ADDR bit 7,
 *  the LDPC engine's (0.24): held from setting TRK_ADDR to the last TRK_DATA byte after it. */
void fpga_link_window_take(void);
void fpga_link_window_give(void);
/** nblocks 8-beat blocks (128 bytes) of a DDR3 ring from block `block` on (wrapping in the ring)
 *  into out, by a stream (design 0.16; region 0 the I/Q ring, 1..4 tracking slot 0..3, 0.18).
 *  Holds the ring's read port meanwhile; underruns are read again (*restarts counts them). */
esp_err_t fpga_link_ring_read(uint8_t region, uint32_t block, uint8_t *out, uint32_t nblocks, uint32_t *restarts);
/** True when the running design reads its rings as streams (0.16 and later). */
bool fpga_link_ring_streams(void);
/** The link's clock for the design found (its version): 10 MHz from 0.17, else 4 MHz.
 *  At start and after each FPGA reload (fpga_ft8's probe). */
void fpga_link_clock_for(uint8_t major, uint8_t minor);
/** True when the last ID read returned "B3". */
bool fpga_link_present(void);

/** The VFO for the receive side (the FT8 channel's tuning, the band map, the
 *  station display): the manual one (POST /fpga-vfo {"manual_hz":N}, saved; 0
 *  clears it) while CAT gives none or still the VFO it had when the manual one
 *  was set (the radio sends its VFO only now and then), else the radio's over
 *  CAT. Never for transmitting or spots: those read the CAT VFO only. 0: none. */
uint32_t fpga_link_vfo_hz(void);
/** True when fpga_link_vfo_hz() is the manual value. */
bool fpga_link_vfo_manual(void);
/** Holds fpga_link_vfo_hz() at hz whatever CAT says (0 releases): the split
 *  transmission's dial hop (ft8_tx.c), which the receive side must not follow. */
void fpga_link_vfo_hold(uint32_t hz);

/** Bus set-up and GET /fpga-status. After ws_server_start(). */
void fpga_link_start(void);
