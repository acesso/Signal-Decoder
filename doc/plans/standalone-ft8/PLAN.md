# Plan: the S3 bridge as a standalone FT8 station

Status: phases 0 and 1 passed (phase 1: the bridge matches ft8_lib decode for decode; ft8mon hears ~3x more on a busy evening band); phase 2 passed (PY3BF decoded the bridge's CQ at +6 dB, PSK Reporter, 2026-11-04); phase 3 (automatic QSOs, ADIF log) and phase 4 (band schedule with TUNE) built and dry-tested. See "Phase 0 results" to "Phase 4".
Nothing is built yet; this file answers the open questions and proposes
phases with a go/no-go gate after each.

## Goal

An operating mode of the S3 bridge that runs by itself, without the web app
or any computer:

- decodes FT8 from the radio;
- calls CQ and answers callers, completing standard QSOs with my callsign;
- writes every completed QSO to a valid ADIF file I can download;
- later: moves between bands on a day/night schedule, re-tuning on each move.

Out of scope, on purpose: PSK Reporter, spectrum and waterfall, long-lived
message queues, FT4, compound and hashed callsigns, Fox/Hound, contests.
The web app stays the full-featured station; this mode does the basics.

## Open questions, answered

### 1. Feasibility: yes, with one number to measure first

What the bridge already has:

| Need | Already on the S3 bridge |
|---|---|
| RX audio | PCM1808 at 48 kHz (`audio_monitor_s3.c`); FT8 needs 12 kHz, a ÷4 decimation |
| TX audio | PCM5102 DAC task with a queue, test tone, TX slot pool (`/tx-audio`, `/tx-play`) |
| Radio control | CAT on UART1: frequency, PTT, the radio's TX audio report (TA), diagnostic mode (DG) |
| TX level check | `tx_assess()` in `status_display.c` already parses the TA report |
| Safety hardware | PA sense and PA emergency watchdog (`pa_watchdog.c`) |
| Display | PCD8544 LCD with views |
| Memory | 8 MB PSRAM, about 4.9 MB of unallocated flash |
| Decoder library | `lib/ft8_lib` (MIT), the same one the app uses for FT4 |

ft8_lib is written for microcontrollers: its README says it decodes in real
time on STM32F7 boards (216 MHz, single-precision FPU) in under 200 KB of RAM.
The S3 has two 240 MHz cores with a single-precision FPU, so the decoder
should fit.

What is not known, and decides everything else:

- **Decode time.** A reply has to start in the slot right after the one it
  answers, so the decode must finish within about 1.5 s of the window's end.
  WSJT-X gets headroom with an early decode at about 12 s into the window;
  ft8_lib can do the same on a shorter window.
- **PSRAM cost.** Only about 30 KB of internal RAM is free, so the
  spectrogram (a few hundred KB) lives in PSRAM. Random PSRAM reads cost about
  685 ns (measured), and the candidate search reads the spectrogram in
  scattered order.
- **Load next to what already runs:** Wi-Fi, I/Q DSP (19% at 96 kHz), the
  LCD. Decoding goes on core 1 at low priority, and I/Q streaming can be
  stopped while standalone mode runs.

Phase 0 measures these numbers before anything else is built.

Missing pieces, all small on their own:

- **Clock.** The bridge has no SNTP today and no RTC chip. FT8 needs UTC within
  about 0.5 s. See "Time" below.
- **FT8 symbol synthesis.** ft8_lib's encoder gives the 79 tones; the GFSK
  waveform at 48 kHz is a small port of what `encoder.worker.ts` does.
- **The QSO sequencer** in C (the app's `nextTxMsgType` logic, cut down).
- **ADIF writer** and a place on flash to keep the log.

### 2. Worth it: yes, if phase 1 is useful on its own

For:

- **No computer, no browser tab:** the station keeps working when the PC
  sleeps, the browser throttles the tab, or Wi-Fi to the PC drops.
- **Low power:** the whole station minus the radio is a 1 W board.
- **Most of the hardware work is done:** the S3 bridge already has the
  converters, CAT and the safety lines.
- **Phase 1 alone pays off:** a receive-only decoder on the LCD, with no
  computer, is useful even if TX never ships.

Against:

- **Two sequencers to maintain.** The QSO logic would exist in TypeScript and
  in C. Keeping the C one deliberately small (standard messages only) limits
  this.
- **Weaker decoder.** ft8_lib has no signal subtraction or a-priori decoding,
  unlike ft8mon in the app, so expect fewer decodes in a crowded band.
  Basic QSOs work fine with it.
- **Robot QSOs are controversial.** Many operators, some award programs and
  some contests don't accept contacts made with nobody at the station. WSJT-X
  makes the operator re-enable TX every 2 minutes for this reason. See
  safety, below.

The alternative to weigh it against: an always-on Raspberry Pi or old PC
running the existing web app (headless Chromium). That needs no new code, but
it's another box with its own failure modes (browser updates, tab throttling,
an SD card wearing out). The bridge version is the more robust end state; the
Pi version is the cheaper one.

**Recommendation:** go phase by phase. Phase 0 (an afternoon of benchmarking)
decides feasibility; phase 1 (receive-only) is worth having even if the
project stops there.

### 3. I/Q or audio: audio first

- **Audio (PCM1808, the radio's RX audio):**
  - FT8 decoders expect exactly this: a 3 kHz real passband.
  - It is the radio's own SSB filtering, with no DC spike at the centre.
  - The decimation is 48 → 12 kHz, cheap.
- **I/Q (WM8782):**
  - It would need SSB demodulation and image rejection on the chip.
  - It has the DC spike problem at the centre (the hardware notes' main
    issue), and depends on the I/Q coupler setup and the tap's calibration.
  - Its advantage, a wider view, needs the waterfall and the multi-passband
    work, which are out of scope.
  - The bridge's `iq-passband` stream already shifts and decimates, so I/Q
    could be added later as a second input source. Not in the first phases.

### 4. Safety

This is the hard part: none of it is optional for a mode that keys a
transmitter, plus an external 70 W PA, with nobody watching.

**Legal (to check before any unattended TX):**

- Unattended automatic control on HF is restricted or forbidden in many
  countries. In the US, for example, automatic control of HF data
  transmissions is allowed only in narrow sub-bands (FCC §97.221), and the
  FT8 calling frequencies are not in them. Brazil's Anatel rules, or those
  of my licence's country, must be read for this before phase 3 goes on air.
- The licensee is responsible for every transmission under the callsign,
  attended or not.
- A likely-legal shape almost everywhere is remote control: the station runs
  by itself, but I can see it and stop it at any time from the network. The
  design assumes that shape: a reachable control operator, a remote stop,
  and an operator presence check (below).

**Hardware:**

- **Running barefoot for now (decided 2026-11-03).** The external 70 W PA is
  out of the chain, so only the radio's own band filters are in the path. The
  uSDX selects its LPF from the VFO frequency (`set_lpf()` on every frequency
  change, confirmed 2026-11-03), so a band change over CAT switches the filter
  too. The station re-tunes after every band change (see "Band schedule").
- **The external PA, when it comes back (planned, not a blocker now):**
  - **LPF:** the PA's filter is switched by hand today. Transmitting on a band
    whose filter isn't selected sends harmonics and can damage the PA, so with
    the PA in the chain the station TXes only on the band the filter is
    verified for (sensed, or set automatically: the hardware v2 goal).
    Other bands are receive-only.
  - **Duty:** FT8 is 50% duty cycle with a constant carrier, which is hard on
    a PA. A TX duty limit (default 30% over 10 min) applies.
  - **Watchdog:** the existing PA sense and emergency lines (`pa_watchdog.c`)
    stay the second line of defence.
  - **How the bridge knows the PA is there:** a setting (and, when wired, the
    PA sense line), so the rules above apply only when it is.
- **Antenna fault:** nothing in the chain measures SWR today.
  - The TA report is not it: it measures the TX audio and the drive inside the
    radio (mic peak, envelope, clipping, gating), before the PA. It says the
    radio produced a full carrier, not what the antenna did with it.
  - The uSDX firmware here has no active SWR code: only changelog mentions for
    other unit variants and a commented-out reference sketch (an external
    Arduino reading a directional coupler on two analog pins).
  - Measuring it needs a directional coupler (forward and reflected voltage)
    on the antenna line. Its two outputs could go to two free ADC pins on the
    S3, which fits the planned RF sensing on the antenna cable (hardware v2).
  - **Accepted for now (2026-11-03): there is no hardware for it yet.** An
    antenna fault shows only indirectly: no decodes for a while, or the TUNE
    step's TA check. At barefoot power it is a risk to the radio's PA
    transistors over long runs, not an immediate one; the presence timer
    limits how long it can go unnoticed.
  - **Room left for it:** the TX safety checks run through one "may I
    transmit" gate, so an SWR check (forward and reflected readings, TX
    refused above a threshold) can be added later without changing the
    sequencer.

**Firmware rules (all on by default, not configurable off):**

- **Off at boot.** Standalone TX never resumes after a reboot or power cut
  unless "resume after power loss" was set explicitly, and even then only
  after the clock is synced.
- **No clock, no TX.** TX needs a clock synced within the last hour (see
  "Time") and a mean decode DT within ±0.5 s.
- **No decodes, no TX.** No decode in 10 minutes means the radio is deaf (a
  cable, the antenna, the radio): stop TX, keep listening.
- **Hard key limit:** PTT never stays on beyond 13 s (one FT8 transmission is
  12.64 s). The existing PA watchdog is the second line.
- **Frequency fence:** TX only on the two operating bands' FT8 dial
  frequencies (7.074 and 21.074 MHz, USB) and at audio offsets 200–2900 Hz.
  Any other dial frequency, set by hand or otherwise, means no TX.
- **Repeat limits:** a call that gets no answer is repeated at most N times
  (default 6), then the station moves on; at most M CQs in a
  row without any decode of a reply (then pause for 5 minutes).
- **TX audio check:** the TA report after each transmission (the existing
  `tx_assess`). Two "no audio" or "carrier off" results in a row stop TX.
- **Operator presence (WSJT-X's 2-minute rule, adapted):** TX stays enabled
  for a set time (default 30 min) after the last "I'm here" from the web app,
  the bridge page or the stop/presence button (below), then stops by itself. Unlimited
  runtime is a separate, explicit setting, off by default, for where the
  rules allow it.
- **Stop everywhere:** the bridge page and the web app stop TX at once, and so
  does a physical button to add on a free GPIO (the S3 bridge has none
  today). A dial frequency changed at the radio's front panel (seen in the CAT
  frequency poll) also stops TX: someone is at the radio.
- **Exclusive with the web app:** while standalone runs, the web app's TX
  is refused by the bridge, and the reverse.

## Time

The bridge has no RTC chip, so after every boot it has no time until the
network gives it one, and its crystal drifts between syncs.

- **NTP client:** ESP-IDF's SNTP (`esp_netif_sntp`), started once Wi-Fi is up.
  - **Servers:** `pool.ntp.org` by default, plus the DHCP-offered NTP server
    when there is one; configurable on the bridge page.
  - **Resync every 15 minutes.** A typical ESP32 crystal (±10 to ±40 ppm)
    drifts at most 0.15 s per hour, so 15 minutes keeps the error far under
    FT8's tolerance.
  - **Smooth adjustment** after the first sync, so a resync never makes a
    slot boundary jump.
  - **Status:** last sync time, offset applied and server, on `GET /status`
    and the bridge page.
- **Unsynced after boot:** decoding may run (DT will be off), TX may not.
- **Sync lost** (no successful sync in an hour): TX stops, decoding goes on.
- **Cross-check:** the mean DT of the decodes. If it drifts past ±0.5 s while
  NTP says the clock is fine, something else is wrong (audio latency, a bad
  server): stop TX and show it.
- **Useful outside this mode too:** CAT log and ADIF timestamps, and the LCD
  clock without the web app. So the NTP client ships first, in phase 0, as
  its own small change.
- **Later:** an RTC chip (DS3231, about ±2 ppm) on the bridge's I2C would give
  time at boot without network.

## What a QSO is (sequencer scope)

Standard FT8 messages only:
`CQ MYCALL GRID` → `MYCALL THEM GRID` → `THEM MYCALL rpt` →
`MYCALL THEM R+rpt` → `THEM MYCALL RR73` → (`73`).
Fox/Hound stays off.

- **Run mode (my CQ):** answer the first caller (or the strongest), one QSO
  at a time. Others who call wait for the next CQ.
- **Search and pounce (decided 2026-11-03: both modes):** answer others' CQs.
  The first rules, to keep it simple:
  - plain CQs only at first: CQs with a modifier (`CQ DX`, `CQ NA`, `CQ POTA`)
    are skipped, since answering them correctly means knowing who they're
    for;
  - not worked on this band in the last 30 minutes;
  - the strongest SNR first;
  - one QSO at a time, and give up after the repeat limit.
- **Switching between the two:** a setting (run, pounce, or alternate: pounce
  when there are CQs I haven't worked, otherwise run).
- **Logging rule (the same as the app's `qsoLog`):** a QSO is complete when
  both reports have been exchanged and an RR73/RRR/73 was sent or received.
- **Timeouts:** a QSO that stalls for 6 transmissions is dropped, not logged.
- **Not logged twice:** the same callsign on the same band within 30 min is
  not answered again (configurable).
- **My grid:** 4 characters only on air (the 0.30.0 fix applies here too).

## ADIF

- **Storage:** a new LittleFS partition in the unallocated 4.9 MB (1 MB is
  thousands of QSOs). Append one record per QSO, write right after the QSO,
  never rewrite.
- **Download:** `GET /log.adi` (the whole file with an ADIF header), and a
  `since=` parameter for a delta.
- **Kept separate from the web app's QSO log (decided 2026-11-03)** until the
  bridge's records are validated. Importing them into the app is a later
  decision.
- **Fields:** `CALL`, `QSO_DATE`, `TIME_ON`, `QSO_DATE_OFF`, `TIME_OFF`, `BAND`,
  `FREQ` (dial + offset, MHz), `MODE` = FT8, `RST_SENT`, `RST_RCVD`,
  `GRIDSQUARE` (when sent), `STATION_CALLSIGN`, `OPERATOR`, `MY_GRIDSQUARE`,
  `TX_PWR` (when known), `COMMENT` = "standalone".
- **Check:** each file validated against an ADIF reader (the app's import,
  and LoTW's TQSL) before phase 3 is called done.

## Band schedule (phase 4)

- **Two bands only (decided 2026-11-03):** 15 m (21.074 MHz) by day, 40 m
  (7.074 MHz) by night. No general band table.
- **Day and night:** local sunrise and sunset computed from my grid square
  with a simple solar formula, no network. Two offsets (default: switch to
  15 m 1 h after sunrise, back to 40 m 1 h before sunset) to match when 15 m
  actually opens and closes. The bridge page shows the next switch time.
- **Full tuning on each change, in order:**
  1. finish or drop the current QSO (the switch waits at most 2 minutes for
     one in progress);
  2. stop TX;
  3. set the dial frequency by CAT and read it back: the radio switches its
     LPF from the VFO;
  4. TUNE carrier, with the TA check;
  5. run the dry TX level calibration (diagnostic mode, no RF), as the app's
     `txLevelAuto.calibrate` does, and keep the level per band;
  6. listen for 2 slots before the first TX.

  The same tuning runs once when standalone mode starts. If the TA check or
  the calibration fails, the station stays on the band receive-only and shows
  why.
- **Known: 15 m output is low** on this radio (a hardware/PA issue, not
  firmware). The calibration still runs; the TA check must not treat the low
  power as a fault that blocks 15 m.
- **With the external PA (later):** its filter is switched by hand, so a band
  change makes the station receive-only until the filter is switched
  automatically (hardware v2) or sensed (the RF frequency-sensing module on
  UART0/UART2).

## Phases

| Phase | What | Gate to go on |
|---|---|---|
| 0. Clock and benchmark (passed) | NTP client (see "Time"), shipped on its own. Then ft8_lib built in the firmware; decode live windows and replayed WAVs, spectrogram in PSRAM, with Wi-Fi and I/Q running. Measure time and memory. | Full decode ≤ 1.5 s after the window ends, early decode working, no audio drops in the other streams. |
| 1. Receive only | 48 → 12 kHz from the PCM1808; decode each window; results on a new LCD view and `GET /ft8/decodes` (the last few windows only). | Decode count within reason of the app's ft8_lib engine on the same band, side by side over an evening; mean DT within ±0.5 s. |
| 2. Transmit by hand | Encoder and GFSK synthesis on the bridge; `POST /ft8/tx {msg, hz}` sends one message in the next slot; all safety rules active. | Messages decoded correctly by the web app (and PSK Reporter receivers); TA check clean. |
| 3. Automatic QSOs | Sequencer (run and search-and-pounce), ADIF log, presence timer, controls on the bridge page and in the app, a status LCD view. | Legal question answered; one evening of supervised operation with complete, valid ADIF; no safety rule tripped wrongly. |
| 4. Band schedule | 40 m at night, 15 m by day, solar times, full tuning on each change. | A week of switching both ways with tuning and calibration passing, and QSOs logged on both bands. |

Each phase is a branch of its own off `main`; this plan is updated as each
gate is passed or failed.

## Phase 0 results (2026-11-03)

Branches `feat/bridge-ntp` (the clock) and `feat/ft8-bench` (the benchmark,
`/ft8-bench`, `firmware/esp32-cat-bridge/main/ft8_bench.c`). RX audio from
the radio into the WM8782, `/audio-source` = `wm8782`.

**Correct:** a live window downloaded from the bridge (`GET /ft8-bench/wav`)
and decoded on a PC with ft8_lib's own `decode_ft8` gives the same 9 messages,
DT and frequencies as the bridge.

**Fast enough, after two changes:**

| Stage | First run | Final |
|---|---|---|
| Spectrogram (during the window) | 1.7 s in all, ≤ 33 ms per block | 1.4 s, ≤ 18 ms per block |
| Candidate search | 0.50 s | 0.38–0.41 s |
| LDPC | 2.2–3.7 s (all ~130 candidates, one core) | 0.67–0.80 s (best 60, two cores) |
| Decode finished, after the window start | 17.8–19.2 s | 15.97–16.08 s (≤ 16.5 needed) |
| Early decode (`end_s` = 14) | — | 15.03–15.12 s |

- **The cost is the LDPC.** One `bp_decode()` takes ~9.6 M cycles on the S3
  against ~0.7 M on a desktop x86 (in-order core, scalar FPU). Not a bug: a
  copy without the divisions was *slower*, and the stack's placement
  (internal or PSRAM) made no difference.
- **Best 60 candidates, by sync score:** on 5 captured windows (45 decodes),
  60 of ~130 candidates found all 45; 40 found 44, 20 found 38. LDPC
  iterations matter less (15 lost one). A crowded band will push good
  candidates further down, so the real decoder works best first against a
  deadline instead of a fixed count.
- **Two workers:** the second on core 0 (idle ~90%); `ftx_decode_candidate()`
  only reads the spectrogram, so they share the candidates. Unpacking stays
  on one task (the callsign hash table is not shared).
- **With the I/Q DSP at 96 kHz** (23% of core 1) the decode ends at
  16.34–16.47 s: just inside. Standalone mode stops the I/Q DSP; the early
  decode adds ~1 s of margin.

**Memory:** spectrogram and tables in PSRAM (~0.9 MB in use during a run, with
two 360 KB capture buffers); internal RAM stays at ≥ 14 KB free. Static
arrays land in internal RAM on this build, so large tables must be allocated
from PSRAM: 13 KB of them once left the I2S drivers without DMA memory, and
the converters did not start.

**Pitfalls found (all fixed):**

- ft8_lib's `monitor_process()` keeps ~31 KB on the stack: the decoding task
  has 48 KB (in PSRAM).
- A decode that runs for seconds above the idle task's priority trips the task
  watchdog: the workers sleep one tick every 50 ms of work.
- `GET /coredump` (new) reads the last crash's core dump over Wi-Fi; it is how
  the watchdog crash was found.

**Clock:** NTP syncs ~20 s after boot, within ~50 ms of a PC's clock
(HTTP round trip included); later corrections slew (7 and 21 ms seen). The
15-minute resync is not yet observed: the bridge was re-flashed too often.

**Open:** one lwIP assert (`lwip_unlink_select_cb`, in `httpd`) seen once,
before the fixes above, not since. Watch `/coredump`.

## Phase 1: receive only (2026-11-04)

Branch `feat/ft8-rx`. `main/ft8_rx.c` (the benchmark grown into a receiver):

- **Every window, from boot:** after the first NTP sync it decodes the `/audio`
  source continuously; on by default, `POST /ft8/rx` turns it off (saved).
- **Results:** `GET /ft8/decodes`: the last 4 windows with messages and timings,
  stations heard in 10 minutes (the sender of each message), mean DT.
- **LCD view FT8 RX**, to follow the work: state, UTC and the window dial,
  decodes / stations / mean DT, decodes per window (80 windows), decode time
  against the 1.5 s budget, and the newest messages in turn.
- **Clock drift:** the audio oscillator (±50 ppm, up to ~2.7 s an hour) is
  checked against NTP at each window's end and corrected past 30 ms by
  skipping or padding samples. Measured: 5–7 ms, steady.
- **The benchmark** shares the decoder: a run pauses the receiver after its
  window, which resumes after.

First run (WM8782, I/Q on the PCM1808): 7–9 decodes a window, decode done
1.15–1.25 s after each window's end, nothing dropped, mean DT +0.24 to
+0.32 s, 40 stations in the first 4 minutes. The decoder takes ~7% of core 1
on average; internal RAM 15 KB free.

**More decode time, evaluated (2026-11-04).** In receive-only operation the
decode could run on into the next window (~13 s instead of ~1.5 s). Measured
on the 5 captured windows, on a PC:

| Decoder | Decodes |
|---|---|
| ft8_lib, as on the bridge (best 60, 25 iterations) | 45 |
| ft8_lib, 500 candidates, score ≥ 3, 100 iterations | 46 |
| ft8_lib, 3 passes, decoded signals masked in the spectrogram | 45 |
| ft8mon (the web app's engine), 2 s budget | 57 |
| ft8mon, 8 s budget | 79 |

More time buys nothing with ft8_lib: what it misses is beyond its algorithm.
ft8mon's extra decodes come from time-domain subtraction, OSD and a-priori
decoding; it needs ~2 s of desktop CPU for 57, i.e. tens of seconds on the
S3 (~14× the cycles), plus a port off FFTW. Not now: the bridge decodes what
the web app's ft8_lib engine does, which is enough for automatic QSOs with
decent signals.

**Clock:** the 15-minute NTP resync confirmed (2nd sync at ~905 s uptime,
−7 ms slewed: the crystal's drift over 15 minutes).

**Gate, the first A/B (2026-11-04 evening, 40 m, the web app on the same
`/audio` stream with ft8mon):**

- **The bridge's health while streaming to the web app:** 42 windows in 10
  minutes, 0 samples dropped, internal RAM ≥ 59.7 KB free, decodes done by
  15.22 s.
- **The window of 18:05:30:** the web app 21 messages (6 of them OSD, some
  false), the bridge 3, all three also in the web app's list; none the
  bridge only.
- **The cause:** on 4 more captured windows the bridge and desktop ft8_lib
  decode **exactly** the same (2, 3, 3, 5): the port is faithful. ft8mon
  found 13, 7, 10, 12 (42 against 13). More ft8_lib effort (500 candidates,
  score ≥ 1, 100 iterations) gives 14. On a crowded evening band of weak
  signals ft8_lib decodes about −18 dB and up; ft8mon's subtraction and OSD
  reach much lower.
- **DT:** the same signals read about 0.3 s later in the web app (+0.5)
  than on the bridge (+0.2): the web app's audio arrives over Wi-Fi.
- **SNR:** −9/−11.7, −14/−16.8, −24/−18.1 (bridge/web app): the same scatter
  as the calibration.

**Verdict:** the gate as written (decode counts as the app's **ft8_lib**
engine, mean DT within ±0.5 s) **passes**: the bridge is ft8_lib, decode for
decode, DT +0.2 s. Against ft8mon the bridge hears about a third of the
messages on a busy evening band. Answering replies to its own CQ (usually
the stronger ones) works with that; hearing weak DX does not. A better
decoder on the bridge (an ft8mon port, perhaps a slow pass for windows that
need no answer) is a project of its own.

## Phase 2: transmit by hand (2026-11-04)

Branch `feat/ft8-rx` (on with phase 1). `main/ft8_tx.c`, `POST /ft8/tx`, and a
panel on the `/ft8` page (also added in this phase: the bridge's own FT8 page,
with live messages, stations and charts).

- **Encode and synthesize on the bridge:** ft8_lib's encoder, GFSK as its
  `gen_ft8.c` (BT 2, h 1), 16 kHz into TX slot 3, 0.9 of full scale.
- **Timing:** PTT at the boundary, audio at +0.5 s less the DAC queue's 100 ms;
  measured 5 ms late.
- **Keying is confirmed:** `TX;` until the radio's `TX0` (else dropped), `RX;`
  until `RX0`, an esp_timer un-keys at 13.3 s whatever the task does.
- **All the plan's checks that apply by hand** (safety section): station call
  is the sender, clock and DT, the fence (7.074/21.074 MHz, USB, 200–2900 Hz),
  decodes in 10 minutes on air, nothing else transmitting. Each tested.
- **Self-check:** the receiver decodes the TX loop (PCM1808 right channel) in
  the bridge's own windows; the result carries that decode's DT and Hz. In
  **loop mode** (a hardware routing: the PCM5102A feeds the PCM1808 instead of
  the radio) this checks encoder, level and timing with no RF at all; in
  normal routing the loop input is silent and the check reads "not decoded".
- **Dial control:** `GET`/`POST /ft8/radio` (40 m / 15 m FT8 buttons, any dial,
  USB) on the page, confirmed by the radio's read-back; refused while keyed.
- **No audio, no TX:** a TA report with no audio at the radio (mic peak < 8)
  blocks on-air TX until a dry run shows audio again.

Dry runs (diagnostic mode, no RF), 2026-11-04 on 7.074 MHz: DG1 confirmed,
PTT confirmed, ~12.6 s keyed, RX0 confirmed, DG0 restored; the radio judged
the TX **full power** (TA: mic 62, envelope peak 108, constant envelope,
nothing gated). The TX loop decoded nothing then (normal routing: the loop
input is silent). In loop mode, later the same day: **decoded from the loop
at DT +0.06 s, 1500 Hz**, as sent (and the radio, correctly, reported no
audio: mic 2, gated 100%).

**First on-air transmission (2026-11-04, 15 m, 21.074 MHz, 1500 Hz):**
`CQ PU7FTW HI22`, sent from the /ft8 panel. PTT and RX confirmed by the
radio, audio 2 ms after its target, TA clean (mic 63, envelope peak 111,
constant envelope 97%, gated 2%: within the 3% edge tolerance); the operator's
tuner SWR and power meter nominal. No PSK Reporter spot: 15 m was quiet at
that hour (the bridge decoded nothing there in the same minutes).

**Gate: passed.** The TX side verified, and reception by others: PY3BF
(GG40) decoded the bridge's 10:00 CQ on 15 m at +6 dB (PSK Reporter,
2026-11-04).

## Phase 3: automatic QSOs (2026-11-04)

Branch `feat/ft8-rx`.

- **Sequencer** (`main/ft8_seq.c`, no ESP-IDF): run, pounce, alternate, as
  "What a QSO is" above. Host tests (`firmware/esp32-cat-bridge/test/run.sh`):
  a full QSO each way, the stronger caller chosen, repeats then a drop, a
  station moving on, CQ DX / CQ POTA / my own call / recently worked skipped,
  the CQ pause, alternate's choice. All pass.
- **Glue** (`main/ft8_auto.c`): each receiver window (not the loop windows of
  our own TX) through the sequencer; its answer queued for the next window
  with `ft8_tx_send()` (diagnostic mode held for a dry session); the receiver
  decodes at 14 s while automation runs, so the answer is ready ~0.5 s
  before its window; a transmission may still start up to 1.5 s late, its
  hard stop moving with it but never past 14.8 s.
- **Reports:** the receiver's SNR estimate (`snr_of()` in `ft8_rx.c`): the
  decoded tones' level, from the message re-encoded, against the window's
  median cell, less 29 dB (2500 Hz over 3.125 Hz bins). **Calibrated**
  2026-11-04 on 6 windows of 40 m captured from the receiver (early decode
  on): 6 messages decoded by both the bridge and ft8mon; ft8mon's SNR minus
  the bridge's: mean −0.4 dB, single messages within ±6 dB but one +10 (a
  weak signal, likely cut short by the early decode). The 29 dB stays; a
  bigger sample later. The same windows: 13 bridge decodes, 34 ft8mon.
- **Safety:** off at every boot; runs until stopped (the presence timer was
  built, then dropped by the operator's decision, 2026-11-04); the dial changed
  at the radio stops it; any refused transmission stops it, with the reason;
  dry logs nothing.
- **Log** (`main/qso_log.c`): ADIF records appended in 256-byte slots with
  CRC32, in a `qsolog` partition at 0xC00000 (registered at run time: OTA
  cannot change the table); erased once on first use if it held old data.

Dry run, 2026-11-04 on 15 m (empty band): CQ in the even windows only, the
odd ones left alone; each CQ's audio 3 ms after its target, PTT and RX
confirmed, TA clean; stopped by hand, the radio left diagnostic mode and the
receiver went back to its full-window decode.

**Internal RAM:** ~10–13 KB free with phase 3 and I/Q on. I/Q processing can
now be turned off (`POST /iq-config {"enabled":false}`, applied at boot),
which the standalone station does not need: **73 KB free** without it
(2026-11-04).

**Gate still to run:** one evening of supervised operation on air with
complete, valid ADIF (checked by the web app's ADIF import and TQSL), after
phase 1's and phase 2's gates.

## Phase 4: band schedule (2026-11-04)

Branch `feat/ft8-rx`.

- **When:** `main/band_sched.c` (host-tested): a grid's centre, sunrise and
  sunset by NOAA's formulas (checked against Greenwich on the solstice and
  João Pessoa, inside HI22), 15 m from sunrise + 60 min to sunset − 60 min,
  40 m otherwise; the spans of yesterday, today and tomorrow, for sunsets
  after 00:00 UTC. At HI22 on 2026-11-04: 15 m 05:52–16:15 local.
- **The change** (`change_band()` in `ft8_auto.c`): wait up to 2 min for a QSO
  in progress; dial + USB, read back; the band's last TX level; **TUNE**
  (`ft8_tx_tune()`: MD3, TU1 confirmed, keyed 5 s with a hard stop, RX0
  confirmed, TU0, MD2) unless dry; **TX level** (`ft8_tx_calibrate()`, the
  algorithm of `txLevelAuto.ts`, saved per band); a fresh sequencer (nobody
  worked on the new band); 30 s of listening. Also once at the start.
- **Quiet band:** with the schedule, nothing decoded in 10 minutes means
  listen (not call, not stop) until the band opens or the switch comes.

Dry tests 2026-11-04 on 15 m: the start ran the calibration (−28 → −28 dB),
listened 30 s, sent one CQ, then listened until the next one 10 minutes
later. Forced to night (sunrise + 240 min), it moved to 40 m (dial read
back, calibration −28 → −28 dB, listening) and, set back, returned to 15 m,
with a CQ after each change.

**Not yet tested on air:** the TUNE step (dry sessions skip it: it is RF).

**The first on-air day (2026-11-04, 09:48–17:32 so far), unattended:** about
47 CQs on 15 m then 40 m, every 10 minutes, all keyed and confirmed, none
within 60 s of another (TUNEs included); no reboots; the 16:15 band change
ran on air (dial read back, a wait for the one-per-minute rule, TUNE on 40 m,
TX level, 30 s of listening, then CQ). No QSOs (nobody answered). PY3BF
(GG40) decoded the 10:00 CQ at +6 dB (PSK Reporter). The bridge's own spots
reached PSK Reporter (14 reports under PU7FTW in the first 40 minutes).
Found: the 12-unanswered-CQ pause (for CQ in every window) delayed a CQ by 5
minutes every two hours; fixed for intervals (6259ed7), not flashed during
the session.

**Bigger decode buffers, asked again with the RAM freed (2026-11-04):** no.
On 6 captured 40 m windows ft8_lib finds the same 13 messages from 14 s as
from 15 s (the early decode costs nothing), and more candidates and
iterations did not help before (45 to 46); ft8mon found 34 in the same
windows. The gap is the algorithm (subtraction, OSD), not the buffers.

**From the first on-air session (2026-11-04):** automation stopped itself on
"the received mean DT is beyond 0.5 s" with the clock fine: on a quiet 15 m
(1-2 decodes a window) one station's clock moved the band's mean. Now the
check uses the **median** DT of the last 4 windows' messages, only once 10
are in; and refusals for passing conditions (DT, nothing decoded lately,
something else transmitting, too late) **skip** that transmission instead of
stopping automation; faults (no audio, keying not confirmed, dial, mode)
still stop it.

## Decisions

Made on 2026-11-03:

1. **Remote control:** a reachable control operator and remote stop (the
   presence timer first planned here was dropped, see 8).
2. **Both run and search and pounce.** Fox/Hound stays off for now.
3. **Separate logs first:** the bridge's ADIF stays apart from the web app's
   QSO log until it is validated.
4. **Barefoot for now:** no external PA in the chain. Its control is planned
   (safety section) but not a blocker.
5. **NTP client on the bridge**, resyncing regularly, since there is no RTC.
6. **Bands: 40 m at night, 15 m by day, nothing else.** The uSDX switches its
   LPF from the VFO; the station re-tunes after every band change.
7. **No SWR feedback for now:** there is no hardware for it yet, so the gap is
   accepted (safety section). The firmware leaves room for it (below).

8. **No presence timer** (2026-11-04): automatic QSOs run until stopped.
9. **I/Q processing off** for standalone operation (2026-11-04), to free
   internal RAM.

10. **Run only, CQ every 10 minutes** (2026-11-04): automation calls CQ once
    per interval, listens between, and works who answers; it never answers a
    CQ by itself (this replaces decision 2's "both").

Nothing is open before phase 0.
