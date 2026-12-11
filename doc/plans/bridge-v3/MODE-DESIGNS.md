# Bridge v3: one FPGA design per operating mode (plan, to settle)

Part of `PLAN.md`. The operator's direction (2026-12-07): rather than one
design that does a little of everything, a few designs, each focused on one
way of operating, built ahead of time and switched from the browser in under
a minute. The full-band monitoring design of today is one of them; it stays
as it is until the switching works.

## Why

The band design (0.19) fills the chip: 64 % of the logic, 43 of 46 block
RAMs, 21 of 24 DSP. At 0.18 the router ran out and the station display had
to leave the build. The heavy parts the other modes need cannot join it:

- **FT8/FT4 under 5 s after the window:** the S3's deep pass runs to its
  10 s budget on a busy band. Profiled on the PC (`model/ft8_wfdec --iq
  --times`, 22 recorded 40 m windows, 155 decodes against jt9's 158): BP
  23 %, OSD 21 % (~140 runs a window), fine sync 18 %, subtraction 11 %, the
  candidate search 10 %, downsampling 8 %, the waterfall's rebuild 7 %, FFTs
  3 %. LDPC alone in the FPGA takes a quarter off; under 5 s needs BP, OSD and
  the fine sync there (~60 %). No room beside the monitor and the slots.
- **SSTV over the whole span:** an FM discriminator, sync and line timing
  per channel. One channel is light (the web app does it from audio); the
  FPGA's worth is several at once, wherever they are.
- **Free-running modes decoded, not only listened to:** CW, RTTY, MFSK need
  per-signal engines (`MODES.md`: envelope, FSK tone energies) on more slots
  than the four of today.

`MODES.md` assumed every mode in one design through time-shared engines. Its
engines and mode catalogue still hold; this plan groups them into designs
instead of fitting them all at once.

## The designs

| Design | For | In the FPGA, beyond the base | On the S3 | Page |
|---|---|---|---|---|
| **band** (today) | finding and following what is on the span; listening | full-span monitor (4096-point FFT, the map's source), 4 tracking slots, one FT8 channel | the map, slot analysis, FT8 quick + deep decode | `/band`, `/ft8` |
| **ft8** | FT8 and the modes like it (FT4, JS8, WSPR, FST4, Q65: Costas or sync-tone FSK on fixed slots) on several sub-bands, every decode within 5 s | 2–4 channels at 12 kHz, their spectrograms, Costas sync search, LDPC (174,91); a light waterfall from the channels; the station display back if there is room | candidates in, unpacking, CRC, subtraction (later the FPGA), the automation | `/ft8` with sub-bands |
| **multdec** (multi-decoder) | voice, CW, RTTY, PSK, MFSK in one design, many signals at once | the monitor (detection drives the free-running modes), 8–16 slots (trk_chan scaled), an envelope engine (CW) and an FSK tone-energy engine (RTTY, MFSK, Olivia) | Morse timing, Baudot, Varicode, Viterbi, the slots' audio to the browser | `/band`, text per signal |
| **sstv** | SSTV (and weather fax: the same FM engine) on several channels | 4–8 channels of 3 kHz, an FM discriminator (CORDIC), VIS and 1200 Hz sync, line timing (slant), pixels into a picture buffer in the DDR3 | pictures out of the DDR3, kept and listed | `/sstv`: live lines, the gallery |

**band** and **multdec** overlap (monitor and slots): the operator's rule
(2026-12-07) is to merge them if they fit, decided by multdec's numbers when
it is built. The same for the ft8 design: the modes like FT8 go into it as
far as the chip holds them.

### The base every design keeps

| Part | Why every design needs it | Cost (from `DESIGN.md`) |
|---|---|---|
| I2S receiver, I/Q swap, SPI link, registers, ring streams | the S3's only way in | ~1,300 LUT |
| Flash writer (`flash_spi`) | updates and switching | ~800 LUT, 2 block RAMs |
| DDR3 controller and the I/Q ring | the deep decoders and the slots read history from it; replay. Left out of the ft8 design from 0.27 (`CFG_NO_RING`): only the monitor and the slots read it there, and its block RAMs carry two more FT8 channels | ~2,500 LUT, 8 block RAMs |
| ID block: the design's kind, version and capabilities | the S3 knows what it is talking to | a few registers |
| The reconfiguration trigger (below) | switching without a key press | a pin |

About a quarter of the logic and 10 block RAMs; each design has the other
three quarters, 36 block RAMs and the 24 DSP to itself.

## Switching

### Where the designs live: the FPGA's own flash

A design is 907 KB. The core board's flash is 8 MB on this unit (the
schematic says XT25B32, 4 MB; the JEDEC ID it reads, `0B 40 17`, is a
64 Mbit part). In 1 MB slots:

- **slot 0** (address 0): the design the FPGA boots, so a power cycle comes
  back in the last mode chosen;
- **slots 1–7**: the designs available, one each, uploaded through the S3
  as today (`POST /fpga-ota`, with a slot number; ~10 s, the running design
  undisturbed).

Switching copies slot *n* to slot 0 through the link: the S3 reads it back a
page at a time and programs it (erase 1.3 s, program 5.4 s, verify 3.5 s:
~10 s), checks the CRC, then has the FPGA reconfigure.

The S3's flash would also do: about 3 MB is free after `qsolog`, three
designs, but a partition-table change and a stream over the link each
switch. The FPGA's flash holds more, keeps the designs beside the FPGA, and
needs no S3 storage.

**Multi boot is not the way.** The GW2A loads "the next bitstream" from an
address written into the current bitstream at build time (UG290, "MULTI
BOOT"), so a reconfiguration walks a fixed chain. It cannot jump to a design
picked at run time.

### The trigger

A new design starts with the Dock's KEY4 (RECONFIG_N, B10) or a power cycle.
The design cannot do it itself: UG290 says logic may drive RECONFIG_N as a
GPIO, but designs 0.20 (held low) and 0.21 (a 1 ms pulse) pulled it low and
the chip did not reload, and with the pin a GPIO KEY4 stopped reloading it
too (`DESIGN.md`). B10 has a 4.7 kΩ pull-up on the core board and SW4 pulls
it to ground. What is left:

1. **One wire** from an S3 GPIO (open drain: low or let go) to SW4's node:
   the S3 presses the key itself. A hardware change: the operator's call.
2. **Otherwise** the S3 asks for KEY4 when the copy is done.

### The time

| Step | Time |
|---|---|
| Copy slot *n* to slot 0, verify | ~10 s |
| Reconfiguration from flash, DDR3 calibration | ~1 s |
| The S3 sees the new design (probing at once, not every 5 s) and starts its side | ~1 s |
| **Total** | **~12 s** with the wire; with KEY4, the copy and the time to press it |

### Safety

A copy that fails half-way leaves slot 0 broken, and the next power-up does
not configure: USB recovery, as with a failed update today. The S3 checks
slot *n*'s CRC before copying and slot 0's after, and reconfigures only on a
match.

## The S3: one firmware for every design

One build serves all the designs. Each module (the monitor's map, the slots,
the FT8 channel and its decoders, SSTV, the narrow-mode decoders) starts when
the running design reports its capability, and stops and frees its memory
when the design goes. Why one:

- the S3's app is 1.4 MB of a 4 MB partition: room for every mode's code;
- switching the S3's app is a reboot and a Wi-Fi reconnect, and its settings
  and history would need to survive it;
- the scarce resource is internal RAM (~28 KB free), not flash: modules take
  PSRAM, and only while their design runs.

A second S3 app (the `ota_1` partition) only if a mode's S3 side cannot fit
beside the rest.

**Capabilities, not versions.** Today the S3 infers features from version
numbers (slots from 0.18, their gain from 0.19) and from STATUS bit 4 (no
LCD). The ID block gets the design's kind (band, ft8, multdec, sstv) and a
capability mask (monitor, slots and how many, FT8 channels, LDPC, SSTV
channels, the station display), and each S3 module keys on those.

## The pages

- The control page's Tang 20k block (hardware card; `/mode` sends there): the
  designs in the flash (kind, version, slot), the one running, and a Switch
  button with the steps as they happen.
- `/band`, `/ft8`: as today; `/ft8` gains sub-bands with the ft8 design.
  `/band` shows the running design under Tracks (what it has, "no tracking
  slots" when so) with a load button for each other design in the flash: the
  same copy and KEY4 steps as the Tang block. Without slots, listening goes
  through the S3's passband and the tracks say why they have no slot.
- `/sstv`: pictures as their lines arrive, and the ones received.
- multdec: `/band` with each decoded signal's text in its panel.

## Building

One `bridge_top` for every design: `build/cfg_<design>.v`, read first,
`define`s the design's kind and which blocks it builds (`STATION_LCD`,
`TRACK`, the next designs' engines), and CAPS/KIND tell the S3. A Makefile
target per design; ~3–5 min
each in Gowin's tools while the chip routes easily (0.19: 3.5 min, 0.20:
3 min; 0.18's tries ran 40–60 min when it was over-full), built ahead of time, images named by kind and
version.

## Order of work (proposed)

0. **Switching, on the band design (done, 0.23):** CAPS and KIND, the
   flash's slots and the S3's catalog, the copy, `/mode`; KEY4 starts the
   design. Switched band → bandlcd (the station display in place of the
   tracking slots) → band on the board: copies of 14-17 s; the S3's tracker
   and display driver follow CAPS.
1. **ft8:** LDPC and sync search in the FPGA, 2–4 sub-bands. Gate: at least
   today's deep-pass decodes on the same recordings, all out within 5 s of
   the window's end. First piece (0.24): the LDPC engine (`ldpc_bp`), BP for
   the S3's deep decoder over the link (0.6 ms a call), in the band design
   in place of the tracking slots. Its integer model in `ft8_deep.c`
   (`bp_fixed`, 6-bit LLRs at 3 steps a unit) decodes as many as the floats
   on the 22 windows (153 against 155, 140 against 139 also in jt9's); the
   engine matches the model bit for bit (`tb_ldpc`). On air (40 m at night,
   2026-12-07; the S3's deep pass running at last, see below): BP 0.39 s a
   window against 1.6-2.9 s on the S3, the pass done in 8.5 s instead of
   its 10 s budget. The S3's own split then: fine sync 1.7 s, downsampling
   1.6 s, OSD 1.5 s, subtraction 0.7 s, FFT 0.7 s. Next: the OSD engine
   (`osd_eng`, bit for bit its model `osd_decode_q`, 6-bit reliabilities)
   fits once its distances come from lookup tables in block RAM instead of a
   174-input adder tree; ft8 0.25 (LDPC, OSD, the FT8 channel; no monitor, no
   slots) on air: OSD 0.62 s a window against 2.0 s, BP 0.43 s, the deep
   pass 8.8 s with no candidate cut (0.24: 10.2 s, 55 cut), ~13.8 messages
   a window. Left on the S3: fine sync 1.7 s, downsampling 1.7 s,
   subtraction 1.3 s, FFT 0.7 s: the next pieces for the FPGA. Then 0.27:
   three FT8 channels (`ft8_multi`: one mixer, CIC, FIR MAC and FFT time-shared,
   each channel's NCO, CIC state, delay line and ring of its own; each
   channel's rows bit for bit those of `ft8_chan` at its NCO, `tb_ft8m`) in
   the room of the DDR3 and the ring; 46 of 46 block RAMs, 60% of the logic.
   Channel 1 feeds the deep pass and the FPGA engine; channels 2 and 3 a
   track's dial each, decoded by ft8_lib's quick pass on the S3.
2. **multdec** (multi-decoder): more slots, the envelope and FSK engines, the S3's decoders.
   Gate: fldigi's decodes on the same recordings.
3. **sstv:** the FM engine, sync, the picture buffer. Gate: the web app's
   SSTV decoder on the same recordings.

## To settle

- The trigger: one wire from the S3 to KEY4's node, or KEY4 by hand.
- The station display in the designs that have room for it.
