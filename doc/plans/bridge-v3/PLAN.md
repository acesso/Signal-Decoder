# Plan: bridge v3, an FPGA that decodes the whole I/Q band

Status: being built (below); the plan revised with the operator's answers
(2026-11-15). Companion files:

- `hardware/bridge-v3/modules/tang-primer-20k.md`: the board;
- `hardware/bridge-v3/wiring.md`: how it joins the station;
- `MODES.md` (beside this file): automatic detection and the mode catalogue;
- `MODE-DESIGNS.md`: one FPGA design per operating mode, switched from the
  browser; `TRACKS.md`: the operator's tracks on the band view;
- `DESIGN.md` (beside this file): the FPGA design: clocks, the SPI register
  map, the resource budget; the code is `firmware/fpga-bridge-v3/`;
- `hardware/bridge-v3/layout/wiring.html`: the wiring drawing;
- `hardware/bridge-v3/docs/README.md`: the reference documents (schematics,
  Gowin manuals, WM8782, FT8/FT4), what each settles, and what is missing.

## Status (2026-12-11)

The board is in the station. The FPGA's configuration flash holds several
designs (1 MB slots), switched from the browser: the S3 copies one over
slot 0 and the Dock's KEY4 starts it (`MODE-DESIGNS.md`). Today: **band**
0.26 and **ft8** 0.27. Builds use the Gowin Education edition in
`~/gowin-edu` (`firmware/fpga-bridge-v3/`, `make build`, `make ota-bridge`
over Wi-Fi, `make load-bridge` for SRAM).

Working:

- **Phase 1:** the WM8782's I/Q through the FPGA to the S3 (decision 15),
  I and Q swapped at the input for the radio's mirrored tap (0.15), the SPI
  link at 10 MHz with streamed reads (0.16–0.17), the DDR3 and a 60 s I/Q
  ring (0.10–0.11).
- **The full span on the band design:** a 4096-point FFT of the 96 kHz
  46.9 times a second (0.13–0.14), the band map on the S3
  (`main/fpga_monitor.c`, `band_plan.c`), the band view (`/band`, a WebGL
  waterfall), the radio's own lines cancelled (0.26).
- **Tracking slots and tracks** (0.18–0.19, `TRACKS.md`): four channels
  anywhere in the span; the operator's tracks on the bridge, each with a
  decoder (FT8 on the FT8 channel; CW, RTTY and PSK on the S3, `sdec.c`;
  FT8/FT4, MFSK, PSK, SSTV in the browser), listening and recording. A
  track out of the span gives its slot and decoder back.
- **Phase 3 so far:** the FT8 channel (one in the band design, three in the
  ft8 design from 0.27, `ft8_multi`), decoded on the S3 by ft8_lib and the
  deep decoder (`main/ft8_deep.c`, about 90 % of `jt9`'s decodes); its BP
  and OSD on the FPGA in the ft8 design (LDPC 0.24, OSD 0.25): the deep pass
  in 8.8 s a window with no candidate cut.
- **The station display** (decision 13) works (designs 0.6–0.7) but is left
  out of the board's builds since 0.18, when the chip filled; the `bandlcd`
  design keeps it.
- No SD card on the Tang (decision 19): the recorder left the design in
  0.8.
- **FPGA updates without USB** (decision 6, design 0.9): `POST /fpga-ota`,
  a catalog of the flash's slots and Switch (0.23). The design cannot
  reload itself (RECONFIG_N from logic, tried in 0.20–0.22): KEY4 by hand.

Next, in this order (operator, 2026-12-11):

1. More of the deep FT8 pass in the ft8 design. Left on the S3 a window:
   fine sync 1.7 s, downsampling 1.7 s, subtraction 1.3 s, FFT 0.7 s;
   downsampling and the FFT first.
2. The **multdec** (multi-decoder) design: more slots, the envelope and FSK
   engines (`MODE-DESIGNS.md`).
3. TX (a plan of its own).

Later: phase 2's detection log; FT4 and the span's other sub-bands; the
sstv design; phase 4; the bench checks left in `hardware/bridge-v3/wiring.md`
(the Dock's current, the LM2596's temperature, the mounting). Replay and
regression tests on the board wait (decision 18).

## Goal

A Sipeed Tang Primer 20K (Gowin GW2A-18 on its Dock) becomes the bridge's
**RX coprocessor**:

- it takes the 96 kHz I/Q band from the WM8782 and **decodes every digital
  signal in it at once**: several FT8 and FT4 sub-bands, CW, RTTY and
  others, wherever they sit in the span;
- it runs a **continuous monitoring mode with automatic detection:** it finds
  each signal in the span, works out its mode, and decodes it. It also logs
  signals it cannot decode, with what it measured (`MODES.md`);
- it computes the **waterfall** much faster and finer than the S3 can;
- the **S3 stays the brain**: coordinator, CAT and every control, Wi-Fi, the
  web server, the LCD, PSK Reporter, the standalone FT8 station's QSO logic;
- the **web app becomes mainly a view** of what the bridge decodes. It keeps
  its own decoders for anything the bridge does not do.

Out of scope: controls in the FPGA (CAT, PTT, PA, relays all stay on the S3),
replacing the S3, a new radio.

## Why the S3 cannot do this, and why an FPGA can

What a 96 kHz span holds, on 40 m for example (dial near 7.050 MHz):

| Segment | Mode | Where in the span |
|---|---|---|
| 7.000–7.040 | CW | ±25 kHz of the low half |
| 7.0386 | WSPR | 200 Hz wide |
| 7.040–7.050 | RTTY, PSK | |
| 7.0475 | FT4 | 3 kHz |
| 7.074 | FT8 | 3 kHz |
| 7.078 | JS8 | 3 kHz |

The S3 decodes **one** FT8 sub-band of 3 kHz from audio. Measured: 60
candidates take about 1 s of LDPC on both cores (`ldpc_ms` ≈ 950), and it
finds 2.5–3× fewer messages than ft8mon. Several sub-bands plus CW and RTTY
would be ten times that work, next to Wi-Fi and everything else. It does not
fit, however the S3 is tuned.

The FPGA is good at exactly the heavy, regular part:

| Work | Why it suits the FPGA |
|---|---|
| Channelizer: splitting 96 kHz into many narrow channels | a polyphase filter bank: multiply-accumulate on every sample, the textbook FPGA job |
| Waterfall and the decoders' spectrograms | streaming FFTs, many rows per second, full span |
| FT8/FT4 sync search (Costas patterns) | the same correlation over every frequency and time offset, in parallel |
| LDPC (174,91), shared by FT8, FT4, JS8 | a fixed graph: decoding hundreds of codewords per window takes milliseconds in hardware |
| CW, RTTY, PSK demodulation | one small demodulator per channel, many in parallel |

The FPGA is poor at control-heavy, irregular work: message unpacking,
callsign hashing, Morse timing, Baudot. Those are cheap, so they go to the
S3.

**The split:**
- The FPGA does everything that touches every sample.
- It sends the S3 results at a low rate: decoded FT8/FT4 payloads (77 bits
  each, with frequency, DT and SNR), CW key on/off timings per channel, RTTY
  bits.
- The S3 turns those into text and passes them on.

A busy window is a few hundred messages, which is kilobytes.

### Does it fit in the GW2A-18? (measured, 2026-12-05, design 0.10)

| Resource | Have | Used now | Notes |
|---|---|---|---|
| Block RAM (18 Kbit) | 46 | 41: FT8 channel 14, waterfall 8, DDR3 controller 8, display 5, sample queue 4, flash writer 1, link 1 | **the tight one**; replacing the waterfall frees 8 |
| DSP | 24 | 20: FT8 channel 13, waterfall 8 (counted in DSP units) | the waterfall's mixer and zoom are 4 of its 8 |
| LUT4 | 20,736 | 49 % | the DDR3 controller ~1,400 |
| DDR3 | 128 MB | measured 1,481 MB/s read, 1,219 MB/s write, 251-452 ns latency (DESIGN.md, "DDR3") | the I/Q is 0.77 MB/s (2 × 32 bit at 96 kHz): 0.06 % of it; 128 MB hold 174 s of raw I/Q |
| SPI link to the S3 | 4 MHz (clean to 13.3 MHz) | flash read-back moved 248 KB/s in 256-byte pages | what the S3 can take from the FPGA |
| S3 CPU | 2 cores | the deep FT8 decoder: 7.0-8.3 s of a core per 15 s window, one channel; core 1 51 % idle | the decoders, not the FPGA, limit how many channels decode deeply |

FT8 and FT4 are not span-wide: each sub-band is about 3 kHz, and the 96 kHz
span holds a few at once (two FT8 and one FT4 in the band view, for
example). Their channels are small: a 15 s window of a 12 kHz channel is
720 KB of samples, and one of ft8_lib's spectrograms about 360 KB.

### Monitoring and channels on demand (the operator's design, 2026-12-05)

1. **A cheap full-span monitor** runs all the time: one FFT of the whole
   96 kHz with a noise floor per bin, mapping what occupies which part of
   the span. 4096 points with 50 % overlap (23.4 Hz bins, a frame every
   21.3 ms) fits: 8 block RAMs for the FFT, 3 for its window and twiddles,
   the sample history in DDR3 (1.5 MB/s of it). It replaces the
   waterfall's own FFT, which then draws from it (the band view and the wide
   zooms); the FT8 views draw from the FT8 channel's spectrogram.
2. **The S3 maps and allocates:** from the monitor's map it finds each
   signal (start, width, timing against UTC), names its kind where it can
   (an FT8 or FT4 sub-band, a narrow carrier, two tones...), and gives it a
   channel of the size it needs.
3. **Channels on demand** in the FPGA: one shared mixer and decimator,
   time-shared between a few slots, each slot's samples into a ring in
   DDR3, at the rate its kind needs (12 kHz for FT8/FT4, less for CW, RTTY,
   PSK). The FT8 channel of today becomes one slot kind.
4. **Decoders per slot:** on the S3 at first (a deep FT8 decode costs half a
   core, so one deep channel and quick decodes for the others), the heavy
   parts (sync search, LDPC) moving to the FPGA as the count grows.

Where it stands (design 0.18): steps 1 to 3 run on the board. The monitor
feeds the band map and the `/band` page; four tracking slots (trk_chan, 12,
6 or 3 kHz) follow signals picked on the page or by auto, and one can be
heard there (`/fpga-track/iq`, demodulated in the browser). The page's
waterfall takes every spectrum (47 a second) and, zoomed to 6 kHz or less,
a slot's own FFTs (down to 1.5 Hz bins). Step 4 is next.
Design 0.19 adds a gain to each slot (0 to 36 dB, the S3 sets it from the
slot's level) and rounds where 0.18 floored (its -0.625 LSB of DC is taken
out on the S3 and in the page when 0.18 runs). Other modes get designs of
their own, switched from the browser: `MODE-DESIGNS.md`.

### Where the views land: the S3's pages and the web app (to settle)

The S3 serves small pages of its own, in plain JavaScript from its storage
partition: `/ft8` (the receiver) and `/band` (the band monitor: the full-span
waterfall, the map's signals as markers, one signal's details and its
tracking slot). They need nothing but the bridge, so they stay as the
station's built-in view, kept small.

The web app (`src/`) has what those pages lack: the GPU waterfall
(`GLSpectrogram`), the decoders (CW, RTTY, MFSK, SSTV), the CAT panel and the
bridge hooks (`useIQBridge`, `useAudioBridge`). The plan for it:

- a band view of its own on the same endpoints (`/fpga-monitor/rows`,
  `/fpga-monitor`, `/fpga-track`, the listen stream), not a copy of the S3's
  page: the two share the endpoints, not code;
- **decoding a picked signal:** a tracking slot's audio into the web app's own
  decoders, which the S3's page will not have;
- history and logs beyond what the S3 keeps in memory.

A feature that needs decoders or storage goes to the web app first; one the
station needs without a computer goes to the S3's pages. The monitor, tracker
and FT8-channel endpoints answer other origins (CORS), as `http_control.c`'s
and the FT8 receiver's do.

## Architecture

```text
  WM8782 (I/Q 96 kHz) ──I2S──► FPGA ──I2S (I/Q, re-sent, 330 Ω)──► S3 ── Wi-Fi ── web app
                                 │  ◄──SPI (decodes, detections, waterfall, settings)──►
                       DDR3 (window history, spectrograms)
  PCM1808 / PCM5102 (RX/TX audio) ──I2S── S3      (unchanged: fallback, A/B, TX, controls)
```

The full wiring, pin by pin, is `hardware/bridge-v3/wiring.md`. In short:

- **The WM8782 feeds the FPGA only,** the better converter where the I/Q
  work now happens.
- **The FPGA re-sends the I/Q** as plain I2S to the S3, its only I/Q
  source. The S3 stays an I2S slave on its usual pins (GPIO 4, 5, 6), so its
  firmware and the web app's I/Q work unchanged. Later the FPGA can send a
  cleaner stream on the same lines (DC removed, I/Q corrected, a zoomed
  channel), and the S3's I/Q processing can retire, which frees about 60 KB
  of internal RAM.
- **No selector, no fallback** (decision 15): with the FPGA off or loading
  the S3 has no I/Q, so every FPGA design keeps the pass-through and the
  flash always holds a working image.
- **Protection:** the FPGA's pins tolerate being driven while unpowered
  (hot socket). Every line from the FPGA into the S3 (the three I2S lines,
  MISO, later MOSI) has 330 Ω in series, since the S3 has no such
  protection.
- **The PCM1808 (RX audio) and PCM5102 (TX audio) stay on the S3**: the
  audio fallback path and A/B tests, TX, CAT, PTT and every control. None of
  it passes through the FPGA.
- **SPI, with the S3 as master,** on the S3's last free pins (GPIO 38, 39,
  40, 3) carries the decodes, the detections, the waterfall rows and the
  FPGA's settings, at about 1 Mbit/s of a 10 MHz link. The S3 polls it.
- **Physical:** a new floor for the Dock, cabled to floor −1, the cables run
  together. The WM8782 and the oscillator stay next to the quiet I/Q supply.
- **Power:** the Dock's jack (6–12 V) on its own wire from the LM2596's
  7.5 V. Estimated 0.4–0.7 A; measured in phase 0.

### Updating the FPGA without a USB cable

The FPGA boots by itself from the flash on its core board. Updates:

- **Bench:** USB (openFPGALoader or the Gowin programmer), like ISP for the
  radio.
- **At the station (proposed):** the running design includes a small
  flash writer. The S3 sends a new bitstream over SPI (`POST /fpga-ota`, like
  `/radio-ota`), the FPGA writes it to its own flash and restarts into it.
  A broken design that can no longer receive updates needs one USB
  recovery, as with the radio's bootloader. This is not JTAG.

### microSD card (decision 19)

None on the Tang for now: if the station gets a card, it sits on the S3's
board. Open: which pins (GPIO 38, 39, 40, 3 are the SPI link and 41, 42,
2, 1 are kept for the wider link, decision 14), and how the I/Q reaches it
(the S3's CPU and internal RAM are already tight). The FPGA's recorder of
designs 0.3–0.7 (`rtl/sd_rec.v`, raw sectors in SPI mode) stays in the
repo.

## Detection and decoders

`MODES.md` has the details. The bridge monitors the whole span
continuously, in four steps:

1. **detect** each signal against the noise floor (FPGA);
2. **measure** it: bandwidth, tones and their spacing, symbol rate,
   envelope, timing against UTC, known sync patterns (FPGA);
3. **classify** it with a rule table on the S3, updatable without rebuilding
   the FPGA;
4. **decode** it, or log it as unknown with its measurements.

Every mode cannot have its own hardware in 20,736 LUTs. Instead, a few
**shared engines**, set up per mode, serve all of them:
- an FSK symbol engine (FT8, FT4, JS8, WSPR, JT65, JT9, FST4, Q65, MFSK,
  Olivia, RTTY...);
- a PSK engine;
- an envelope engine (CW, Hell);
- an FM engine (SSTV, packet, fax);
- the LDPC decoder;
- a sync correlator.

The light per-message work (the other FEC codes, unpacking, Morse, Baudot)
runs on the S3. Any mode the bridge does not decode can still go to the web
app's own decoders as one narrow channel on demand.

Order: detection and the "what is this?" log first; then the synchronized
modes (FT8/FT4/JS8, then WSPR, JT65, JT9, FST4, Q65); then the free-running
ones (CW, RTTY, PSK, the MFSK family, Hell, SSTV, packet, fax); then the
depth that brings FT8 toward ft8mon (subtraction, a second pass, a priori
decoding). Proprietary modes (PACTOR, VARA, ARDOP) and voice are detected
and named, not decoded.

## Toolchain and repo layout

- **Gowin EDA, Education edition** (free, no license) builds the design,
  because the DDR3 controller is Gowin IP. It runs headless (`gw_sh` with a
  Tcl script), so builds are scripted, here and in CI. To verify in phase 0:
  that the Education edition includes the DDR3 IP for the GW2A-18. Sipeed's
  DDR3 example suggests it does.
- **Verilator / Icarus** simulate. The open-source flow (Yosys,
  nextpnr-himbaechel, Apicula) stays available for quick checks of blocks
  that need no IP.
- **Every block is modelled in C first,** in fixed point, and checked against
  the real decoders (ft8_lib, the web app's ft8mon) on recorded I/Q. Then the
  Verilog is checked against the C model in simulation, sample for sample.
- **Layout:** `firmware/fpga-bridge-v3/`: `rtl/`, `model/` (the C models),
  `sim/` (testbenches), `data/` (pointers to the I/Q recordings, not the
  recordings themselves), the constraints, the build scripts.

## Phases

Nothing starts until the wiring is agreed (operator, 2026-11-15). Phase A
needs no FPGA and can run while the board travels.

A. **Golden data and the target** (no FPGA).
   - Record 96 kHz I/Q windows from the current bridge, through the web
     app's I/Q stream, on busy evenings on 40 m and days on 15 m.
   - On the PC, channelize them and run ft8_lib and ft8mon per channel.
   - This counts what the span really holds per window and per mode, which
     is the target. It also gives a C reference for the FPGA pipeline.
   - **Gate:** a numbers table (signals per mode per window), and the C model
     of the channelizer decoding as many as ft8_lib does on a straight
     12 kHz channel.
0. **Bench bring-up** (the board arrives).
   - Gowin EDA installed under `/home/acesso/ham`; blink, UART, DDR3 test.
   - The pin-finder bitstream confirms every PMOD pin
     (`hardware/bridge-v3/wiring.md`, section 9).
   - An I2S receiver on a PMOD with the WM8782 on the bench.
   - Measure the power draw.
   - **Gate:** a scripted build from the repo; DDR3 passes.
1. **Front end in the station.**
   - The floor −1 rework and the cables; the FPGA passes the I/Q through;
     the SPI link.
   - The FPGA's waterfall rows to the S3 and the web app.
   - **Gate:** the S3's I/Q through the FPGA matches the v2 baseline
     recorded before the rework (no drops, the same noise floor and spurs,
     the same decodes over an evening). The waterfall is faster and finer than today's at the
     same Wi-Fi load.
2. **Detection and the "what is this?" log** across the span (`MODES.md`).
   - **Gate:** over an evening, every signal a person sees on the waterfall
     is in the log, with plausible measurements.
3. **FT8/FT4 across the span.**
   - Channelizer, spectrograms in DDR3, sync search.
   - LDPC in the S3 at first, for a few candidates, to prove the path end to
     end; then LDPC in the FPGA.
   - **Gate:** every FT8/FT4 sub-band in the span decoded within the window
     budget, with at least ft8_lib's count on each (phase A's numbers).
4. **The web app as a view.**
   - The bridge's decodes over WebSocket: a band map of everything heard,
     per mode.
   - The S3's own audio FT8 decoder becomes the fallback; the standalone
     station's QSOs use the FPGA's decodes.
5. **More modes,** in the order above, then depth.

## Optional add-ons (not needed for the goal)

Things the board could also do, beyond monitoring and decoding, using the
Dock's other parts and components already on hand. None is needed and none
is planned; they are listed so nothing is lost. One of them, the I/Q
recorder, is used anyway for testing.

| Extra | Needs | Effort |
|---|---|---|
| **I/Q recorder to microSD** (record the band, replay for tests; see "microSD card" above) | a card on the S3's board | medium |
| **Second receiver:** demodulate any signal in the span (SSB, CW) to the Dock's headphone jack, independent of the radio's dial | PT8211 DAC + amp on the Dock | small to medium |
| **Wider span:** 192 kHz I/Q | PCM1804 + THS4552 (on hand), on our own receiver board: `doc/plans/bridge-v4/PLAN.md` | large (hardware): bridge v4 |
| **Station display on the Dock** (decision 13): waterfall and decodes from the FPGA's own data, next to the S3's Nokia LCD (which keeps the S3's status). Several views, picked with the Dock's keys; the waterfall view zooms and moves its frequency range and its dB range with them. The keys can also change the S3 LCD's view (the S3 reads them in its SPI status poll) | a 320 × 240 SPI TFT (ST7789, the module FH1 uses) on PMOD3 (wired, `hardware/bridge-v3/wiring.md`, section 9); it keeps its own frame memory and scrolls in hardware, so no frame buffer | small to medium |
| **HDMI display:** the same on any monitor | Dock HDMI, DDR3 frame buffer, 1,500–2,500 LUT | medium; its 250 Mbit/s cable radiates across HF and VHF, next to the receiver: shielded cable, ferrites, or skip it |
| **Notch and noise blanking** before the decoders, the DC spike removed in hardware | logic only | small to medium |
| **TX frequency counter** (the v2 goal), from an RF probe | a comparator front end on a PMOD | small |
| Wired Ethernet | RTL8201F; needs a TCP/WebSocket stack in logic, because the S3 has no Ethernet MAC | large: not worth it now |
| USB to a PC (sound card for WSJT-X) | USB3317 PHY | large |

LPF relays and anything else that switches the station stay on the S3, as
decided.

## Decisions (2026-11-15)

1. Purpose: decoding every digital mode in the I/Q span in parallel, and a
   faster waterfall. The S3 coordinates; the web app is mainly a view.
2. The board is on its way.
3. Mounting: probably a new floor; to settle when the board is here.
4. DDR3 is wanted, so Gowin EDA (Education) builds the design.
5. Power from the 7.5 V lane if it can deliver; to measure.
6. No JTAG at the station: updates go through the FPGA's own flash. Done in
   design 0.9 (`POST /fpga-ota`); the reload needs the reconfigure key or a power cycle.
7. All controls stay on the S3: CAT and TX do not pass through the FPGA.
8. Plan only for now. The wiring comes first (`hardware/bridge-v3/wiring.md`).
9. Every mode we can, including ones not in use on the band today, with an
   automatic detection mode for continuous monitoring (`MODES.md`).
10. Recovery and development: anything goes (USB at the bench, JTAG,
    reflashing).

11. (Replaced by 15.) Wiring draft 4 (2026-11-28): three 74LVC1G157 multiplexers, driven by
    the FPGA's `IQ_SEL` with a pull-down, pick the S3's I/Q: the WM8782
    directly (v2) whenever the FPGA is off or loading, the FPGA once it runs.
    No jumper block. The multiplexers are bought by exact part number and
    bench-tested (v2's "74LVC1G157" bag held '1G14 clones); everything
    around them is through-hole. The PCM1808 stays on the S3 for audio
    fallback and A/B tests.
12. The S3's last free pins (GPIO 38, 39, 40, 3) go to the SPI link.

13. (2026-11-29) The status display moves to the Dock, later: a 320 × 240
    SPI TFT (ST7789, as in FH1) on PMOD3, driven by the FPGA. Not HDMI for
    now (RF noise next to the receiver, and LUTs), and not the Guition's
    panel (it is FH1's working development unit). (2026-12-03) The S3's
    Nokia LCD stays as well: it shows the S3's status and works with the
    FPGA down, while the TFT shows the FPGA's view.
14. (2026-11-29) The SPI link is ready to widen without rework: R5 (330 Ω)
    on MOSI now, so it can carry data both ways (dual SPI, up to about
    5 MB/s, more than the S3's Wi-Fi passes on). (2026-12-03) With the Nokia
    kept, quad SPI is left for later: it takes GPIO 41 and 42 from the LCD
    (SCE to GND, RST from an RC) and a floor −1 layout rework
    (`hardware/bridge-v3/wiring.md`, section 4a).
15. (2026-12-02) **No selector** (wiring draft 6, replacing decision 11):
    the WM8782 goes straight to the FPGA, and the FPGA's pass-through is the
    S3's only I/Q source, through 330 Ω on GPIO 4, 5, 6. No fallback path:
    every FPGA design keeps the pass-through, and a failed update must leave
    a working image in the flash. The multiplexers on hand failed the bench
    test (`hardware/bridge-v3/wiring.md`, section 1).
16. (2026-12-03) **Floor −1 layout** (wiring draft 7,
    `hardware/bridge-s3/layout/board-render.html`): H_SPI and H_IQ are
    right-angle headers in one line along the board edge by the S3's
    antenna end, R1–R5 beside them. Their pin orders are set so that no
    floor −1 wire crosses another: H_SPI 1 GND, 2 MISO, 3 MOSI, 4 SCLK,
    5 CS; H_IQ 1 FROM_DATA, 2 FROM_LRCK, 3 FROM_BCLK, 4 GND, 5 TO_DATA,
    6 TO_LRCK, 7 TO_BCLK. Two grounds for 12 pins: H_SPI 1 for the SPI
    cable, H_IQ 4 between the I/Q lines for both I/Q cables. The clock buffer adapter
    comes off; the Nokia LCD stays, its VCC wire rerouted; the oscillator
    moves beside the TPS7A4701, turned 180°, its VCC by the LP5907's OUT.
17. (2026-12-05) **The microSD card lives on the Tang** (the core board's
    own slot), not on the S3. Replaced by 19.
18. (2026-12-05) **Replay and the regression tests on the board wait:**
    they come after the display, the bench checks, the updates without USB
    and the detection log.
19. (2026-12-05) **No SD card on the Tang for now:** the recorder leaves
    the design (0.8). If the station gets a card, it sits on the S3's
    board.

## Open questions

- The **[check]** items left in `hardware/bridge-v3/wiring.md` are settled
  on the bench.
