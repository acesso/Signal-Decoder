# Bridge v3: FPGA design

Part of `PLAN.md`. The FPGA code is `firmware/fpga-bridge-v3/` (its
`README.md` says how to simulate, build and load). Pins and cables:
`hardware/bridge-v3/wiring.md` and `hardware/bridge-v3/layout/wiring.html`.

Status (2026-11-29): the first two designs are written, simulated and built.
The board is here: `pinfinder` ran on it and confirmed every PMOD0/PMOD1
pin. `bridge` has not run on hardware yet. Dock pins are named by the bottom
silkscreen (PMOD0 P9), as in the wiring files.

| Design | What it does | Simulation | Gowin build |
|---|---|---|---|
| `pinfinder` | every PMOD0/PMOD1 signal pin blinks its own count | `tb_pinfinder`: pass | 81 LUT, builds; **confirmed on the board** |
| `bridge` | I/Q pass-through WM8782 → S3 (the S3's only I/Q source), I2S receiver and statistics, SPI register file | `tb_bridge`: pass | 511 LUT (3 %), 476 FF, 108 MHz met (Fmax 131 MHz) |
| `bridge` 0.5 | the above, the SD recorder, the FT8 channel and its sample queue, the station waterfall for the ST7789 | `tb_bridge`, `tb_sdrec`, `tb_chfifo`, `tb_ft8`: pass | 37 % logic, 42 of 46 block RAMs, 19.5 of 24 DSP; two paths in the waterfall and the SD recorder miss 108 MHz by 5 ps |
| `bridge` 0.6 | the above, the station display's text plane and layouts (`tft_view`), the Dock's keys | `tb_bridge` (text port, layout, keys), `tb_sdrec`, `tb_chfifo`: pass; `tb_wf`: the panel's checks pass, its spectral ones fail (as with 0.5's `wf_core`) | 39 % logic, 45 of 46 block RAMs, 19.5 of 24 DSP; 108 MHz met (Fmax 108.04 MHz) |
| `bridge` 0.7 | the above, a landscape layout (the waterfall sweeps across 256 pixels), 128 glyphs the S3 defines, S0 as a fourth key, the waterfall row of all 256 bins | `tb_bridge` (glyph port, landscape bit): pass | 39 % logic, 46 of 46 block RAMs, 19.5 of 24 DSP; 108 MHz met (Fmax 108.06 MHz) |
| `bridge` 0.8 | the above without the SD recorder (`PLAN.md`, decision 19): its registers read 0 | `tb_bridge`, `tb_chfifo`: pass | 32 % logic, 32 of 46 block RAMs, 19.5 of 24 DSP; 108 MHz met (Fmax 108.23 MHz) |
| `bridge` 0.9 | the above and a writer for the core board's configuration flash (`flash_spi`): new designs over the SPI link | `tb_flash` (ID, erase, program, read back against a flash model), `tb_bridge` (the same through the registers): pass | 34 % logic, 33 of 46 block RAMs, 19.5 of 24 DSP; 108 MHz met (Fmax 108.29 MHz) |
| `bridge` 0.10 | the above, the core board's DDR3 (Gowin's controller as Sipeed generated it, 398.25 MHz, 1:4) and a bench the S3 runs (`ddr_bench`) | `tb_bridge` (the bench against a behavioural stand-in): pass; on the board: below, "DDR3" | 49 % logic, 41 of 46 block RAMs (the controller 8), 20 of 24 DSP; 108 MHz and the DDR3's 99.56 MHz met (108.05, 99.62) |
| `bridge` 0.11 | the above, the DDR3 bench out and the I/Q ring in (`iq_ring`): the last 60 s of frames in the DDR3, read by the S3 | `tb_bridge` (frames 1-15 read back in order through the ring): pass | 51 % logic, 41 of 46 block RAMs, 20 of 24 DSP; 108 MHz and the DDR3's 99.56 MHz met (108.15, 105.6) |
| `bridge` 0.12 | the above, two colours of its own per text row (the S3's callsign colours) and the waterfall band cleared at each portrait layout | `tb_bridge` (row colours): pass | 54 % logic, 41 of 46 block RAMs (the row colours in LUT RAM), 20 of 24 DSP; 108 MHz and 99.56 MHz met (108.05, 99.59) |
| `bridge` 0.13 | the above, the full-span monitor (`mon_fft`, `mon_view`) in place of `wf_core` | `tb_mon` (two tones at their bins, the waterfall rows at zoom 0 and 4), `tb_bridge`: pass | 54 % logic, 46 of 46 block RAMs, 19 of 24 DSP; 108 MHz and 99.56 MHz met (111.59, 102.22; the router's timing-driven option) |
| `bridge` 0.14 | the above, the monitor's spectrum readable by the S3 (MON_PTR, port 3) | `tb_mon` (11,829 port reads against the RAM while rows are made), `tb_bridge`: pass | 55 % logic, 46 of 46 block RAMs, 19 of 24 DSP; 108 MHz and 99.56 MHz met (114.30, 99.83) |
| `bridge` 0.15 | the above, I and Q swappable at the input (CONTROL bit 0) for the ring, the monitor and the FT8 channel | `tb_bridge`: pass | 55 % logic, 46 of 46 block RAMs, 19 of 24 DSP; 108 MHz and 99.56 MHz met (111.25, 99.65; `place_option 1`) |
| `bridge` 0.16 | the above, the ring read as a stream (RING_CTRL bit 2: two 128-byte halves filled ahead) | `tb_bridge`: pass; on the board: streamed and block reads of the same frames agree (239,616 frames) | 59 % logic, 46 of 46 block RAMs, 19 of 24 DSP; 108 MHz and 99.56 MHz met (110.31, 101.85) |
| `bridge` 0.17 | the above, a port's next byte ready at a byte's end (the link at 10 MHz); the LCD program word registered (timing) | `tb_bridge` (a 2-byte port read at 10 MHz; it fails on 0.16): pass; `/fpga-link-test` at 10 MHz with port reads: 10,000 rounds clean | 108 MHz and 99.56 MHz met (112.50, 102.81) |
| `bridge` 0.18 | the above, four tracking slots (`trk_chan`: 12, 6 or 3 kHz channels into DDR3 rings), the station display left out (`STATION_LCD` 0, STATUS bit 4) | `tb_trk`, `tb_bridge` (with the display): pass; on the board: slots followed on 15 m, heard on `/band` | 63 % logic, 43 of 46 block RAMs, 21 of 24 DSP; 108 MHz and 99.56 MHz met (111.6, 99.62) |
| `bridge` 0.19 | the above, a gain per slot (CTRL bits 4:3, 12 dB steps) and rounding in `trk_chan` (0.18's floors left -0.625 LSB of DC) | `tb_trk` (36 dB on a CIC null: DC 0.02 LSB before the gain), `tb_bridge`: pass; on the board: the S3 sets 24-36 dB on quiet slots, an empty slot's centre under its median (0.18: ~20 dB over), heard on `/band` | 64 % logic, 43 of 46 block RAMs, 21 of 24 DSP; 108 MHz and 99.56 MHz met (111.30, 100.09) |
| `bridge` 0.20-0.21 | RECONFIG_N (B10) as a GPIO, pulled low from a register (0.20 held low, 0.21 a 1 ms pulse) to reload without the Dock's key | `tb_bridge` (armed, disarmed, fired, let go): pass; on the board: the pulse was given and the chip did not reload, and KEY4 stopped reloading it (a power cycle did) | 65 % logic; met |
| `bridge` 0.22 | 0.19 with RECONFIG_N a configuration pin again; `mon_fft`'s window value and its RAM's word each a register further on (the DDR3's clock missed by 0.17 and 0.09 ns in builds between) | `tb_mon`, `tb_bridge`: pass | 65 % logic, 43 of 46 block RAMs; 108 MHz and 99.56 MHz met (122.13, 104.18) |
| `bridge`, `bandlcd` 0.23 | the designs built from `build/cfg_<design>.v` (kind, station display, tracking slots: `TRACK`), CAPS and KIND; `bandlcd` the station display in place of the slots | `tb_bridge` (CAPS, KIND): pass; on the board: switched band → bandlcd → band through the flash's slots (`/mode`) and KEY4 | band: 65 % logic, 43 of 46 block RAMs (117.6, 102.6 MHz); bandlcd: 63 %, 46 of 46 (117.7, 101.1 MHz) |
| `ft8` 0.24 | the band design with the LDPC (174,91) engine (`ldpc_bp`: the deep decoder's BP, bit for bit its integer model, 6-bit LLRs) in place of the tracking slots, behind TRK_ADDR bit 7 | `tb_ldpc` (510 BP calls from recorded windows against the model: none differ; 65,800 clocks a call, 0.61 ms), `tb_bridge` (a recorded candidate through the window): pass | 64 % logic, 42 of 46 block RAMs; 108 MHz and 99.56 MHz met (115.2, 105.2) |
| `ft8` 0.25 | the FT8 channel with the LDPC and the OSD engine (`osd_eng`: the deep decoder's OSD, bit for bit its integer model; distances from lookup tables, `osd_tab`), no monitor (`MONITOR` 0), no slots; TRK_ADDR 0x84-0x87, CAPS bit 6 | `tb_osd` (40 recorded calls: none differ; ~25,500 clocks), `tb_ldpc`, `tb_bridge`: pass; on air: OSD 0.62 s a window against 2.0 s, the deep pass 8.8 s with none cut | 74 % logic, 44 of 46 block RAMs; 108 MHz and 99.56 MHz met (108.15, 106.75) |
| `bridge` 0.26 | 0.23 with the monitor's common-mode canceller (`mon_cmc`, CONTROL bit 1, CAPS bit 7): per bin pair, the part of X(k) locked to its mirror X(-k) (a line made after the radio's mixer, the same on I and Q) learnt as an angle and a level ratio (medians, 2048 x 18 RAM) and scaled down; a CORDIC and shifts, ~131 clocks a bin; the FT8 engines' timing lines in their own file (`cst/bridge_ldpc.sdc`) | `tb_cmc` (a locked pair 51 dB down to the noise, a one-sided station unchanged, bin 0 exact), `tb_mon`, `tb_bridge`: pass; on air (7069 kHz, the radio's own noise gone that evening): the floor ~1 dB lower, stations kept | 74 % logic (65 % before), 95 % CLS, 45 of 46 block RAMs; 108 MHz and 99.56 MHz met (110.2, 99.88); the first build, with barrel shifts and three magnitude units, reached 78 % and missed both clocks |
| `ft8` 0.28 | the FT8 channels' samples in the DDR3 (`ch_store`, in groups of 8 instants, 2^18 instants a channel) in place of the per-channel rings; `ft8_multi`'s FFT reads its windows back through `ch_win`, the store's client port shared by `ch_arb`; the LDPC engine's edge memories and the OSD engine's tables in block RAM; one SDC per design | `tb_ft8m` (3 channels, 5 hops, bit for bit), `tb_ldpc`, `tb_osd`, `tb_bridge`: pass; on air: 187 rows a window on all three channels, none lost | 63 % logic; 108 MHz met (110) |
| `ft8` 0.29 | the deep decoder's demodulator (`ft8_demod`, `dm_link`, below "The deep decoder's demodulator") on the store's port with `ch_win`; a DDR3 reader for the S3 (TRK_ADDR 0x8B-0x8C); `ch_store`'s reads as commands of 2^k beats inside a DDR3 page (below, "DDR3"); the store's and arbiters' state at TRK_ADDR 0x8E (12 bytes, debugging) | `tb_demod` (6 recorded candidates bit for bit against the model, the DSPs on Gowin's own model of them, the DDR3 model's pages and command rules checked), `tb_bridge`: pass; on air: the window's 2,552 downsampled samples equal the model's from the same DDR3 samples, and the deep decoder's first pass decodes through it (6 messages on a window the PC model also decodes 6 on) | 79 % logic, 93 % CLS, 46 of 46 block RAMs, every DSP; 108 MHz and 99.56 MHz missed by 0.28 and 1.03 ns at worst (105.9, 98.2 MHz), working on the board |
| `ft8` 0.30 | 0.29 with the Dock's LED2-LED5 as a wave (`led_wave`, CONTROL bits 3:2 from the S3: TX, quick decode, deep pass on the FPGA) in place of the I2S blink and the PLL light | `tb_led` (each mode lights every LED, the rates in order, off again), `tb_bridge`: pass | 51 % logic, 75 % CLS, 43 of 46 block RAMs; 108 MHz missed by 0.90 ns at worst, all in `osd_eng` (the LEDs' paths registered in three stages), the DDR3's clock met; built from the 0.27 configuration by mistake (`build/cfg_ft8.v` had `CFG_NO_RING`: no DDR3, so no channel store, demodulator samples or FT4), replaced |
| `ft8` 0.31 | 0.30 with all six LEDs in the wave: LED0/LED1 on DONE/READY as user IO (`use_done_as_gpio`, `use_ready_as_gpio`) | `tb_led` (six LEDs), `tb_bridge`: pass; on the board the wave runs | 52 % logic, 75 % CLS, 43 of 46 block RAMs; every clock met (108 MHz +0.30 ns), but without the DDR3 as 0.30 (the configuration below fixed in 0.32), replaced |
| `ft8` 0.32 | 0.31 on 0.29's configuration (`CFG_CHSTORE`, `CFG_CHQ_AW` 10), which 0.29 was built from outside `build/` | `tb_bridge`: pass; on the board: DDR3 calibrated, the demodulator and FT4 read the channels again, the six-LED wave runs | 79 % logic, 94 % CLS, 46 of 46 block RAMs, every DSP; 108 MHz and 99.56 MHz missed (103.2, 92.6 MHz) |

Status (2026-12-05): `bridge` 0.10 runs on the board, written to its flash
through the S3 (`POST /fpga-ota`, below, "Updates over the link"); its DDR3
is measured (below, "DDR3"). The FT8 channel and the S3's decoder on it work on live
signals (below, "FT8 channel"); the station display shows the waterfall,
the S3's text and its views (below, "Station display").

## Clocks

- **27 MHz** from the core board's oscillator (H11). The pin finder runs on
  it directly.
- **108 MHz system clock** from an rPLL: 27 × 4 = 108 MHz, VCO 864 MHz
  (`rtl/pll108.v`). Everything in `bridge` runs on it.
- **The WM8782's bit clock** (6.144 MHz at 96 kHz) is not used as a clock.
  All three I2S lines are sampled by the system clock (about 17 samples per
  bit), through three-flop synchronizers (`rtl/sync3.v`), so the design has a
  single clock domain. It lands on T7, a global clock pin, if a later design
  wants it as a clock.
- **SPI** from the S3 is sampled the same way. With SCLK at 10 MHz, there are
  about 11 samples per bit. The limit is a half clock against the ~5 clocks the
  first byte after an address takes to load: 10 MHz (80/8, 50 ns halves) passes,
  11.4 MHz (80/7, a 37.5 ns half) fails.

## I/Q pass-through

The WM8782's BCLK, LRCK and DATA are synchronized and registered, then
driven back toward the S3 (`bridge_top.v`). All three take the same path, so
their relative timing is kept to within one system clock (9.3 ns), against
an 81 ns half-period of the bit clock. The S3 sees an ordinary I2S stream,
4 system clocks (37 ns) late.

**This is the S3's only I/Q source** (wiring draft 6: no selector, the
WM8782 wired to the FPGA only). So:

- **Every design keeps the pass-through,** running from the first clocks
  after the PLL locks, whatever else it adds.
- **The FPGA must come up on its own:** at power-up it loads the `bridge`
  design (or its successor) from its flash, in well under a second. A flash
  update that fails must leave a working image: the GW2A's MULTI BOOT, with
  a known-good image kept in the flash (`PLAN.md`, updating without USB).
- **While the FPGA is off or loading,** the S3 sees no bit clock and its
  I/Q stops; its firmware reports that instead of stalling.

Verified in `tb_bridge`: a WM8782 model sends numbered sample pairs, and an
S3-side decoder checks that every pair arrives, in order, unchanged (over
200 pairs).

## SPI link (version 0.18)

Mode 0, MSB first, CS active low, S3 master, 10 MHz from design 0.17 (4 MHz
before: a port's next byte loaded ~5 clocks after a byte ended and came out
zero past 4 MHz; from 0.17 the port moves at bit 4 of each byte, so its next
byte is ready; see `fpga_link.h`). The S3's bus uses DMA: register reads stay
short, port reads go up to 4 KB a transaction.

- **Transaction:** the first byte is the address, bit 7 set for a write.
  Data bytes follow, and the address increments after each one.
- **Reads:** MISO carries `reg[addr]` during the second byte, then
  `reg[addr+1]`, and so on.
- **Coherence:** every readable value is copied when CS goes low, so a
  multi-byte read (a counter, a sample pair) is always consistent.

| Address | Name | Access | Meaning |
|---|---|---|---|
| 0x00–0x01 | ID | R | `0x42 0x33` ("B3"): the S3 checks this before trusting any read |
| 0x02–0x03 | VERSION | R | major, minor (0.18) |
| 0x04–0x07 | FRAMES | R | I2S frames received since reset, 32-bit big-endian (the ring's frame numbers: frame n is the (n+1)th) |
| 0x08 | STATUS | R | bit 0 bit clock present, bit 1 frames in the last second, bit 2 reserved (0), bit 3 PLL locked, bit 4 (0.18) the station display left out of this build (`bridge_top`'s `STATION_LCD` 0: the board build since 0.18, when the chip filled up; the benches keep it) |
| 0x09–0x0B | FRAME_RATE | R | frames counted in the last second (96000 at 96 kHz) |
| 0x0C–0x0E | LAST_LEFT | R | last left (I) sample, 24-bit two's complement |
| 0x0F–0x11 | LAST_RIGHT | R | last right (Q) sample |
| 0x12 | FL_STATE | R | the configuration flash (`flash_spi`, 0.9): bit 0 busy, bit 1 error (a wait passed ~4 s), bit 2 the last command finished |
| 0x13 | FL_SR | R | the flash's status register, last read |
| 0x14–0x16 | FL_ID | R | its JEDEC ID after an ID command (`0B 40 17` on the core board) |
| 0x17–0x18 | RING_LOST | R | frames the ring dropped (its writer was late), 16 bits |
| 0x19–0x1A, 0x1C–0x1E | MON_STAT | R | the monitor (0.13), 33 bits, 0x19 bit 0 the top: spectra made (16 bits, wraps), `mon_fft`'s state (4), waiting for a ring read (1), the block being read (9, 0–256), the ring's arbiter state (3). Copied across clocks without a handshake: a status view, steady when stalled |
| 0x1B | RING_DATA | R | the ring's read buffer: each byte read is the next of its 128 (I, Q as int32 little-endian, frame after frame); the address does not move. A stream (0.16): on through both halves and on, each half refilled with the next 8 beats once read |
| 0x1F | TRK_ADDR | R/W | the tracking slots' window (0.18): bits 5:4 the slot, 3:0 its byte, which TRK_DATA reads or writes. Bit 7 (0.24): the LDPC engine's instead: 0x80 its LLRs (174, one a byte, -31..31, written in order), 0x81 a write starts it (bits 5:0 iterations, bit 6 early stop) and a read is its status (bit 7 busy, 6 a codeword, 5:0 iterations run), 0x82 its 22 bytes of hard decisions (read in order); writing TRK_ADDR starts the order over. The OSD engine (0.25): 0x84-0x87 (`fpga_ldpc.c`). The demodulator (0.29, ft8 design): 0x88 its parameters (14 bytes in order: the mixer's step and its phase at the first sample stage 1 takes, 4 each; ys, the first 200 Hz sample, 2; the window's first instant in the DDR3, 3; then bits 2:0 {obuf, channel}), 0x89 a write starts it and a read is its status (bit 7 busy, 6 the DDR3 reader ran dry, 5 the reader's beat in, 0 present), 0x8A the result (the best start's Costas power and all tones' there, 7 bytes each; bi; bd), 0x8B the DDR3 reader's start (a beat, 3 bytes; then the bytes a beat, 1-16, the beat's low ones: the fourth byte starts it), 0x8C the reader's bytes (the top first, beat after beat), 0x8D the channels' latest instant (18 bits in 3 bytes, at CS fall), 0x8E (debugging) 12 bytes, the top first: `ch_store`'s state (its phase 3 bits, beats left to command 7, the write buffer full, the controller's cmd_ready and wr_data_rdy, a client request and its write bit, 0; then read beats commanded and returned, 16 bits each, wrapping; 16 bits 0) and the two `ch_arb`s' (16 bits each, the outer then `dm_link`'s) |
| 0x20 | SCRATCH | R/W | link test |
| 0x21 | CONTROL | R/W | bit 0 (0.15): I and Q swapped at the input, for the ring, the monitor and the FT8 channel (the radio's tap gives a mirrored spectrum); the levels (0x0C–0x11) stay per ADC channel. Bit 1 (0.26): the monitor's common-mode canceller (`mon_cmc`). Bits 3:2 (0.30): the Dock's LED wave (`led_wave`): 0 off, 1 transmitting, 2 a quick decode, 3 a deep pass on the FPGA's engines. The other bits reserved; 0 at reset |
| 0x22 | FL_CMD | W | pulses: bit 0 ERASE the 64 KB block at FL_ADDR, bit 1 PROGRAM the page buffer's 256 bytes at FL_ADDR, bit 2 READ 256 bytes at FL_ADDR into the buffer, bit 3 ID, bit 4 REWIND the buffer's pointers |
| 0x23 | FL_DATA | R/W | the page buffer: each byte read or written is the next one, and the address does not move (any length; the port selection does not matter) |
| 0x24–0x26 | FL_ADDR | R/W | the flash address of the next ERASE, PROGRAM or READ |
| 0x27 | TRK_DATA | R/W | the slot's byte at TRK_ADDR (0.18), stepping on after each (a port: one transaction reads or writes on; the address does not move): 0 CTRL (bit 0 on, bits 2:1 decimation / 8, 16, 32: 12, 6, 3 kHz; 3 is / 32 too), 1–4 NCO (big-endian, `f / 96 kHz × 2^32`; set at byte 4), 5–8 HEAD (samples made, at CS fall) |
| 0x28 | RING_CTRL | R/W | the I/Q ring (`iq_ring`, 0.11): bit 0 READ (pulse: 8 beats, 16 frames, from RING_RD into the read buffer), bit 1 the ring off, bit 2 (with READ, 0.16) a stream: from RING_RD on, following the ring's wrap; bits 5:3 (with READ, 0.18) the ring it wraps in: 0 the I/Q ring, 1–4 tracking slot 0–3's |
| 0x29 | RING_STATE | R | bit 0 the DDR3 calibrated, bit 1 a read pending (a stream: its first half), bit 2 the DDR3 PLL locked, bit 3 the ring running, bit 4 (0.16) the stream ran dry: the S3 moved into a half not yet refilled (until the next READ) |
| 0x2A | RING_READS | R | reads finished (wraps) |
| 0x2B–0x2D | RING_RD | R/W | the beat the next READ starts at (multiples of 8; frame f is at beat (f − f0) / 2 mod 2,880,000) |
| 0x2E–0x2F | MON_PTR | R/W | the monitor's spectrum (0.14): the bin port 3 reads next (12 bits, set by the second byte); each byte read steps it, wrapping at 4096 |
| 0x30–0x33 | RING_HEAD | R | the next frame number the ring will hold (all before it are in) |
| 0x34–0x37 | RING_F0 | R | the frame number at the ring's beat 0 |
| 0x38–0x3B | ALIGN_FRAMES | R | FRAMES at the last FT8 align pulse (a UTC window start + its align delay) |
| 0x3C | KEYS | R | the Dock's keys held, debounced (8 ms samples, two alike): bit 0 S1, bit 1 S2, bit 2 S3, bit 3 S0 |
| 0x3D | KEY_COUNT | R | presses, 2 bits a key (S1 in bits 1-0), wrapping: the S3 polls it and takes the difference |
| 0x3E–0x3F | TXT_PTR | R/W | the next word a write to 0x60 and up fills (12 bits): a text cell, row × 48 + column (landscape: × 64), 0x800 + 4 × (code − 128) + 0..2 a glyph's words, or 0xA00 + row × 2 + 0/1 a row's own colours (RGB565, for palette codes 14 and 15) |
| 0x40 | WF_CTRL | R/W | the station waterfall (`mon_view`, `tft_view`): bit 0 on, bit 1 flip, bit 2 manual floor, bits 3-5 the panel's SPI clock halved this many times (0: 13.5 MHz, 5: 0.42 MHz; for long wires), bit 6 pin test (each display pin blinks its count: SCL 1, SDA 2, RST 3, DC 4, CS 5, BL 6; the module's BL input moved from wire to wire finds them), bit 7 reinit the panel (pulse) |
| 0x41 | WF_ZOOM | R/W | the span across, 96 kHz / 2^zoom (0–6; 4: 6 kHz) |
| 0x42 | WF_AVG | R/W | monitor spectra averaged a row, 2^avg (46.9 spectra a second) |
| 0x43 | WF_GAIN | R/W | colour gain, 1/16 steps (32: 48 dB across the palette) |
| 0x44–0x45 | WF_FLOOR | R/W | the manual floor |
| 0x46–0x47 | WF_FLOOR_EST | R | the automatic floor |
| 0x48–0x4B | WF_NCO | R/W | the waterfall's centre, `f / 96 kHz × 2^32` |
| 0x4C | WF_ROWS | R | rows made (wraps) |
| 0x4D | TXT_TOP | R/W | text rows above the waterfall (0–40; 0 at reset) |
| 0x4E | TXT_BOT | R/W | bits 5-0 text rows below it, bit 6 text only (no waterfall), bit 7 landscape; 0 at reset: the waterfall alone, upright |
| 0x4F | CAPS | R | (0.23) what the design has: bit 0 the full-span monitor, 1 the tracking slots, 2 the FT8 channel, 3 the station display, 4 the I/Q ring (and the DDR3; 0 in the ft8 design from 0.27), 5 the LDPC engine (0.24), 6 the OSD engine (0.25), 7 the monitor's common-mode canceller (0.26) |
| 0x50 | FT8_CTRL | R/W | bit 0 on; bit 1 ALIGN (hop 0 starts now), bit 2 POP the oldest row, bit 3 REWIND its pointer (pulses). (0.27, `ft8_multi`) written with bit 7 set: picks channel bits 5–4 and sets its on (bit 0); FT8_OFS and FT8_NCO in the same transaction are then that channel's (the pick ends with the transaction). Read: bit 0 channel 0 on, bits 3–1 channels 1–3 on, bits 6–4 the channels less one (0: one channel) |
| 0x51 | FT8_OFS | R/W | the level offset (0.5 dB steps; one for all channels) |
| 0x52–0x55 | FT8_NCO | R/W | the channel's centre, `f / 96 kHz × 2^32` (dial offset + 1600 Hz); channel 0's, or the one picked in the transaction |
| 0x56 | FT8_AVAIL | R | rows waiting (0–4; with more channels, every channel's in the order made: byte 902 of a row is its channel) |
| 0x57 | FT8_LOST | R | rows lost for want of room (wraps) |
| 0x58 | FT8_EPOCH | R | aligns so far (wraps) |
| 0x59 | FT8_ROWS | R | rows made (wraps) |
| 0x5A–0x5B | IQ_LEVEL | R | channel samples waiting (0–2048) |
| 0x5C | IQ_CTRL | R/W | bit 0 queue the channel's samples, bit 1 FLUSH (pulse) |
| 0x5D | IQ_LOST | R | samples dropped for want of room (wraps) |
| 0x5E | KIND | R | (0.23) the design's kind: 1 band, 2 ft8 (`MODE-DESIGNS.md`) |
| 0x5F | PORT_SEL | R/W | what 0x60 and up read: 1 the FT8 rows, 2 the channel's samples, 3 the monitor's latest spectrum (0.14: a level a byte, 0.75 dB units, bin 0 = −48 kHz, at MON_PTR) |
| 0x60– | PORT | R/W | read: each byte is the next byte of the selected buffer, across transactions; a byte counts as read once it has gone out on MISO. Write: the display's text or glyphs, two bytes a word (high first) at TXT_PTR, which moves on; any length |

The SD recorder is out of the design from 0.8 (`PLAN.md`, decision 19); the
module and its bench stay in the repo. As it was in 0.3–0.7:

The SD recorder (`rtl/sd_rec.v`) writes the I/Q to the core board's
microSD card in SPI mode at 10.8 MHz: a session header sector, then sectors
of 82 frames (24-bit I and Q) with the session id and the index of their
first frame; the sector format is in `sd_rec.v`. The S3 starts it on a UTC
boundary (`POST /fpga-rec`, `fpga_link.h`); `scripts/sd-iq-extract.ts`
turns a session back into a WAV on the PC. A FIFO of 8192 frames (85 ms)
in block RAM rides out the card's pauses; frames that find it full are
counted and their gap is kept exactly. Raw sectors, no filesystem yet: the
FatFs layer on the S3 (PLAN.md, "microSD card") comes later.

Verified in `tb_sdrec` against a card model: INIT, a session with a card
stall that drops frames, every frame on the card once and in order, the gap
in its exact place. Verified in `tb_bridge`: ID and version, scratch write and read-back,
status, frame rate (96 per simulated "second" of 1 ms), the last sample pair,
the frame counter, and `CONTROL` read-back. (Version 0.1 had a selector bit
in `CONTROL` and `STATUS`; 0.2 drops it with the selector.)

**Next for the link:** the flash-update commands for `/fpga-ota`. Room to grow, reserved in the wiring (section 4a): dual
SPI reads (MOSI carries data back, through R5), a 20 MHz SCLK, then quad
SPI and a data-ready line once the S3's LCD pins are free.

## FT8 channel

`rtl/ft8_chan.v` computes ft8_lib's FT8 spectrogram of one 3 kHz sub-band,
so the S3 only searches and decodes:

- **Mix and decimate:** the I/Q times `e^(-j phase)` (`FT8_NCO`: audio
  1600 Hz of the FT8 dial to 0 Hz), CIC3 ÷5 to 19.2 kHz, a 288-tap FIR ÷6
  to 3.2 kHz complex (passband ±1450 Hz, 80 dB down from 1750 Hz;
  `tools/gen_ft8_fir.ts`).
- **Spectrogram:** every 256 samples (80 ms), a 1024-point Hann FFT of the
  last 1024 (one radix-2 engine, one multiplier), `10 log10 |X|²` in 0.5 dB
  steps less `FT8_OFS`. A row is 902 bytes: the epoch, the hop (rows since
  the last ALIGN), then audio bins 64–963 (200–3009 Hz, 3.125 Hz): byte
  `2 + 2b + s` is ft8_lib's bin `b`, `freq_sub` `s`. Four rows wait in block
  RAM.
- **Alignment:** the S3 pulses ALIGN on every 15 s UTC boundary plus the
  filter delay (7.5 ms), so hop `h` is the FFT of the 320 ms ending
  `(h + 1) × 80 ms` into the window: ft8_lib's own layout.
- **The channel's samples** (`rtl/ch_fifo.v`): the FIR's output, 18 bits a
  part, queued (2048, 640 ms) for the S3 at 6 bytes a sample (I then Q,
  24-bit little-endian). The S3 keeps 82 s of them in PSRAM and marks
  where each window starts at the ALIGN.

On the S3 (`fpga_ft8.c`): a reader on core 0 polls every 20 ms, drains the
rows into per-window buffers and the samples into their ring. `GET
/fpga-ft8/wf` and `GET /fpga-iq` serve a window of each, for decoding on the
PC (`model/ft8_wfdec.c`; `tools/ft8q_wav.ts` makes 12 kHz audio for WSJT-X's
`jt9`).

The receiver (`ft8_rx.c`, source `fpga`) decodes each window twice:

- **Quick:** ft8_lib's own search and LDPC on the FPGA's spectrogram, about
  a second. Its messages go to the automation (`ft8_auto.c`) at once, so it
  answers in the slot that has just begun.
- **Deep** (`ft8_deep.c`, both cores): each candidate of the same search is
  demodulated from the samples the way WSJT-X does. It is downsampled to
  200 Hz and synced finely in time and frequency on its Costas arrays;
  symbol-exact DFTs feed WSJT-X's four bit metrics (1–3 symbols summed
  coherently). Then belief propagation (with WSJT-X's early stop), an
  a-priori CQ try, and ordered-statistics decoding (order 2, one CRC check)
  on the sums of BP's first iterations, as WSJT-X's `decode174_91`.
- **Expected messages** (WSJT-X's "a7"): the messages of the window 30 s
  before give each station's likely next ones (RRR, RR73, 73, each report,
  the same again, CQ). A failed candidate near such a station takes the one
  its LLRs agree with: a correlation of 0.6 or more, and 0.15 ahead of the
  next message. Stations no candidate decoded are demodulated where they
  were.
- **Subtraction:** decoded signals are taken off the samples, and a second
  pass looks again near them, and elsewhere at weaker candidates (sync
  score 8).

A 10 s budget ends the deep decode about 25 s into the cycle, and
ft8_lib's messages it missed are added. `GET /ft8/decodes` has the counts
by method (`deep`) and the stage timings.

Measured on 63 windows of 40 m in the morning, all decoded from the same
FPGA channel; jt9 decoded 56 of them (`model/ft8_wfdec.c`, the same code
as the S3):

| Decoder (56 windows) | In jt9's list | Not in jt9's list |
|---|---|---|
| ft8_lib on the FPGA's spectrogram (the stock search and LDPC) | 248 | 0 |
| `ft8_deep`, first pass | 447 | 3 |
| `ft8_deep`, with subtraction and a second pass | 474 | 6 |
| `ft8_deep`, with the expected messages | 495 | 43 |
| WSJT-X `jt9 -d 3` on the channel's samples (12 kHz audio) | 544 | — |

On the air, on 22 more windows (the S3's own decodes against jt9 on the
samples it decoded): the S3 156 messages, jt9 158, 139 in both.

The messages jt9 does not have are real: their calls and reports follow
the QSOs of the windows around them, and jt9 decodes each file alone (no
expected messages). With the expected messages moved 61, 137 or 211 Hz
off their stations, none decode. Most of what jt9 decodes and `ft8_deep`
misses is faded (40 m QSB: runs of symbols 10 dB down), not missed by the
candidate search: decoding at jt9's own frequency and time recovers 21 of
83. A model of the FPGA path in
`model/ft8_chan.c` matched the audio path (32 against 31 decodes on a
recording) before the hardware ran.

### The deep decoder's demodulator (0.29)

The deep decoder's first pass on the FPGA (`ft8_demod`, behind `dm_link`):
for a candidate the S3 gives the mixer's step and phase, its first 200 Hz
sample (ys) and the window's first instant in the DDR3, and gets back the
coarse and fine sync's best start and tone step (bi, bd), their Costas
power and all tones' power there, and the 79×8 symbol DFTs, in the DDR3.
It is the model's integer path (`ft8d_ds_mode 3` in `ft8_deep.c`) clock
for clock: A mixes and downsamples the samples in two FIR stages (64 and
65 taps, to 200 Hz, 2,552 samples) into the DDR3, B runs the coarse and
the fine sync over them in runs of 32 samples, C writes the DFTs. About
3 ms a candidate on the chip; the S3's call, with reading the DFTs back
over the link, about 10.4 ms (`fpga_demod.c`, `GET /fpga-demod`: counts,
times, and with `?dbg=1` the last calls; `?beat=` and `?reg=` read the
DDR3 and the window's registers raw). The second pass, on the samples
after subtraction, stays on the S3.

Its sums of products are Gowin DSPs put down by hand (`dm_macc`,
MULTADDALU18X18 in its accumulate mode) or adders in logic, not inferred
DSPs: written as a registered product and a sum fed back, the synthesis
fused them into DSPs that gave 0 (stage A) or each run's last product
alone (B and C) on the chip, while the simulations of the same Verilog
were right. `syn_keep` on the products keeps A's sums in logic; B and C's,
in logic too, filled the chip (93 % CLS) and that build's DDR3 never
calibrated (above, "DDR3"), so they went to `dm_macc`, checked in
`tb_demod` against Gowin's own simulation model of the DSP.

## Updates over the link

From design 0.9 the FPGA writes its own configuration flash (`rtl/flash_spi.v`,
the XT25B32 on the MSPI pins M9, L10, R10, P10, regular IO after configuration:
`use_mspi_as_gpio`). The S3 takes a new image over Wi-Fi (`POST /fpga-ota`;
`make ota-bridge` converts the `.fs` with `tools/fs2bin.ts` and sends it),
erases the 64 KB blocks it needs, programs it page by page as it arrives
through FL_DATA, reads all of it back and compares the CRC. The running design
is untouched; the new one starts at the next reconfiguration: the Dock's
reconfigure key (B10, RECONFIG_N) or a power cycle. The design cannot start
itself: with RECONFIG_N as a GPIO (0.20-0.21) a low pulse from the design did
not reload the chip, and the key stopped working until the pin was a
configuration pin again (0.22). The flash is in 1 MB slots (0.23, the S3's
catalog): slot 0 boots, 1-7 keep designs (`/fpga-ota?slot=n`), and `POST
/fpga-mode` copies one over slot 0 (checked, erased, copied, verified: 14-17
s) for KEY4 to start. 907 KB take about 22 s (erase 1.1 s, program
13 s, read-back 3.7 s), the
FT8 channel running all the while. A design that breaks the link needs one USB
recovery (`make flash-bridge`).

## DDR3

The core board's DDR3 (128 MB, 16-bit) runs through Gowin's DDR3 memory
interface IP as Sipeed generated it for this board (`rtl/ip/`, from
TangPrimer-20K-example/DDR-test, with its pin constraints): its own PLL,
27 MHz × 59 / 4 = 398.25 MHz (DDR3-800), and a user side at a quarter of it,
99.5625 MHz, 128-bit beats (one BL8 burst each). It takes about 1,400 LUT,
1,300 registers and 8 block RAMs. Sipeed's own test (pattern and inverted
pattern over the whole 1 Gbit) passed on this board before integration.

Measured with `ddr_bench` (`POST /fpga-ddr`, 2026-12-05), every read beat
checked against a pattern made from its address:

| | 1 beat | 2 | 4 | 8 | 16 | 32 | 64 beats a command |
|---|---|---|---|---|---|---|---|
| Write, MB/s | 512 | 766 | 1,018 | 1,219 | — | — | — |
| Read, MB/s | 458 | 769 | 1,022 | 1,224 | 1,357 | 1,437 | 1,481 |

- The whole 128 MB written in 110 ms (8-beat commands) and read back in
  90.6 ms (64-beat commands): no error in 8,388,608 beats.
- Latency, a read command to its first beat: 251–452 ns (25–45 user clocks).
- The interface's peak is 16 B × 99.56 MHz = 1,593 MB/s: reads reach 93 %,
  writes 77 %.
- A command and a beat are taken in the clock their ready is high
  (valid/ready); the bench's write pushes a command's beats before the
  command, and above 8 beats that waits forever (the controller's write
  buffer): writes go in commands of up to 8 beats.
- Reads and writes mixed (a ring being written while it is read) are not
  measured yet.

Found on the board with the ft8 design (0.29), none of it in the
controller's documentation:

- The address map: beat b is byte address a = 8b, and the controller
  takes {bank a[12:10], row a[26:13], column a[9:0]}: a page (a row) is
  128 beats. A command's beats stay in its page: past beat 127 the column
  wraps to the page's beat 0, it does not go on to the next. A 64-beat
  read from any beat but a page's first brings back beats of two places
  (`ch_win`'s windows did, from 0.28).
- A command of a length that is not a power of two (1, 2, 4 ... 64 beats)
  brings back no beats, and from then on no read brings any back (the
  store's counters: 53,376 beats asked, none returned).
- So `ch_store` makes a read of commands of 2^k beats inside a page, a
  clock apart (32 beats from a page's beat 100: 16, 8, 4, then the next
  page's 4); `tb_demod`'s DDR3 model wraps at the page and fails a command
  that crosses one, of another length, or on consecutive clocks.
- Calibration can fail for a whole build: one build of 0.29 (the
  demodulator's sums in logic, 93 % CLS) never finished it in three loads
  (`init_calib_complete` low: commands taken, no read data; `/fpga-ring`
  `"calibrated":false`), while builds before and after it, of the same
  design, did. Timing showed nothing (the controller's own
  paths are not in the report). After loading a new build, check
  `"calibrated"` first.

## I/Q ring

From design 0.11 the DDR3 holds the last 60 s of the WM8782's frames
(`rtl/iq_ring.v`): 46 MB of the 128, the rest free. A frame is stored as
two int32 (I and Q, the 24-bit samples shifted up 8 bits); two frames make
a beat, 16 a write (one 8-beat command, every 167 µs). Frames cross from the
system clock with a handshake that carries their number (FRAMES), so the
ring knows f0, its first frame, and head; the S3 reads 16 frames at a time
through RING_DATA. ALIGN_FRAMES ties frame numbers to UTC: the S3 sends the
FT8 align pulse at each 15 s window start plus its align delay, and the
FPGA latches FRAMES there.

### Tracking slots (0.18)

`trk_chan` mixes and decimates four narrow channels of the span, one per
slot, for the S3 to follow a signal each (PLAN.md, "Monitoring and channels
on demand", step 3): I/Q (its top 18 bits) times e^(−j·phase), a 3-stage CIC
/ 8, 16 or 32 (12, 6 or 3 kHz complex; the middle half is clean),
16-bit I and Q at the input's level. One datapath serves the slots in turn
(~25 clocks a slot per frame, I then Q): one complex multiplier (4 DSP), the
sine table in logic (block RAM is all used), the CIC's state per slot and
channel in LUT memory, copied to working registers and back (the chip's
routing ran out with every slot's I and Q state side by side); one beat
register for all slots, acknowledged by `iq_ring`. Four samples make a beat; each beat is a
one-beat write into the slot's ring: 65536 beats (262,144 samples, 21.8 s at
12 kHz) from beat 0x2C0000 + slot × 65536, after the I/Q ring. Sample s of a
slot is in beat base + (s / 4) mod 65536. The S3 reads a slot by a stream
with RING_CTRL bits 5:3 = slot + 1 (`fpga_track.c`).

`GET /fpga-iq-clip?seconds=S&ago=A` on the S3 streams a WAV (2 × int32,
96 kHz) out of it, with the first frame's number and UTC in its headers.
The first frame after a reset can be partial (the receiver starts within a
word).

The DDR3 bench of 0.10 (above) left the build to make room; its numbers stand.

## Full-span monitor

From design 0.13 the station waterfall comes from the full-span monitor
(`rtl/mon_fft.v`, `rtl/mon_view.v`), the cheap first stage of
"monitor the whole span, then give each signal its own channel"
(`PLAN.md`, monitoring and channels on demand):

- **`mon_fft`** (the DDR3's clock) takes the newest whole 4096 frames from
  the I/Q ring every 2048 frames: a 4096-point complex FFT of the whole
  96 kHz, 50 % overlap, 46.9 spectra a second, 23.4 Hz bins. Hann window,
  18-bit radix-2 stages in place (one butterfly every 2 clocks) with block
  floating point, then each bin's level in 0.75 dB units (8 bits), in
  frequency order: bin 0 is −48 kHz, 2048 the dial, 4095 +48 kHz − 23.4 Hz.
  It starts once the ring holds 4096 frames (`iq_ring` sets head with f0
  at its first frame, so head − f0 is never negative).
  Its ring reads (16 frames each) queue behind the writer and the S3's
  reads. One spectrum takes about 0.7 ms of the 21 ms between them
  (computed: 49,152 clocks of butterflies, 256 reads at the DDR3's
  measured latency, 4,096 levels, at 99.56 MHz).
- **`mon_view`** (the system clock) keeps the latest spectrum and makes the
  waterfall rows from it, with `wf_core`'s registers and colours: 256
  pixels around WF_NCO, 96 kHz / 2^WF_ZOOM across (up to 6 kHz a pixel
  takes the strongest of its 16 / 2^zoom bins; at 3 and 1.5 kHz a bin
  spans 2 or 4 pixels), averaged over 2^WF_AVG spectra.

`wf_core` (its own mixer, CIC and 256-point FFT) left the build. From 0.14
the S3 reads the latest spectrum too (MON_PTR, port 3) with no RAM of its own:
`mon_view`'s copy is read in the clocks its row maker leaves free (it waits a
clock at most), the byte ready 3 clocks after the pointer moves. A read of all
4096 bins can straddle two spectra (21.3 ms apart). The S3 maps the span from
it (`fpga_monitor.c`, `GET /fpga-monitor`).

## Station display

Left out of the board build since 0.18 (`bridge_top`'s `STATION_LCD` 0,
STATUS bit 4): the tracking slots filled the chip, and the views live in the
browser. The benches keep it, and setting the parameter to 1 brings it back
when there is room. What it does when built in:

An ST7789 320 × 240 module on the Dock's PMOD3 (`hardware/bridge-v3/wiring.md`,
section 9), upright (240 across, 320 down) or landscape (TXT_BOT bit 7),
driven by `rtl/tft_view.v`:

- **The waterfall** comes from the full-span monitor (`mon_view`, WF_*
  registers; before 0.13 `wf_core`), a row of 256 pixels. Upright, the
  middle 240 bins (8–247) are one line written at the top of the waterfall
  area, and the panel's hardware vertical scroll moves the rest down, so
  there is no frame buffer in the FPGA. In landscape the panel cannot
  scroll that way (only along its 320-line side), so the 256 bins fill
  x 64–319 and the rows sweep down the band: each new row overwrites the
  oldest, with a white line just below it.
- **The text plane** is 40 rows × 40 cells of 6 × 8 px (landscape: 30 rows
  × 53 cells) in one block RAM: the cell at row × 48 + column (landscape:
  row × 64) holds `{fg[3:0], bg[3:0], char}` (ASCII 32–126, a 5 × 7 font
  in `wf_rom.v`, 16 fixed colours), and the row's last word (47, or 63)
  its attributes: bit 0 double size (12 × 16 px, 20 characters), bit 1 its
  lower half (the same text in the next row). Codes 128–255 are glyphs the
  S3 defines (6 × 8 px with no gap: rules, box corners, ruler ticks,
  markers), 3 words each (2 pixel columns a word, the high byte the left
  one, bit 0 the top pixel) in the last free block RAM. From 0.12 each
  text row also has two colours of its own (RGB565, in LUT RAM): palette
  codes 14 and 15 in that row show them. The S3 sets them to the colours
  the web app gives the row's callsigns (`src/lib/ft/callsignColor.ts`,
  ported to C in `fpga_view.c`), and to the fixed sky and purple elsewhere. The S3 writes both
  through the port (TXT_PTR, writes at 0x60 and up). In landscape the text
  rows beside the waterfall cover x 0–63 only.
- **The layout**: TXT_TOP rows of text above the waterfall and TXT_BOT
  below it (the panel's fixed areas), or text only. Between waterfall rows
  the module redraws the text rows that are on screen, one row at a time,
  so a change in the text memory shows within a few frames.
- **The panel's SPI**: 13.5 MHz, CS raised after every byte (≥ 37 ns), and
  drive strength 4 on SCL, SDA and CS. With CS held low through the init,
  one stray clock edge from ringing on the jumper wires shifted every later
  byte and the panel stayed white; slowing the clock alone did not help.
  At 27 MHz the panel stays white too.
- **The Dock's keys** S1–S3 (T3, T2, D7; bank 4, 1.5 V, active low) and
  S0 (T10, bank 3, 3.3 V) are debounced here (KEYS, KEY_COUNT).

On the S3, `fpga_view.c` (`fpga_view.h`) draws five views:

- **main**: the FT8 dial and UTC in double size; the VFO, the decodes, DT
  and the automation; a frequency ruler; the waterfall; the decodes.
- **waterfall**: the same with the waterfall down to the last two rows.
- **decodes**: 36 lines of decodes.
- **status**: the FPGA, the radio, the waterfall and the network in boxes,
  and the keys.
- **band** (landscape): the I/Q's full 96 kHz or a zoom of it, a ruler in
  RF kHz, a side panel (VFO, centre, Hz a pixel, the dB range, the stations
  heard in the last window).

The ruler is three rows of the S3's glyphs, made each frame with pixel
precision: labels; ticks on a base line in three sizes (labelled, half and
minor steps); markers in three sizes and colours (the TX frequency a large
red triangle, the VFO a blue bar, the FT8 dial a sky-blue bar, the last
window's stations small triangles: CQ green, to me red, others grey). The
decodes are grouped by window, the newest on top under a rule with its
time and count; older windows in grey; CQ green, to me white on dark red,
my own transmission black on yellow, other messages with my call orange; a
sky-blue dot marks the deep decoder's finds.

The keys: S1 the next view, held 0.6 s the contrast (presets of the dB
range across the colours and of the black level lifted 3 to 12 dB above
the noise floor the FPGA tracks, for a crowded, noisy band: the S3 sets a
manual floor that follows the FPGA's own estimate); S2 and S3 move the waterfall a quarter of its width down or
up, held its zoom out or in (again every 0.4 s while held); S0 the S3
LCD's next view. Zoom 0 is the whole 96 kHz (375 Hz a pixel), zoom 6
1.5 kHz (5.9 Hz a pixel); the FT8 views go from zoom 2. The waterfall
averages 2^(5 − zoom) FFTs a row, about 12 rows a second at every zoom.
In the band view, moving past the I/Q band's usable ±40 kHz moves the
radio's VFO over CAT (in 100 Hz steps, the new centre where the FT8
sub-band sits), not while transmitting or while the FT8 automation runs;
leaving the view puts the VFO back. The choices are saved. After an FPGA
reload (its layout registers back at 0) the S3 writes everything again.

## LEDs and the Dock's own pins

- LED0-LED5 (C13, A13, N16, N14, L14, L16, in a row) are a wave (`led_wave`;
  0.30 LED2-LED5, 0.31 all six),
  its mode from the S3 in CONTROL bits 3:2: off when idle; while the radio
  is keyed, a bright wave rolls along the row twice a second; during a quick
  decode (FT8 or FT4) a dot sweeps to and fro five times a second; during a
  deep pass on the FPGA's demodulator or LDPC/OSD engines, the same dot at
  0.8 a second. Brightness is a PWM at 422 kHz. The S3 picks the mode
  (TX, then quick, then deep) on its status LED's 50 ms tick and writes
  CONTROL only when it changes. Before 0.30 LED2 blinked with the I2S
  frames and LED3 showed the PLL lock. The Dock's LEDs are active low.
- LED0/LED1 (C13/A13) sit on the DONE and READY pins: they show the
  configuration until the design runs, then the builds make them user IO
  (`use_done_as_gpio`, `use_ready_as_gpio`, 0.31).
- PMOD0 T9 drives the Dock's WS2812 RGB LED and is held low.
- T9 and P9 are also the FPGA's slave-SPI configuration pins (DIN, DOUT).
  The board boots from its own flash, so the builds free them as GPIO
  (`use_sspi_as_gpio`).

## Resource budget for the rest (estimates, to firm up per phase)

| Block | LUT4 | Block RAM (18 Kbit) | Multipliers | DDR3 | Notes |
|---|---|---|---|---|---|
| The first bitstream (pass-through, receiver, SPI) | ~510 | 0 | 0 | — | measured |
| `bridge` 0.5 (adds SD recorder, FT8 channel, sample queue, station waterfall) | 7,626 | 42 | 19.5 DSP | — | measured: 37 % of the logic |
| DC removal, I/Q correction | ~400 | 0 | 4 | — | per-sample, trivial at 96 kHz |
| Channelizer: 30 channels of 3.2 kHz, 6.4 kHz complex each (2× oversampled polyphase bank) | ~2,000 | 4 | 4–8 | — | shared multipliers: ~1,100 clocks per input sample at 108 MHz |
| Waterfall FFT, 4096 points, complex | ~3,000 | 8 | 8 | — | Gowin FFT IP or our own radix-2 |
| FT8/FT4 spectrograms (1,024-point FFTs per channel, 6.25 Hz bins) | ~2,500 | 6 | 6 | ~0.4 MB a channel per 15 s (a few channels) | the FFT engine time-shared over the channels |
| Sync search (Costas correlators) | ~2,000 | 6 | 0 | reads | additions only |
| LDPC (174,91) decoder | ~4,000 | 8 | 0 | — | layered min-sum, one engine |
| DDR3 controller (Gowin IP) | ~2,500 | 4 | 0 | — | 16-bit, 128 MB |
| SPI bulk FIFO, flash writer | ~800 | 2 | 0 | — | |
| Station display: ST7789 320 × 240 over SPI (PMOD3) | ~600 | 1 (font) | 0 | — | the panel keeps its own frame memory; new waterfall rows use its hardware vertical scroll |
| **Total** | **~19,500 of 20,736** | **~41 of 46** | **~26 of 48** | | tight in LUTs: the free-running modes' engines will need the time-sharing in `MODES.md`; replay and test tools can move to a bench image |

DDR3 map (planned): I/Q history ring (15 s × 96 kHz × 2 × 3 bytes ≈ 8.6 MB),
two spectrogram buffers (one being written, one being searched), decode
queue, then free space.

## Testing method

- Every block has a testbench in `sim/` that drives it with a model of its
  neighbour (the WM8782, the S3) and checks the result exactly.
- Signal-processing blocks will be checked against a C model on recorded I/Q
  (phase A), sample for sample where the arithmetic allows.
- `make lint` (Verilator `-Wall`) stays clean.
- `make build` must meet timing at 108 MHz.
