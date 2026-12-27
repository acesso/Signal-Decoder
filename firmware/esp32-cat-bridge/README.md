# ESP32 CAT bridge

Wi-Fi bridge between the uSDX BLACK_BRICK's CAT serial port and the
Signal-Decoder web app, replacing the USB-serial cable with a WebSocket over
the home network. Built on ESP-IDF's native runtime (FreeRTOS + esp-idf
components) — **not** the Arduino core.

Target board: **AI-Thinker ESP32-A1S Audio Kit**. This is a WROVER-class
module (8MB PSRAM — GPIO16/17 are internally reserved for it, not even
broken out to the header) with an onboard ES8388 audio codec and an onboard
SD card slot (SDMMC on GPIO2/4/12/13, not used by this firmware). All 7
header GPIOs that are nominally "free" (0, 5, 18, 19, 21, 22, 23) are
claimed: 2 (18, 23) for the CAT UART, 1 (22) for the single status LED, 1
(21) for the codec's onboard PA-enable line, and 2 more (19, 5) for a PA
safety watchdog for an external amplifier (see PA safety watchdog below) —
both real header pins, not the SD card slot. The onboard codec streams
both directions — radio speaker audio out to the browser, browser mic
audio into the radio's mic input — over a second WebSocket (see Audio
bridge below).

An earlier revision of the PA safety watchdog used the SD card slot's
unused GPIO2/GPIO4 (and later GPIO13) pads instead of real header pins —
abandoned after GPIO2 was found to read a permanent false HIGH from the
board's own SD-bus pull-up, and because none of those pins have any
header/pin access anyway (soldering to the SD slot directly was the only
way to reach them). See main/doc/PA_WATCHDOG_DESIGN.md's pin-choice
revision history for the full story. Freeing GPIO19 for the watchdog meant
dropping the second status LED (this board originally had two, one per
audio direction) — see Status LEDs below.

An earlier revision of this firmware targeted a bare ESP32-WROOM-32 board
with a PCD8544 LCD status display — that hardware is no longer in use; the
LCD driver/status-display code and its GPIO16/17 pin assignment were
removed rather than kept disabled. Both are still in git history if a
display ever gets wired up on a future board.

## Architecture

```text
        UART2 (CAT, ASCII, ';'-terminated)         WebSocket (binary, byte-transparent)
Radio  <----------------------------->  ESP32  <----------------------------------->  Browser(s)
                                                                                   (Signal-Decoder
                                                                                     web app)
```

- **`cat_bridge`** owns UART2 exclusively. A dedicated FreeRTOS task reads
  bytes from the radio and hands them to a callback; `cat_bridge_write()`
  sends bytes to the radio from any task. It has no idea a WebSocket exists
  — the protocol (Kenwood TS-480 + the PU7FTW BLACK_BRICK extensions, see
  the [main firmware README](../usdxBLACKBRICK/README.md) and
  `src/lib/cat/useRadioCAT.ts` in the web app) is never parsed here, only
  relayed byte-for-byte, the same way the browser's Web Serial connection
  does today — with one narrow, deliberate exception: it snoops `FA`
  (frequency) and `SM` (S-meter) frames as they pass through, purely to
  track live state for diagnostics (see `GET /status`'s `radio_linked` and
  `radio_last_rx_s`, driven by real traffic FROM the radio, not just commands
  sent to it). The bridge never polls the radio on a timer: the radio reports
  by itself, so `radio_linked` means heard within the last 10 minutes.
- **`ws_server`** runs `esp_http_server` with one WebSocket route (`/cat`)
  on port 80 (the standard HTTP port, so no `:port` suffix is needed to
  reach the control page below or any of the JSON endpoints). Bytes from
  the radio broadcast to every connected client
  (`WS_MAX_CLIENTS` in `bridge_config.h`) via `httpd_ws_send_frame_async()`
  (required since the push originates from the UART reader task, not the
  HTTP worker that owns each socket); bytes from any client forward straight
  to `cat_bridge_write()` — the radio is a single shared resource regardless
  of how many browser tabs are watching, so the last command on the wire
  wins, same as it would with one physical knob and multiple hands.
- **`http_control`** exposes a small REST-ish control surface on the same
  httpd instance: `GET /status` (live Wi-Fi/link/client-count snapshot),
  `GET /info` (firmware version + capability list, so the web app can gate
  UI on "does this bridge support X"), `POST /reset` (reboot), and
  `POST /wifi-config` (change the Wi-Fi network, persisted to NVS, reboots
  to apply).
- **`control_page`** serves a small standalone status/Wi-Fi/restart/audio/CAT
  monitor page at `GET /` (plus `/style.css`, `/app.js`), so the bridge can
  be managed and debugged directly from any browser on the LAN without
  going through the Signal-Decoder web app at all. The page is static
  HTML/CSS/JS (source in `spiffs_data/`) that calls the same `http_control`
  endpoints above plus the `/cat` and `/audio` WebSockets directly — most of
  it is thin display logic, except the audio-quality view (see Audio
  quality visualization above), which does real client-side signal
  analysis (spectrum, rolloff estimate, clip/DC/noise-floor detection) on
  the raw PCM crossing `/audio`. Files are baked into a SPIFFS image at
  build time onto the `storage` partition (see `partitions.csv`) and
  flashed alongside the app. Laid out as two responsive columns (a narrow
  sidebar for the short cards, a wide main column for the CAT monitor's
  log and the audio-quality view) that stack single-column below a 56rem
  breakpoint.
- **`wifi_net`** joins your home Wi-Fi in station mode (credentials via
  `idf.py menuconfig` → "CAT Bridge Config", overridable at runtime via
  `POST /wifi-config` once NVS has a saved value) and advertises the device
  as `usdx-bridge.local` via mDNS (`_cat-bridge._tcp` on port 80) once
  connected, so the web app doesn't need a hardcoded IP. Also exposes
  `wifi_net_scan()` (blocking active scan, deduped by SSID) for
  `GET /wifi-scan`, and an **AP fallback**: if the configured network can't
  be joined after `BRIDGE_WIFI_MAXIMUM_RETRY` tries, it starts broadcasting
  its own access point (`BRIDGE_AP_SSID`/`BRIDGE_AP_PASSWORD` in Kconfig,
  `WIFI_MODE_APSTA`) at the fixed IP `192.168.4.1`, so the control page and
  `POST /wifi-config` are still reachable to fix the settings — join that AP
  directly from a phone/laptop and browse to `http://192.168.4.1/`. STA
  keeps retrying the real network in the background the whole time and the
  fallback AP drops automatically the moment it reconnects.
- **`bridge_settings`** persists user-changeable settings (currently just
  Wi-Fi credentials) to NVS, distinct from the Kconfig-baked compile-time
  defaults — once something's saved here it wins over Kconfig on every
  subsequent boot.
- **`bridge_state`** is a small mutex-guarded struct that the above modules
  write to and `http_control` reads from for `GET /status` — the only
  shared state in the firmware.
- **`audio_monitor`** brings up the onboard ES8388 codec (I2C control + I2S
  audio) and bridges it bidirectionally to `audio_ws`: reads the ADC
  continuously and broadcasts the raw samples to every `/audio` client;
  writes whatever a client sends straight to the DAC.
- **`audio_ws`** is `/audio`'s WebSocket route — the same "byte-transparent,
  no framing beyond the raw payload" philosophy as `/cat`, just carrying
  16-bit PCM samples instead of ASCII CAT commands. See Audio bridge below.
- **`led_status`** drives the board's single status LED via LEDC PWM — see
  the LED legend below for what each state looks like.
- **`pa_watchdog`** guards against the uSDX hanging with the external
  amplifier still keyed — see PA safety watchdog below.

### Status LED

One onboard LED (GPIO22) shows, in priority order (highest wins):

| State            | LED behavior                                                                  |
|------------------|--------------------------------------------------------------------------------|
| PA emergency     | Strobes VERY fast (~100ms) — hardware safety fault, outranks everything below |
| Radio keyed (S3) | A full rainbow, once a second, brightest — any transmission (FT8/FT4, voice, TUNE, dry runs) |
| AP fallback      | Blinks fast (~300ms) — network needs fixing                                   |
| Wi-Fi connecting | Blinks (~400ms) — joining, not stuck yet                                     |
| Normal           | Pulses dim-to-bright-to-dim (2s, floors at ~17% not 0%) — "still alive"       |

With the FPGA's ft8 design 0.31 or later, the Tang Dock's six LEDs
(LED0-LED5; 0.30: LED2-LED5) also show what the bridge does: a wave rolling along them while
the radio is keyed, a dot sweeping fast during a quick decode (FT8 or FT4),
and the same dot slowly during a deep pass that runs on the FPGA's engines.
They are off otherwise. The S3 sets the mode (`fpga_ft8_leds_update`, from
`led_status`).

The 2s pulse is a permanent "still alive" base layer, present whether or
not CAT is linked. This board originally had two status LEDs (GPIO22 +
GPIO19), one per audio direction, with real audio level riding on top of
the pulse as extra brightness — GPIO19 was reclaimed for the PA safety
watchdog's header wiring (see PA safety watchdog below), so audio-level
display was dropped rather than trying to fold two independent levels onto
the one remaining LED.

### Audio bridge

`GET /audio` upgrades to a WebSocket carrying raw 16-bit signed PCM, mono,
`ES8388_SAMPLE_RATE_HZ` (8000 Hz — plenty for SSB voice, ~2.7kHz bandwidth),
in both directions:

- **bridge → browser**: radio speaker audio, read continuously from the
  ES8388 ADC and broadcast to every connected `/audio` client
  (`AUDIO_WS_MAX_CLIENTS` in `bridge_config.h` — deliberately small, each
  open session is real continuous UART/I2S-competing work, unlike `/cat`'s
  near-idle text frames)
- **browser → bridge**: a remote operator's mic, written straight to the
  ES8388 DAC (feeding the radio's mic input through the board's own
  transformer/RC filtering on that physical path)

Deliberately **not real WebRTC** — there is no mature, maintained WebRTC
library for bare ESP-IDF (no ICE/DTLS-SRTP stack), so this reuses the same
WebSocket infrastructure already proven working for `/cat`, at the cost of
somewhat higher latency than true peer-to-peer RTP would have. Acceptable
for voice on a local network; revisit if this ever needs to leave the LAN.

No compression — raw PCM at 8kHz is ~128kbit/s, trivial for Wi-Fi, and
avoids running any codec math on the ESP32 (G.711/Opus were considered and
explicitly not used — see the Known Limitations note on this choice).

**Backpressure**: `/audio`, `/audio-mic-sniff`, and `/iq-data` all
broadcast on a fixed timer (`/audio`/`/audio-mic-sniff` every ~50ms;
`/iq-data` at whatever cadence the configured I/Q sample rate implies —
see "Input mode" below), and all three share the bridge's ONE httpd worker
task with `/cat` and every plain HTTP route (`GET /status`, etc —
`httpd_queue_work()` just posts to that same task's control socket, there's
no separate worker pool or queue depth). Broadcasting unconditionally on
that timer, regardless of whether a client's previous frame has actually
finished sending, was found on real hardware to starve the whole httpd
instance once a Wi-Fi link degraded enough that sends stopped completing in
time: new work kept queuing faster than the one worker could drain it, and
`/status` timed out for as long as the backlog persisted (the device
stayed reachable over plain ICMP the entire time — this was never a Wi-Fi
disconnect, just an httpd task buried in its own backlog). Fixed by
tracking one "send-in-flight" flag per client in `audio_ws.c`,
`audio_sniff.c`, and `audio_iq.c`: a broadcast simply skips a client that's
still waiting on its prior frame instead of queueing another one behind it
— sheds load exactly when the worker is falling behind, and self-heals the
moment sends start completing again. `audio_iq.c` additionally
preallocates one send buffer per client slot at startup instead of
malloc/free-ing a fresh copy per frame like the other two — I/Q's
per-frame byte count can be several times larger (up to ~19.2KB/50ms at
96kHz stereo, vs `/audio`'s mono ~4.8KB/50ms at 48kHz) on a device with a
documented heap-fragmentation history and no PSRAM to fall back on.

### Input mode (audio / I/Q)

The line-in jack can carry two different kinds of signal, selected via
`POST /input-mode` (body `{"mode":"audio"|"iq"}`, reported in `GET
/status`'s `input_mode`, gated on `GET /info`'s `"input_mode_select"`
feature) — additive, not a replacement for the existing mode:

- **`audio`** (the default, and the only mode that existed before this
  feature): already-demodulated SSB/audio, captured mono (one I2S slot —
  see "ADC RX channel" below), broadcast on `/audio` exactly as described
  above.
- **`iq`**: raw wideband in-phase/quadrature, pre-demodulation — I on the
  ADC's left channel, Q on the right (confirmed on real hardware) —
  captured as true stereo (`I2S_SLOT_MODE_STEREO`, both slots kept
  simultaneously) and broadcast on a separate `ws://<device>/iq-data`
  instead, as raw interleaved `int16_t` I/Q pairs (same headerless
  untyped-PCM convention as `/audio` — sample rate discovered out-of-band
  via `GET /status`). Deliberately its own endpoint rather than a mode
  flag on `/audio`, for the same reasons `/audio-mic-sniff` is separate:
  `/audio` is bidirectional (browser mic → radio) and I/Q receive has
  nothing to do with that, and backpressure needs to be independent so a
  wideband I/Q stream can never starve the narrowband audio an operator is
  actively listening to on `/audio`.

Like sample rate, switching input mode **persists to NVS and reboots to
apply** — it reconfigures the I2S RX channel's slot mode and
`esp_codec_dev_open()`'s channel count, both boot-time-only operations in
this firmware (see `audio_monitor_start()`'s `iq_mode` branches), not
something with an established live-reconfig path the way ADC input
selection has.

**Sample rate interaction**: `POST /sample-rate`'s valid values depend on
the currently-selected input mode. `audio` mode keeps the original
8000-48000Hz set; `iq` mode additionally allows **96000 Hz**, this
feature's own chosen default — but 96kHz is a genuinely less-proven rate
on this hardware than the others (see Known Limitations below), not
something assumed to just work; 48kHz stereo I/Q is a legitimate,
already-verified-safe fallback if it doesn't clock cleanly on a given
board. Switching input mode to `audio` while the saved rate is IQ-only
(96kHz) is rejected — change the rate first, so the bridge never boots
into an unsupported audio+96kHz combination.

**ADC RX channel and I/Q**: the existing "ADC RX channel" Left/Right
control (`POST /rx-slot`) picks which single I2S slot `audio` mode keeps —
a jack's tip signal can land on either ADC channel depending on board
wiring. In `iq` mode this axis doesn't apply (I/Q needs both channels
simultaneously, not a choice between them) — the control page's Left/Right
buttons show both active and become non-interactive while `iq` mode is
selected, reflecting what the firmware is actually doing rather than
implying there's a live per-channel toggle for I/Q capture.

**Control-page I/Q spectrum view**: a dedicated "I/Q spectrum" card
connects to `/iq-data` and renders a full complex-FFT
bar-spectrum/waterfall — deliberately NOT the browser's built-in
`AnalyserNode` used everywhere else on this page, since that only computes
a real-valued FFT and can't represent I/Q's genuinely distinct positive
and negative frequency content (a real FFT's negative half is just a
mirror of its positive half; a complex FFT's two halves are actually
different signals — e.g. telling a wanted signal above the LO apart from
an image/interferer below it). Plain radix-2 iterative FFT in `app.js`, no
library. 0Hz sits at the center (fftshift'd), negative frequencies to the
left, positive to the right; a "Zoom (around center)" slider crops
symmetrically around 0Hz instead of from an edge, since there's no single
"passband start" the way demodulated audio has. Only produces data while
Input mode is `iq` — the card is otherwise idle (`/iq-data` accepts the
connection either way, per the "registered unconditionally" reasoning in
`audio_monitor_start()`, but nothing is ever broadcast to it outside I/Q
mode).

### Mic → radio sniffer

`/audio`'s browser→bridge direction (mic audio written straight to the
ES8388 DAC, feeding the radio's mic input) has no return signal at all —
once sent, there's no way to confirm the audio actually reached the radio,
or what it sounded like once it got there. `GET /audio-mic-sniff` upgrades
to a **read-only** WebSocket broadcasting a copy of the exact samples just
written to the DAC (`audio_sniff.c`/`.h`), so an operator debugging their
own transmitted signal has something to actually look at and listen to.

Deliberately a fully separate endpoint from `/audio` rather than echoing
through it: mixing a sniffed copy into `/audio`'s existing radio-speaker
broadcast would make a listener unable to tell "this is what I just sent"
apart from "this is what the radio is doing", and would add load/risk to
a path (`/audio`) that's already had real reliability problems (see
`audio_ws.c`'s zombie-client eviction history) for a debug feature that
doesn't need to share it. Server → client only — closing or stalling a
sniffer client can never affect the real mic-to-radio write it mirrors.

On the standalone control page, "Start Sniffing" (with a "Play through
speakers" option) replaces what used to be a "Send Mic to Radio" button —
that button let the operator send their own computer's mic to the radio
from this page, which had no real use case once the actual mic-send path
lives in the Signal-Decoder web app itself; the sniffer is what's
actually useful here, since it's the only way to inspect signal already
in flight from that app. The sniffer feeds the same bar
spectrum/waterfall/oscilloscope/stats quality view described below.

### Audio quality visualization (browser-side)

The interface board has manual RC filter trimpots for both audio
directions (radio → browser and browser → radio) — tuned by eye, not by
ear, since "does this sound right" isn't reliable enough for that
adjustment. The standalone control page's Audio card renders this
analysis, driven entirely client-side from an `AnalyserNode` tapped onto
the existing playback graph (radio → browser) and onto the mic → radio
sniffer's own playback graph (see "Mic → radio sniffer" below) — **zero
firmware involvement** beyond the sniffer's own read-only tap, this is
pure browser-side processing of raw PCM already crossing `/audio` and
`/audio-mic-sniff`. Always rendered (no show/hide toggle — the per-frame
canvas work is cheap enough at this size not to bother hiding), and
merged into the same card as the Listen/Sniff controls and level meters
rather than a separate section, since operating the bridge and checking
audio quality are the same task. Deliberately more than a bare VU meter,
since a trimpot problem can be easy to miss just eyeballing a
constantly-moving trace:

- **Bar spectrum** — the filter's passband shape/cutoff slope/ripple
  directly, updating live as a trimpot turns. Axis-labeled (Hz across the
  bottom, dBFS up the side) and tuned for actual movement at typical
  signal levels — `smoothingTimeConstant` 0.4 (not the default 0.8, which
  reads as almost static) and a -90dBFS…-10dBFS range (not the default
  -100…-30, which clipped most real signal into a narrow low band). A
  **Max freq** slider (500Hz–4kHz, default 4kHz) crops both the bar
  spectrum and waterfall's frequency axis to whatever span the operator's
  actual signal occupies — the radio's own passband tops out well below
  the full 0–Nyquist span these views default to, and cropping in gives a
  bigger, more legible view of just that range.
- **Estimated rolloff marker** — a blue dashed **horizontal** line +
  Hz readout at the amplitude the spectrum drops to roughly half its peak
  magnitude (a simple, robust ~-6dB-relative-to-peak threshold, not a
  true -3dB reconstruction — 8-bit log-mapped analyser data doesn't have
  the resolution for that level of precision, and this is plenty to watch
  move as you tune). Drawn at that half-peak amplitude's position on the
  dB axis, not at a frequency position, so it reads directly against the
  bar spectrum's side axis.
- **Waterfall** — scrolling spectrum history via a simple canvas-2D
  scrolling column (this page has no bundler/GPU component), so an
  intermittent issue is visible over time, not just the current instant.
  Axis-labeled in Hz (respects the same Max freq slider as the bar
  spectrum); a **Contrast** slider (gamma 0.2–3, default 1.2) controls
  how aggressively faint signal is boosted into visible color.
- **Oscilloscope** — a spectrum alone can't show clipping (it looks like
  broadband harmonic energy in the frequency domain); the time-domain
  trace shows the actual flat-topped waveform directly. Axis-labeled in
  ms (time) and %FS (amplitude).
- **Clip events** — a bold flash + ring around the channel the instant a
  sample crosses ~98% of full-scale, plus a rolling "N clips in the last
  10s" counter — a trimpot set too hot clips only intermittently, easy to
  miss on a 60fps scope trace but obvious as an accumulating count.
- **DC offset** — a misadjusted analog stage can bias the signal off
  zero, eating into headroom before anything even looks "loud"; flagged
  once it's large enough to matter (≥3% of full-scale).
- **Noise floor** — rolling minimum spectrum energy over the last few
  seconds, so "is this trimpot position noisier" has a number instead of
  just a vibe.

"Listen to Radio" (`/audio`) and "Start Sniffing" (`/audio-mic-sniff`) are
independent — either can be toggled without the other already running,
and each has its own WebSocket/AudioContext (see "Mic → radio sniffer"
below for why the sniffer deliberately isn't folded into `/audio`).

The Signal-Decoder web app has its own separate, unrelated
`AudioQualityPanel.tsx` implementing the same kind of analysis for its own
Bridge panel — the two are intentionally independent UIs (this page lives
on the ESP32 itself for zero-install LAN access; the web app is the full
decoder application), not something this section's fixes apply to.

All of this runs in the browser specifically because it has real CPU/GPU
budget to spend that the ESP32 doesn't — deliberately not attempted in
firmware.

### CAT baud rate

The uSDX firmware's `CAT_BAUD` menu setting (9600/19200/38400/57600) is
**local-menu-only on the radio** — there is no CAT command that reports or
changes it, so the bridge has no way to detect a change automatically.
Changing it on the radio breaks the UART link immediately (garbled bytes,
no announcement frame possible), so the bridge's own baud has to be updated
by hand to match:

- `POST /cat-baud` (body `{"baud":38400}`) applies the new rate immediately
  via `cat_bridge_set_baud()` — no reboot, unlike `/wifi-config` — and
  persists it to NVS (`bridge_settings.c`) so a later reboot doesn't revert
  to a stale value that no longer matches the radio.
- The standalone control page's CAT monitor card (see below) has this as a
  dropdown + Apply button. The web app's Bridge panel has the same control,
  gated on `GET /info`'s `"cat_baud"` feature.

### CAT monitor (control page)

The standalone control page's CAT monitor card connects to the same `/cat`
WebSocket the Signal-Decoder web app uses — a plain observer (plus an
optional manual send box), not a separate protocol or firmware endpoint.
Frames are split client-side on `;` and logged with a direction tag:
**◀ RADIO** (green) from the radio, **▶ BRIDGE** (amber) sent from this bridge page,
**▶ APP** (violet) sent by another client such as the web app. The bridge
tells the last two apart by WebSocket frame type (0.8.0, feature
`cat_echo_text`): radio bytes are BINARY, another client's forwarded
command is TEXT — the web app only reads BINARY, so it no longer mistakes
other clients' commands for radio replies. Command prefixes are coloured
apart from their payload. Client-side only: the firmware doesn't buffer or
replay history, so the log starts empty on every page load.

- **Filter** — chips hide whole command families (`SM` hidden by default:
  the radio pushes S-meter telemetry several times a second; also `TX/RX`
  echoes, `AI`, `FA`, `IF`), plus a show-only/hide text filter. The page
  keeps the last 600 frames, so a filter change re-renders history, and an
  "N hidden" counter says what's suppressed.
- **Quick commands** — "Query radio" sends one `CL;`, which the radio
  answers with every read-only query it supports, and turns the list into
  chips (remembered in the browser; older radio firmware without `CL` is
  probed command by command instead). Chips are command-building shortcuts:
  a click inserts the command at the cursor, so several can be chained into
  one batch or edited into a SET, then sent with Send. Read-only only:
  never `TX;`, `SR;`/`SR2;` or any SET. "Clear log" sits next to the filter;
  ✕ clears the command line.
- **TX audio diagnostic** — the radio (firmware `TX_DIAG`) pushes
  `TA<mic>,<env>,<clip%>,<avg>,<gated%>;` after every SSB transmission; the
  page evaluates it into a panel (share with the carrier gated off, share
  at the power ceiling, average drive, peaks, verdict). Evaluated in the browser only —
  the bridge firmware never parses it.

### Diagnostic mode and live audio test (control page)

A dedicated **Diagnostic — live audio test** card (above the TX cache) carries a **Diag mode** chip mirroring the radio's `DG`
flag (one `DG;` query on connect, then the radio's own pushes) and a banner
while it's on. **Start live test** is refused unless the radio has confirmed
`DG1`: it checks LSB/USB, starts the bridge test tone (frequency/level
adjustable live), keys a dry TX and shows, every ~0.5 s, the bridge DAC level
(from the mic sniffer — what the bridge sends) next to what the radio's mic
ADC received (`TA` windows: mic mV, drive % of the PA ceiling, share at the
ceiling, share gated off). Every window of the run is plotted on three small
charts sharing one time axis — % (drive / at ceiling / gated off, with end
labels), mic mV (with a dashed full-power reference derived from the radio's
TX drive) and bridge DAC dBFS — never a dual axis; a crosshair reads all three
at once, and a data table lists every window. The graph holds the current run
only: Start clears it, Stop keeps it until the next Start. Stop (or closing the tab)
sends `RX;` and stops the tone. Play/Auto-PTT are locked meanwhile. Nothing
is transmitted: in diagnostic mode the radio never drives the PA, the TX
clock or the external amp.

### TX cache playback (control page)

The TX cache card sits above the CAT monitor. **▶ Play** runs a staged slot
through `POST /tx-play`, i.e. out of the DAC into the radio's mic input —
never on air by itself (the uSDX has no VOX). **Auto-PTT** keys the radio
around it the way the web app does: checks `MD;` is LSB/USB (TX in CW with
CW Tune ON would send the tune carrier instead), `TX;`, pre-key, play,
wait for `/tx-status` to report the end (a countdown shows the time left), post-key, `RX;` — **■ Stop** and
any error always send `RX;`. **Monitor in browser** listens through the mic
sniffer (`/audio-mic-sniff` taps the same DAC write), so what you hear is
exactly what the radio was fed.

The bridge's own FT8/FT4 messages (the S3's transmitter, `/ft8`) use the same
four slots, held encoded: the tones and the audio Hz, the samples made as the
slot plays, so all four fit in PSRAM (16 kHz FT8 samples would take 404 KB a
slot). Each reply in the answer queue gets a slot as soon as it is queued (and
again at a new TX Hz); its turn plays it from there. A new message takes an
empty slot first, then the one sent longest ago, then (a transmission, or over
a reply staged 5 minutes ago) a staged one; never the one playing or the next
one, which uploads and **Clear** refuse too. Each slot shows a stripe in the
colour of the track it goes out on, an FT8/FT4 tag, the track's title and
its state: next, playing, sent (×N) or staged. `GET /tx-status` adds
`encoded`, `track` and `plays` per slot and `next_slot`.

### PA safety watchdog

Guards against the uSDX hanging with the external **miniPA70** amplifier's
PTT still asserted. Full design rationale, alternatives considered, and
sources in `main/doc/PA_WATCHDOG_DESIGN.md` — summary:

- **`PA_SENSE_PIN` (GPIO19, input)** reads a signal the *user's own
  interface board* derives from the miniPA70's actual energized 12V leg
  (after their own level-shifting down to safe logic) — not the uSDX's
  PA-send command line. The miniPA70 itself is a bare, undocumented kit
  amp (two-pin PTT-in via a PNP-driven relay) with no feedback of its own,
  so this is the only signal that proves the PA hardware is truly on,
  independent of whether the uSDX's command line or the interface board's
  own level-shifting are behaving correctly — that independence is the
  entire point of a watchdog.
- **`PA_EMERGENCY_PIN` (GPIO5, output)** is a permissive line in series
  with the uSDX's PA-send path on the interface board: HIGH (idle) lets
  the radio's own signal control the PA normally; pulled LOW once
  `PA_MAX_ON_SECONDS` (default 300s — a placeholder, tune to the longest
  realistic legitimate transmission for this station) of continuous
  `PA_SENSE_PIN` HIGH has elapsed, forcing the PA off regardless of what
  the radio is doing.
- **Latches.** Once tripped, `PA_EMERGENCY_PIN` stays LOW even after
  `PA_SENSE_PIN` drops back to LOW on its own — only
  `POST /pa-emergency-clear` (or the control page's / web app's Clear
  button) restores it. Deliberately no auto-recovery: a real hardware
  fault should require a human to notice and clear it, not silently flap
  the PA back on the moment the sense signal looks okay again.
- Debounced in software (3 consecutive 100ms polls agreeing before a level
  change is believed) — a raw digital input crossing a relay/PA switching
  event is exactly the kind of line that can glitch for a poll or two.
- GPIO19/GPIO5 are real header pins, not the SD card slot — GPIO19 was
  freed by dropping the second status LED (see Status LED above), GPIO5
  was the one header GPIO left genuinely unclaimed. An earlier revision
  used the SD card slot's GPIO2/GPIO4 (and later GPIO13) pads instead —
  abandoned after GPIO2 was found to read a permanent false HIGH from the
  board's own SD-bus pull-up, and because none of those pins have any
  clean header/pin access anyway. See `main/doc/PA_WATCHDOG_DESIGN.md`'s
  pin-choice revision history for the full story. Deliberately NOT GPIO12
  (the MTDI strapping pin — risky to drive externally at boot).
- **Not yet electrically verified against real hardware** — needs a
  continuity/multimeter check confirming GPIO19/GPIO5 read/drive as
  expected with nothing else wired to the header (the exact check that
  caught GPIO2's false-HIGH pull-up in the earlier revision) and
  confirmation of the interface board's actual output logic levels before
  trusting this on a live PA, same caution already applied to
  `ES8388_PA_REVERTED` elsewhere in this firmware.

### Core placement

Two-core split along "what this bridge fundamentally does" lines — full
reasoning in `bridge_config.h`'s Task placement comment:

- **Core 0 — Wi-Fi/network/control.** ESP-IDF's Wi-Fi driver task defaults
  here (`CONFIG_ESP_WIFI_TASK_PINNED_TO_CORE_0`); lwIP's TCPIP task is
  explicitly pinned too (`CONFIG_LWIP_TCPIP_TASK_AFFINITY_CPU0=y`, see
  `sdkconfig.defaults`) rather than left at "no affinity". The httpd
  worker task is explicitly pinned here as well (`ws_server.c`'s
  `config.core_id = 0`) — it's what actually sends every `/cat` and
  `/audio` broadcast frame (queued via `httpd_queue_work` from the core-1
  tasks below), so leaving it unpinned could let it drift onto core 1 and
  contend directly with the tasks core-1 isolation exists to protect.
  `led_status` (purely cosmetic, no timing requirement) is left unpinned,
  which in practice means it shares core 0.
- **Core 1 — the relay itself.** CAT UART reader (`CAT_BRIDGE_TASK_CORE`),
  the audio codec I/O (`AUDIO_MONITOR_TASK_CORE`), and the PA watchdog's
  polling (`PA_WATCHDOG_TASK_CORE`) — all pinned here, all in
  `bridge_config.h`, so none of the bridge's real-time relay work is ever
  contended by Wi-Fi/network activity. Priority order (highest wins): CAT
  UART (protocol correctness — a dropped/garbled CAT byte breaks the whole
  session) > PA watchdog (safety-critical timing, but genuinely light —
  one GPIO read per 100ms) > audio (a dropped buffer is a barely
  perceptible glitch, most tolerant of the three). All three block with a
  timeout under the hood (`uart_read_bytes`' own 20ms timeout,
  `esp_codec_dev`'s DMA-backed I2S, GPIO polling's `vTaskDelay`) rather
  than busy-waiting, so this is normal FreeRTOS preemption between real
  tasks sharing a core, not a starvation risk.

## Wiring (see `main/bridge_config.h` to change)

| Signal       | ESP32 GPIO | Notes                                             |
|--------------|------------|---------------------------------------------------|
| CAT UART TX  | GPIO18     | to radio's CAT RX                                 |
| CAT UART RX  | GPIO23     | to radio's CAT TX                                 |
| CAT ground   | —          | common ground with the radio, required            |
| PA Sense in  | GPIO19     | from the interface board's PA-energized feedback  |
| PA Emergency | GPIO5      | to the interface board's PA-send permissive input |

All 7 of the header's nominally-free GPIOs (0, 5, 18, 19, 21, 22, 23) are
now claimed. GPIO18/23 were picked for CAT deliberately over the
alternatives: GPIO0 is a boot-strap pin (risky to also drive from an
external UART, though it's also the codec's MCLK — see below, both uses
are internal to the board, not exposed on the header, so no conflict),
GPIO21 drives the onboard PA-enable, GPIO22 drives the status LED, and
GPIO5/19 are claimed by the PA watchdog below — no advantage to picking
any of them instead. This leaves UART0 (GPIO1/3, wired to the board's own
USB-serial chip on its "UART" micro-USB port) completely free for
flashing/`ESP_LOG` output the whole time the CAT cable is connected.

GPIO19/GPIO5 (PA Sense/PA Emergency — see PA safety watchdog above) are
real header pins: GPIO19 was freed by dropping the second status LED,
GPIO5 was the one header GPIO left genuinely unclaimed. **Not yet
electrically verified** — check that both read/drive as expected with
nothing else wired to the header, and confirm the interface board's
actual output levels, before wiring these up on real hardware.

Everything below this point is **onboard, not header wiring** — nothing to
physically connect, listed here only because it's not obvious from the
schematic which pins the firmware actually uses:

| Signal          | ESP32 GPIO | Notes                                                   |
|-----------------|------------|----------------------------------------------------------|
| Status LED      | GPIO22     | see Status LED above                                    |
| Codec I2C SDA   | GPIO33     | ES8388 control                                          |
| Codec I2C SCL   | GPIO32     | ES8388 control                                          |
| Codec PA enable | GPIO21     | amplifier power, polarity unconfirmed — see limitations |
| Codec I2S MCLK  | GPIO0      | shares the boot-strap pin, internal-only use            |
| Codec I2S BCLK  | GPIO27     |                                                          |
| Codec I2S WS    | GPIO25     |                                                          |
| Codec I2S DOUT  | GPIO26     | ESP32 → codec DAC                                       |
| Codec I2S DIN   | GPIO35     | codec ADC → ESP32                                       |

The board has **two micro-USB ports** — one labeled power, one labeled
UART. Flash and monitor over the UART port; the power port is for
supplying current only (relevant if the radio/USB host can't supply enough
through the UART port alone).

## Build / flash

Requires the ESP-IDF toolchain (v5.x), installed separately — not present
in this repo. See Espressif's [Get Started
guide](https://docs.espressif.com/projects/esp-idf/en/stable/esp32/get-started/)
if you don't have it set up (`install.sh` + `export.sh` from an `esp-idf`
checkout, or the VS Code/CLion extension).

```bash
cd firmware/esp32-cat-bridge
idf.py set-target esp32
idf.py menuconfig     # set Wi-Fi SSID/password under "CAT Bridge Config"
                       # (CAT UART baud default is also here — match the
                       # radio's CAT menu setting)
idf.py build
idf.py -p /dev/ttyUSB0 flash monitor   # adjust the port — the A1S's "UART"
                                        # micro-USB port, typically a
                                        # CP2102 (Silicon Labs) adapter
```

`sdkconfig` (generated by the above, containing your Wi-Fi password) and
`build/` are gitignored — never commit `sdkconfig`.

### Two boards, one firmware

The board is chosen by the target chip (`CONFIG_BRIDGE_BOARD_*` in
`main/Kconfig.projbuild` follows it). Each board builds in its own directory
with its own config, so both can sit side by side:

| Board | Build | Defaults | Partitions |
|---|---|---|---|
| AI-Thinker ESP32-A1S (ES8388) | `idf.py set-target esp32` then `idf.py build` (`build/`, `sdkconfig`) | `sdkconfig.defaults` + `sdkconfig.defaults.esp32` | `partitions.csv` (4 MB) |
| ESP32-S3-N16R8 (WM8782 / PCM1808 / PCM5102) | `idf.py -B build-s3 -D SDKCONFIG=sdkconfig.s3 set-target esp32s3`, then the same `-B`/`-D` with `build` / `flash` | `sdkconfig.defaults` + `sdkconfig.defaults.esp32s3` | `partitions_s3.csv` (16 MB) |

The S3 board is being brought up in stages (`main/doc/S3_PORT_PLAN.md`):
- **Today:** Wi-Fi, CAT, the PA watchdog, OTA and the RGB status LED. The colours are green = alive, blue = connecting, amber = AP fallback, red = PA emergency.
- **No audio yet:** `main/audio_monitor_s3.c` stands in until the converters are wired.
- **Its own name:** mDNS `usdx-bridge-s3.local`, so both bridges can run at once.
- **GET /info** reports `"board"` (`a1s` or `s3`), and its feature list shows only what that board has.
- **Flash:** the S3's XMC XM25QH128A needs `bootloader_components/xmc_a_flash` to boot under ESP-IDF 5.3.2.
- **Console:** logs and flashing use the S3's native USB port (`/dev/ttyACM*`); no button presses needed.
- **Wi-Fi credentials** saved with `POST /wifi-config` live in NVS, not in `sdkconfig`. A fresh S3 needs them set once: through its fallback access point, or in `sdkconfig.s3`.

#### S3: I/Q streams computed on the bridge

Raw 96 kHz I/Q is about 375 KB/s per listener, too much for Wi-Fi. The S3 sends two light streams instead (`main/iq_dsp.h` has the frame formats):

| Endpoint | What | Rate |
|---|---|---|
| `ws://<bridge>/iq-spectrum` | 4096-bin 8-bit spectrum rows over ±48 kHz | ~12 rows/s, ~47 KB/s |
| `ws://<bridge>/iq-passband` | The passband shifted to `center_hz` and decimated to 6/12/24 kHz complex int16. One per client, two clients at most: a client sets its own centre, rate and gain with a text message on its socket (`{"center_hz":N,"pb_rate":R,"pb_gain_db":G}`), so two `/band` pages listen to two signals; until then it follows `/iq-config` | 20 frames/s, ~47 KB/s at 12 kHz |
| `GET`/`POST /iq-config` | `center_hz`, `pb_rate`, `pb_gain_db` (for the passbands that set none of their own), FFT size, row rate, dB scale, `iq_correction` (none/swap/negateI/negateQ; saved), `dc_removal`, `source` (saved); `GET` lists the passbands in use (`passbands`) | — |

- **Web app:** it detects this from `/info` (`iq_spectrum` + `iq_passband`). It then reads these two streams, sends its passband centre, I/Q correction and DC removal to the bridge, and demodulates at 0 Hz. Imbalance correction isn't available in this mode. Any other bridge keeps the raw `/iq-data` path.
- **Test signal:** until the WM8782 is wired, `"source":"test"` feeds a synthetic signal: tones at +5000 Hz (−20 dBFS), −12000 Hz (−40 dBFS) and +20300 Hz (−60 dBFS).


**Turning I/Q processing off** (`POST /iq-config {"enabled":false}`, or the switch on the `/ft8` page) is saved and applied by a restart: none of its buffers, filter or tasks start, which frees about 60 KB of internal RAM (13.5 KB free with it, 73 KB without, measured 2026-11-04 with the FT8 receiver and transmitter running). The I/Q streams stay silent and the LCD's spectrum view says I/Q OFF. For the standalone FT8 station, which does not use it. `GET /iq-config` reports `enabled`.
#### S3: status LCD (0.13.0)

A Nokia 5110 module (PCD8544, 84 × 48) on the board edge beside J3 (`hardware/bridge-s3/wiring.md` section 11): SPI2 at 4 MHz, LED 43, CLK 44, DIN 1, D/C 2, RST 42, CE 41. `main/status_display.c` redraws it 5 times a second on core 0; `main/lcd_gfx.c` has the fonts, shapes and pixel icons.

- **Views:** radio (frequency, mode, RX/TX, S-meter), spectrum (from the bridge's own I/Q FFT), levels (peak meters on the WM8782, PCM1808 and PCM5102A), TX (slots, playback, DAC level, last TX report), system (CPU per core, RAM, PSRAM, temperature, uptime), network (RSSI history, clients, IP, CAT traffic) and FT8 RX (the bridge's own FT8 receiver, below). One shows at a time, picked on the control page or auto-cycled.
- **While transmitting:** the glass switches to the TX view (or a client view registered with `focus_on_tx`) at key-down and goes back to the previous view 2 s after key-up, unless another view was picked meanwhile. Auto-cycle pauses meanwhile.
- **Overlays:** PA emergency, Wi-Fi setup (AP fallback), firmware or page upload progress, TUNE while the radio is keyed in CW (the web app's TUNE carrier: band, frequency, seconds on; "TUNE DRY" in diagnostic mode), and Last TX for 6 s after key-up (the radio's `TA` report, judged like the web app's chip).
- **Memory:** the radio and DSP come first. `iq_dsp_start()` builds its passband FIR before the converters and the LCD start (`/iq-config` reports `fir_memory`). The LCD starts last, and its stack and frame buffers sit in PSRAM, so it takes about 1.5 KB of internal RAM.
- **Radio data:** the mode, PTT, drive, diag mode and `TA` report come from the CAT frames passing through (`cat_bridge_set_frame_observer`); the bridge sends nothing new to the radio.

- **Client views:** up to 4 more views drawn by the web app or any other tool (`doc/plans/lcd-client-views/PLAN.md`). The client sends the picture under the title bar; the bridge adds the title bar, the page dots, the slide and the overlays. A client view follows the built-in ones in the page order and in auto-cycle. With no new picture for 10 s it leaves the list, and the glass goes back to the built-in view it showed. `focus_on_tx` asks for the glass while the radio is keyed, instead of the TX view.

| Endpoint | What |
|---|---|
| `GET`/`POST /display` | `view`, `cycle`, `dwell_s` (2–60), `contrast` (Vop 0–127), `bias` (0–7), `backlight` (0–100), `invert`; `{"next":true}` steps once. Saved. `view` may also be a live client view's id: shown, not saved. `GET` lists `client_views` |
| `GET /display/frame` | The 504 bytes on the glass right now (PCD8544 layout); `X-Display-View` names the view |
| `ws://<bridge>/display-ws` | Live feed, up to 4 clients. Bridge → client: the frame (BINARY, 504 bytes) when it changes; `{"showing":…,"client_views":[…]}` (TEXT) when the view or the list changes. Client → bridge: `{"register":"<id>","title":"…","focus_on_tx":true}` → `{"slot":N}`; then BINARY `[slot][420 bytes]`; also `{"unregister":"<id>"}`, `{"show":"<view>"}`. Closing the socket removes its views. The control page's preview uses it |
| `POST /display/client?id=<id>&title=<title>&focus_on_tx=1` | A client view's picture (420 bytes) without WebSocket; registers it on first use. `503` when all 4 slots are taken |
| `POST /display/event` | An announcement drawn by the bridge over any view, in its overlay panel: `{"title":"QSO 12!","lines":["LU1ABC","GF05 AR","S-14 R-08"],"icon":"trophy","seconds":10}`. Up to 3 lines (the first large when it fits), 1–60 s (8 by default), queued 4 deep (`503` when full). `icon` names a built-in or library icon; `icon_rows` (up to 11 × 11 strings of `.`/`#`) is the client's own static one instead. Also as `{"event":{…}}` over `/display-ws` |
| `GET /display/icons` | The icon names: `builtin`, and the animated `library` read from `spiffs_data/lcd_icons.txt` at boot and after a page upload. `?rows=1` adds each icon's pixels (`rows`, frame after frame), which the control page's Display section uses to show them all |
| `/display-ws` overlay | BINARY `[255][420 bytes]`: a client's own picture over any view, inside the overlay panel (x 1–82, y 10–46, corner radius 3), while frames come and 1.5 s after. The web app's "QSO n!" announcement uses it |

**The icon library:** `spiffs_data/lcd_icons.txt`, on the storage partition with the control page, read into PSRAM: 21 animated 9 × 9 icons (rocket, trophy, bell, mail, check, cross, globe, wifi, signal, sun, moon, rain, fire, sparkle, coffee, clock, battery, pulse, flag, ghost, qso). An icon is a line `<name> <width> <height> <frames>`, then its rows frame after frame, `#` lit; up to 11 × 11, 8 frames, 48 icons. Adding one needs only a page upload.

**A client view's picture:** rows 8–47 of the frame, 420 bytes in the controller's layout (5 banks of 84 column bytes, bit 0 at the top). Row 8 is drawn over by the title bar, so the client's own drawing starts at row 9. Ids are 1–23 of `a-z 0-9 - _`; registering an id already in use takes it over (a reloaded page replaces its view). Titles are drawn in the tiny font: capitals, digits, space and `- . : / + %`.

The module on this board ignores the contrast command (its contrast is fixed in hardware; checked with raw commands on 2026-10-28), so the page has no contrast controls. The firmware still sends `contrast`/`bias` at start-up, as a genuine PCD8544 expects.

#### S3: clock (NTP, 0.14.0)

The bridge has no RTC chip, so it takes its time from NTP (`main/time_sync.c`): it asks at start-up and every 15 minutes. The first answer after boot sets the clock; later ones are slewed in (`adjtime`, about 1 ms per 64 ms), so the clock never jumps. Standalone FT8 (`doc/plans/standalone-ft8/PLAN.md`) will need it synced within the last hour to transmit. The control page's Status card shows the clock, the last sync and the server, with a button to change the server.

| Endpoint | What |
|---|---|
| `GET /time` | `synced`, `ok` (synced within the last hour), `now_ms` (UTC), `server`, `last_sync_age_s`, `last_offset_ms` (NTP time minus the clock at the last sync), `last_stepped` (that sync set the clock), `slewing_ms` (correction still being applied), `syncs`, `interval_s`, `max_age_s` |
| `POST /time` | `{"server":"a.st1.ntp.br"}`: a host name or IPv4 address, saved. `""` restores `pool.ntp.org`. `{"utc_offset_min":-180}`: local time for the times the bridge shows (the LCD), saved; the clock and the API stay UTC |

#### S3: FT8 receiver (0.14.0)

Phases 0 and 1 of standalone FT8 (`doc/plans/standalone-ft8/PLAN.md`, results there): ft8_lib (`lib/ft8_lib`, built `-O2`, its allocations in PSRAM through `main/ft8_psram.h`) decoding on the bridge, every window, with no computer. `main/ft8_rx.c` takes the `/audio` source (`/audio-source`: PCM1808 or WM8782), builds the spectrogram block by block as the audio arrives, aligned to the NTP clock, then decodes the best 60 candidates on two workers (core 1, and a helper on core 0): done about 1.2 s after each window ends. The audio clock's drift against NTP is measured every window and corrected (skipped or padded samples) past 30 ms. It waits for NTP after boot.

**The FT8 RX view** on the LCD: the state (RX, DEC while decoding, NTP?, NO AUDIO, BENCH, OFF), local time (`utc_offset_min`) and the window as a filling dial; the newest window's decodes, the stations heard in 10 minutes, the mean DT (less the nominal 0.5 s); a graph of the decodes in each window, newest on the right (about 18 minutes), with its scale on the left (the peak, and 0); how long after the window's end the decode finished, against the 1.5 s budget (the tick; the bar blinks past it) and the window count; then the newest window's messages in turn.

| Endpoint | What |
|---|---|
| `GET /ft8` | **The receiver's page**, from the storage partition (`spiffs_data/ft8.html`, `ft8.js`, `ftmap.js`, `geo.js`): live messages (CQs, calls to your call, sign-offs in their own colours; a filter and CQ only), stations heard in 10 minutes with their grids, the quick decode, the deep pass and the total decode time as tiles, and charts of the last 80 windows (decodes and candidates, decode time as the quick decode with the deep pass on top against the 1.5 s budget, mean DT), with each window's figures on hover. A world map and contact cards (see below). Times in the browser's time zone; a button sets the LCD's to the same. Linked from the control page |
| `GET /ft8/decodes` | `on`, `state`, `clock_ok`, `windows`, `stations_10min`, `mean_dt`, `recent`: the last 4 windows, newest first, each with its timings, `dropped` samples, `drift_ms` and `messages` (`dt`, `hz`, `score`, `text`); and `history`: the last 80 windows, oldest first, as `[utc, decoded, candidates, used, after_ms, dt_ms, drift_ms]` |
| `POST /ft8/rx` | `{"on":true\|false}`, saved; on by default |

**With bridge v3's FPGA** (design 0.5 and later, `doc/plans/bridge-v3/DESIGN.md`, "FT8 channel"), the receiver can take its spectrogram from the FPGA instead of computing it, and decode each window from the FPGA channel's samples with `main/ft8_deep.c` (WSJT-X's demodulation, OSD, the expected messages of the last window's QSOs, subtraction and a second pass; twice stock ft8_lib's decodes on 40 m, 91 % of `jt9 -d 3`'s and some it cannot have), on both cores within 10 s, after ft8_lib's quick decode has gone to the automation. The deep decoder's own messages follow about 25 s into the cycle, too late for the slot that has begun: they go to PSK Reporter, and the automation adds them to its next window's decision, so a reply only the deep decoder hears still moves a QSO on.

**FT4** (the ft8 design, 0.29): an FT4 track set to the S3 engine takes FT8 channel 2 or 3 (channel 1 stays the FT8 receiver's), and `main/ft4_rx.c` decodes each of its 7.5 s slots on the S3 from the channel's samples, read from the FPGA's DDR3 once the slot ends (`fpga_demod_read_ch`: the store keeps all three channels' last 81.9 s). `main/ft4_deep.c` does it: ft8_lib's FT4 spectrogram and quick decode, then a deep pass on the samples (each candidate's band downsampled from one FFT of the slot, Costas sync per group, WSJT-X's three bit metrics, BP, an a-priori CQ try and OSD, a second pass after subtracting what the first decoded). On 163 slots of 40 m it decodes 161 messages against `jt9 -5 -d 3`'s 134 (all but one of jt9's, the other a hashed call), its SNR within about 1 dB of jt9's. On the bridge a slot takes ~3-5 s after its end: ~0.9 s for the read, ~1.7 s for the spectrogram and quick decode, ~1.3 s for the deep pass. The FT8 deep pass and this one do not fit in the PSRAM at once, so they take turns (`ft8_rx_big_take`): a slot that ends while the FT8 deep pass runs waits for it. Their two biggest buffers (240 KB each: an FT8 window's I and Q, an FT4 slot's spectrum and samples) are one pair, taken at boot and shared, so FT4 does not take and give back half a megabyte every 7.5 s. Its slots go into `GET /ft8/decodes`' `channels` with `"mode":"ft4"`, and its spots to PSK Reporter as FT4. Receive only. The receiver starts with the first FT4 track on a channel, not at boot. A channel within a few kHz of the VFO hears the I/Q's zero-IF noise: keep the FT4 sub-band away from the radio's dial.

| Endpoint | What |
|---|---|
| `POST /ft8/rx` | also `{"source":"audio\|fpga\|ab"}` (the spectrogram from this side's audio, the FPGA, or both compared) and `{"deep":true\|false}` (the samples' decoder for `fpga`, on by default), saved |
| `GET /ft8/decodes` | also `source`, `fpga_active`, `deep` (windows, messages by BP/OSD/AP/`hint` (expected messages), `hints` (how many the last window tried), `quick` and `quick_only` (ft8_lib's, and those the deep decoder missed), `last_ms`, `max_ms`, `stages`: the time per stage) and `ab` |
| `GET /fpga-ft8` | The FPGA's FT8 channel: rows read and lost, the level offset and median, aligns, the samples read and dropped, the windows held |
| `POST /fpga-ft8` | `{"dial_offset_hz":5000}` the FT8 dial above the VFO, `{"align_ms":7.5}`, `{"target":60}` (the median level the offset is trimmed to); `{"lock":true}` holds the FT8 dial at its RF frequency while the radio's dial is turned (the channel follows the VFO within ±40 kHz, the VFO read once a second), `{"lock_hz":N}`, `{"lock":false}`; `{"iq_swap":true}` swaps I and Q at the FPGA's input (design 0.15; for a mirrored tap); saved |
| `GET /fpga-ft8/wf[?utc=S]` | A window's FPGA rows ("FT8W": utc, rows, bins, then rows × 900 bytes), for `fpga-bridge-v3/model/ft8_wfdec.c` |
| `GET /fpga-iq[?utc=S]` | A window's channel samples ("FT8Q": utc, count, 3200 Hz, then I and Q as 24-bit LE), for `ft8_wfdec --iq` or `tools/ft8q_wav.ts` and `jt9` |
| `GET`/`POST /ft4` | The FT4 receiver (once an FT4 track has a channel): on, deep, the deep pass's budget, slots, decodes by quick/BP/OSD/AP, slots skipped, the longest wait for the FT8 deep pass, and the last slot's timings; `POST {"on":bool}`, `{"deep":bool}`, `{"budget_ms":N}` (saved), `{"keep_iq":true}` (keeps each slot's samples). See `main/ft4_rx.h` |
| `GET /ft4/iq` | The last slot's samples with `keep_iq` on ("FT4Q": utc, count, 3200 Hz, then I and Q as 24-bit LE), for `fpga-bridge-v3/model/ft4_dec.c` |
| `GET/POST /fpga-reg?a=..&n=..` / `&d=hex` | Raw FPGA register reads and writes (debugging) |
| `POST /fpga-ota` | A new FPGA image (the body: `firmware/fpga-bridge-v3`'s `make out/bridge.bin`, or `make ota-bridge`) into the FPGA's configuration flash: erased, programmed, read back, CRC compared; it starts at the Dock's reconfigure key or a power cycle (FPGA design 0.9 and later). `?slot=n&name=N&version=V`: into the flash's 1 MB slot n (0, the default, boots; 1-7 kept to switch to), noted in the catalog |
| `GET`/`POST /fpga-ldpc` | The FPGA's LDPC engine (the ft8 design, 0.24): present, in use, calls, codewords, link errors, mean and longest call (µs); while present the deep FT8 decoder's BP goes to it. `POST {"use":false}`: the S3's own BP (comparisons), saved. See `main/fpga_ldpc.h` |
| `GET /mode` | Redirects to `/#tang`: the control page's **Tang 20k** block (hardware card, `spiffs_data/tang.js`) shows the running design and what it has, the link, I/Q swap, the canceller, the manual VFO, the designs in the flash's slots, and Switch |
| `GET`/`POST /fpga-mode` | The running design (version, kind, CAPS), the slots' catalog (name, version, CRC, size, upload time) and the last switch; `POST {"slot":n}` copies slot n over slot 0 in the background (checked against the catalog's CRC, erased, copied, verified; 14-17 s), for the Dock's reconfigure key to start (FPGA design 0.23 and later for CAPS/KIND) |
| `GET /fpga-flash?addr=N` | One 256-byte page of the FPGA's configuration flash, hex |
| `GET /fpga-ring` | The I/Q ring in the FPGA's DDR3 (design 0.11 and later): the last 60 s of frames, head, f0, frames lost, the frame at the last align pulse, the head's UTC |
| `GET /band` | **The band monitor page** (`spiffs_data/band.html`, `band.js`, `tracks.js`, `engines.js`): the full-span waterfall, the map's signals as markers (hover for a balloon, click for details), the user's **tracks** on the left (`doc/plans/bridge-v3/TRACKS.md`): cards, one open at a time, with the signal's details, its slot, listening (USB, LSB, CW, demodulated in the browser) and its settings; a waterfall spot (on its carrier) or a map signal can also be heard as AM (10 kHz) through the S3's passband at 24 kHz, listen only (no tracks for it); listening through the S3 keeps the passband's gain (`pb_gain_db`) out of clipping, from 24 dB, 12 dB down when it clips, 6 dB up after 3 s quiet; Detected (the map's signals with Track it); Shift-drag on the waterfall draws a track, an open track's edges drag; the auto tracking switch. Browser decoders per track: FT8/FT4 (ft8_lib's WASM, `ftworker.js`, `ft8lib.*`; ranges over 2.9 kHz in pieces), CW, RTTY, MFSK4-128, PSK31/63/125 and SSTV (the web app's, `decoders.js`), each with its options on the card; FT messages with each callsign in its colour (`callcolor.js`, shared with `/ft8`); a card's ✕ deletes its track; the header's Set tunes the radio over CAT (`POST /ft8/radio`) and its TUNE sends the tuner's carrier (`POST /tune`); an SSB track or spot has **Talk**: the PC's microphone (the browser's, so the page must be a secure one: `http://localhost` through a relay on the PC, or in Firefox both `media.devices.insecure.enabled` and `media.getusermedia.insecure.enabled`), filtered to 3 kHz and resampled to 16 kHz in the page, streamed to `/audio` while a hold-to-talk button (or Space) keys the radio on the signal's carrier in its sideband (USB or LSB: chosen there or by listening to it, the same side heard and sent; `POST /voice-tx`, dry by default), listening muted meanwhile, the radio's TX audio report shown after each over; the waterfall in WebGL2 when the browser has it (`?gl=0`: canvas 2D); recording a track's I/Q to a WAV; their data stays in the browser (IndexedDB). Speed: 47, 23 or 9 rows a second; at spans of 6 kHz or less a tracking slot is drawn as the waterfall (5.9, 2.9 or 1.5 Hz bins); the rolling UTC ruler beside the waterfall and the FT decodes' senders on it, in their callsign colours where each transmission ended (`ui/wf.js`: the web app's `src/lib/views/waterfall`, built by `npm run build:bridge-wf`) |
| `GET`/`POST /tracks` | The user's tracks (up to 12, saved): title, origin, type, RF range (at most 6 kHz), hold a slot, follow, skip auto, the decoder (on, engine: browser, s3 or fpga; s3 for FT8 on the FT8 channel, for FT4 on FT8 channel 2 or 3 (`main/ft4_rx.c`) and for CW, RTTY and PSK on the track's slot, `main/sdec.c`; fpga for FT8 only; `opts`: the browser decoder's options, a JSON object of 63 characters at most) and record; types ft8 ft4 js8 wspr ssb cw rtty mfsk psk sstv data unknown; a change that would not fit the saved table (3900 characters) gets a 400; `capacity`: each engine's places used and in all (tracking slots, the S3's decoders, the FT8 channel, the FPGA's LDPC); `GET /tracks/text?id=N&after=SEQ`: an S3 decoder's text and state (`main/track_dec.h`); each with its slot and state. `POST` a track without `id` adds one, with `id` changes it, `{"id":N,"delete":true}` removes it. `engines`: what the running design allows. See `main/tracks.h` |
| `GET /fpga-monitor` | The band map from the FPGA's full-span monitor (design 0.14 and later): the floor per 1.5 kHz block and the signals listed after 3 windows (offsets from the VFO, SNR, the share of the 15 s window they are on and `by_second`, `seen`, the band and its use from the band plan; a kind: ft8, ft4, js8, wspr (a sub-band, with `count`, on exact edges: a known window's own, else the whole kHz around its signals; touching ones of one mode merged), ssb (with its `sideband`), cw, data, carrier; `image` when the mirrored offsets hold one 15 dB or more stronger; `cmc`, and `cmc_present` when the design has it); `POST /fpga-monitor {"cmc":true}`: the common-mode canceller (design 0.26: the radio's own lines, the same on I and Q, out of the spectrum; saved); `GET /fpga-monitor/spectrum`: 8192 bytes, each bin's short average then the floor there (0.75 dB units); `GET /fpga-monitor/rows?after=N&every=E`: the waterfall rows since N (every spectrum, 47 a second, or the highest of each E). See `main/fpga_monitor.h` |
| `GET`/`POST /fpga-track` | The tracking slots (design 0.18 and later): per slot its offset, rate (12000, 6000, 3000), peak, SNR, width, level, drift and gain (0.19); `POST {"slot":k,"hz":N,"rate":R,"on":true,"follow":true}` or `{"auto":true}`; `GET /fpga-track/spectrum?slot=k`, `GET /fpga-track/iq?slot=k&from=N` (its samples, for listening; `&v=2` adds the first sample's UTC); each slot names the track it serves (`track`); the tracks get slots first, then the zoom, then auto tracking; `POST /fpga-track/zoom {"hz":N,"rate":R}` and `GET /fpga-track/zoom?after=S`: one slot as a fine waterfall for the page. See `main/fpga_track.h` |
| `GET`/`POST /fpga-vfo` | The receive side's VFO: the radio's over CAT, or while CAT gives none `{"manual_hz":N}` (saved, 0 clears it), or during a split transmission's hop the receive dial (`source` `held`), for the FT8 channel's tuning, the band map and the station display; never for transmitting or PSK spots |
| `GET /fpga-iq-clip?seconds=S&ago=A` | A WAV (2 × int32, 96 kHz, I and Q) of up to 60 s out of the ring, ending A seconds ago; `X-IQ-First-Frame` and `X-IQ-First-UTC-ms` headers. `&bits=16`: int16; `&stream=0`: block by block instead of the stream (design 0.16+), a check. About 1.1 s per second of audio over Wi-Fi |
| `POST /fpga-link-test` | `{"hz":N,"n":N}`: the SPI link re-clocked for n rounds of register reads and a scratch round trip, then back to 4 MHz (bench check) |
| `GET /fpga-view` | The station display (FPGA design 0.6 to 0.17; left out of the board build from 0.18, `"active":false`): the view, the waterfall's zoom, span, Hz a pixel, gain, dB range and centre, each view kind's zoom and place, the VFO to go back to, the Dock's keys and their presses, set-ups, rows and glyphs sent, errors |
| `POST /fpga-view` | `{"view":0-4}` (main, waterfall, decodes, status, band), `{"ft8_zoom":2-6}`, `{"band_zoom":0-6}`, `{"gain":16-64}`, `{"floor_db":-12-24}` (the black level above the noise floor), `{"ft8_pan_hz":N}`, `{"key":1-4}` (S1-S3, S0, as if pressed; `"long":true` held), saved |
| `GET /fpga-view/screen` | What the FPGA was given: rows, cells, stride, x0 / 4 (a byte each), the text plane (big-endian words), the 128 glyphs (6 bytes each) |

The phase 0 benchmark shares the decoder: a run pauses the receiver after its current window, and the receiver resumes after the run.

| Endpoint | What |
|---|---|
| `POST /ft8-bench?live=N` | Decode N (1–40) consecutive live windows of the `/audio` source (`/audio-source`), aligned to the NTP clock. `&end_s=` (12.5–15) decodes early, on the first S seconds |
| `POST /ft8-bench` | Body: a WAV (12 kHz, mono, 16-bit, up to 15 s), decoded once |
| either, `&cands=N&iters=N&cores=1\|2` | The best N candidates (default 60), LDPC iterations (25), workers (2); they stay, for the receiver too, until a reboot |
| `POST /ft8-bench?stop=1` | Stop a live run after the current window |
| `GET /ft8-bench` | State, settings, per window the timings (`stft_ms`, `find_ms`, `ldpc_ms`, `done_at_s` after the window start), `dropped` samples, memory, and the newest window's messages |
| `GET /ft8-bench/wav` | The last complete live window (the receiver's or a run's) as a WAV: replay it with `POST /ft8-bench`, or decode it elsewhere to compare |

**The map and the contacts.** Every station the page hears (its sender, from any FT channel shown) becomes a contact, kept in the browser for 24 hours: a card with its country (from the call's prefix), locator, distance and bearing from the station's own locator, SNR, messages and tracks, marked when it called CQ, was spotted to PSK Reporter or is in the QSO log; a click opens its last messages. The map places those with a locator heard, coloured by country (by default: every call of a country shares the atlas colour at its centre, the card edges too), track, SNR or age, with the great-circle path from the station's locator (the selected one's, or all) and the night side. By default it is Leaflet with OpenStreetMap tiles, both loaded by the browser from the internet (Leaflet from unpkg, checked by its SRI hash); *Offline outline* draws Natural Earth's 1:110m coastline from the bridge instead (`geo.js`, made by `scripts/bridge-geo.mjs` from the web app's `src/lib/lcd/views/coastlines.ts` and `src/lib/ft/prefixes.ts`), and the page falls back to it when Leaflet cannot load. Wheel to zoom, drag to move; the bar under the map sets its height.

**Panels, on every page** (`spiffs_data/panels.js`: the control page, `/band`, `/ft8`). The pages use the browser's whole width. Each panel's header has a grip (⠿: drag the panel elsewhere, to another column too), a full-row toggle (⇔, where the panels sit in a grid) and a collapse toggle (▾). The layout is kept per page in the browser; *Reset layout* puts the page's own back.

#### S3: FT8 transmitter, by hand (0.14.0)

Phase 2 of standalone FT8: `main/ft8_tx.c` sends one message the bridge encodes itself (ft8_lib, standard messages), synthesized as GFSK at 16 kHz into TX slot 3. It keys the radio over CAT (`TX;`, confirmed by the radio's `TX0`) at the window boundary, starts the audio 0.5 s in (DT 0), and un-keys (`RX;`, retried until `RX0`). A timer un-keys at 13.3 s whatever happens. Meanwhile the receiver decodes the TX loop (the PCM1808's right channel) instead of the `/audio` source, so each transmission is checked by its own decode (DT and Hz) when the TX audio is routed to the loop (loop mode: the PCM5102A into the PCM1808, not the radio). The radio's TX audio report (`TA`) is kept too; one saying no audio reached the radio blocks on-air TX until a dry run shows audio again. **Dry run** (the default) puts the radio in diagnostic mode (`DG1`): its whole TX path runs, with no RF.

Refused, with the reason, before anything keys: no station call, a message not from it, NTP not synced or the band's median DT beyond ±0.5 s (once 10 messages are in, so one station's bad clock does not count), the radio not in USB, audio outside 200–2900 Hz, or anything else transmitting. Any frequency goes: the bridge transmits on the receive dial, or split on the FPGA channel the mode decodes on (below); no band or sub-band fence, and no need to have decoded anything first.

**Split** (the web app's Fake Split, on the bridge): the FPGA receiver wants the radio's dial away from the FT8 sub-band (the zero-IF noise near the dial: 7.050 for FT8 on 7.074), the transmitter wants it on the FT8 dial. When the FPGA is the receiver and its FT8 channel (FT4: an FT4 track's channel) sits within 48 kHz of the dial, on any frequency (a channel on 7.074 or 21.074 MHz, FT4 7.0475 or 21.140, first), a transmission (and TUNE) moves the dial to the channel's dial 1.5 s before its window, read back from the radio (or nothing keys), and back to the receive dial right after key-up, before the next window. The receive side keeps the receive dial meanwhile, so the channel does not move. The receive dial is saved before the hop: a reboot mid-transmission puts it back. Each hop is one EEPROM save in the radio (two per transmission). The dial the bridge knows comes from the radio's own reports only, never from a set command it or a client sent, so every read-back is the radio's.

| Endpoint | What |
|---|---|
| `GET`/`POST /ft8/station` | `{"call":"PU7FTW","grid":"HI22"}`, saved (grid sent as 4 characters) |
| `POST /ft8/tx` | `{"msg":"CQ PU7FTW HI22","hz":1500,"parity":"next"\|"even"\|"odd","dry":true}`, `"mode":"FT4"` for FT4 (7.5 s slots, on the FT4 track's FPGA channel dial, split; the parity counts its slots); `GET` gives `mode`; `{"stop":true}` un-keys now; `{"hz":1650}` and/or `{"dry":false}` without `msg`: the transmission waiting for its window, re-synthesized, up to 3 s before it; `{"track_ft8":N}` / `{"track_ft4":N}` (a track's id, 0 for auto; saved) the **TX track** of a mode, for sends by hand and the automation's: the transmission keys on that track's FT8 channel dial (split), any frequency, and the FT8 one takes FPGA FT8 channel 1 (the deep pass, the automation's decodes), the FT4 one channel 2 |
| `GET`/`POST /ft8/radio` | The dial: `{"band":"40m"\|"15m"}` (the FT8 dials), `{"hz":21074000}`, `{"mode":"USB"}`; refused while keyed; confirmed by the radio's read-back. `GET`: `vfo_hz`, `mode`, `usb`, `keyed`, `diag`, `rx_dial_hz` (the receive dial, also during a split hop), `tx_dial_hz` (where a transmission keys; 0: refused) |
| `GET`/`POST /inform` | Not a feature: something on the LAN POSTs `/inform` (a TR-069/CWMP client's path) about once a second. POST answers 404 and logs the sender once a minute; GET: `count`, `last_s_ago`, `from` (its address), `user_agent`, `device` (what its Inform names) |
| `GET`/`POST /tune` | **TUNE by hand** (the `/ft8` Radio card and the `/band` header, TUNE here on a Talk section): `{}` on the FT8 dial, or `{"rf_hz":N}` on any frequency within 48 kHz of the receive dial; `{"ms":N}` 2-10 s (5 by default). The automation's TUNE (CW, `TU1`, the carrier, `RX0`, `TU0`, USB; the PA not keyed), a split hop when the dial is elsewhere, run in the TX task; the RF gap applies (7 s after the last key-up). `GET`: `running`, `result` (`ok` or what failed), `done_utc` |
| `GET`/`POST /voice-tx` | **Voice by hand** (`/band`'s Talk section on SSB tracks and spots; the microphone is the browser's, streamed to `/audio`): `{"on":true,"rf_hz":N,"side":"lsb"\|"usb","dry":bool}` hops the dial to the carrier, sets the sideband (each read back) and keys (`TX0`); dry (the default) in diagnostic mode, no RF. `{"keep":true}` every second while talking, or the over ends after 3 s; 2 minutes at most. `{"on":false}`: `RX0`, back to USB, the dial back. The voice's 3 kHz on any frequency within 48 kHz of the receive dial; not while anything else transmits (automation waits). `GET`: `on`, `dry`, `rf_hz`, `side`, `since_ms`, `ended` (why the last over ended), and `ta`, the radio's TX audio report of the last over |
| `GET /ft8/tx` | `state` (idle, scheduled, keying, sending, finishing, done, failed), `error`, the job, `ptt_confirmed`, `rx_confirmed`, `audio_late_ms`, `ta` (the radio's report), `own_decode` (DT, Hz), `tx_dial_hz` and `split` (the dial it keyed on, hopped there or not), `tx_ft8` and `tx_ft4` (`track`, `qso_track`: the track a QSO runs on, before `track` while it runs, the `dial_hz` a send would key on now, `error`: why none, e.g. the track has no FT8 channel or is out of reach), and what the radio last said (`vfo_hz`, `mode`, `keyed`, `diag`); `by`: `hand` or `auto` (the automation's) |

The `/ft8` page has the same as a panel (dry run ticked by default; on air asks first).

#### S3: automatic FT8 QSOs and the QSO log (0.14.0)

Phases 3 and 4 of standalone FT8. `main/ft8_seq.c` is the QSO sequencer, pure logic with host tests (`test/run.sh`). Automation uses its **run** mode only: it calls CQ once every N minutes (10 by default, `cq_every_min`; 0 for every window of its half), listens between, and works the strongest station that answers, even minutes after the CQ; **it never answers a CQ by itself** (the sequencer's pounce and alternate modes are kept, tested, unused). Standard messages, one QSO at a time. **Long callsigns** too (PI26SANTA, PJ4/K1ABC: up to 11 characters): the QSO's messages carry one of the two calls hashed, as WSJT-X's, decoded as `<CALL>` and read as the call (`PI26SANTA PU7FTW HI22` goes out as `<PI26SANTA> PU7FTW HI22`; their `PU7FTW <PI26SANTA> -10` or `<PU7FTW> PI26SANTA RR73` moves it on; a long call's first call to us, `<PU7FTW> PJ4/K1ABC`, has no grid). One is answered only once the receivers decoded it as a callsign (in their callsign tables, which a long call's CQ fills and a free text's word, such as EN35UARL, never does); my call and the QSOs' partners are kept in both receivers' tables meanwhile, so a message carrying one hashed decodes by name; a step repeated 6 times without the expected answer drops the QSO; 12 unanswered CQs pause CQing for 5 minutes. Reports are the receiver's SNR estimate (signal against the window's median noise, in 2500 Hz).

`main/ft8_auto.c` feeds it every window the receiver decodes (not the bridge's own TX windows) and queues its answer for the next window; meanwhile the receiver decodes early, at 14 s, so the answer starts on time. Off at every boot; once started it runs until stopped. The dial changed at the radio stops it; so does a transmission refused for a fault (no audio at the radio, keying not confirmed, the dial or mode wrong), with its reason. A refusal for a passing condition (the band's DT, nothing decoded lately, something else transmitting, too late for the window) only skips that transmission; the status says so, and the next CQ or QSO step tries again. **Dry** (the default) holds the radio's diagnostic mode for the whole session (no RF) and logs nothing.

**The band schedule** (`main/band_sched.c`, host-tested; on by default): 15 m from 1 h after sunrise to 1 h before sunset at the station's grid (NOAA's solar formulas), 40 m otherwise. At each change, and once when automation starts: a QSO in progress may finish (up to 2 minutes); the dial is set and read back (with the FPGA as the receiver, the receive dial: the FT8 dial less the FT8 channel's offset, split for TX); **TUNE** as the web app's (CW, `TU1`, a 5 s carrier, un-keyed, `TU0`, back to USB, each step confirmed; skipped in dry sessions, since it is RF); the **TX level calibration** of the web app (dry: diagnostic mode, the test tone, two keyed 2.2 s windows and a check), starting from the band's last level and saving the new one per band; then two windows of listening before the first CQ. Any failed step stops automation, with what failed.

**FT4 too** (`ft4` in the start): a second sequencer with 7.5 s slots fed by the S3's FT4 receiver (`POST /ft4`, an FT4 track on any frequency, its FPGA channel's dial), transmitting there split. An FT4 decode lands about 3 s after its slot, so an FT4 answer goes three slots on (the other parity), and a step waits 8 tries rather than 6. FT8 and FT4 run together, one QSO at a time across both (one half-duplex radio): while a QSO runs in one mode, the other only listens. CQ goes out in FT8, FT4, or both taking turns (`cq_mode`); a CQ in one mode keeps out of the other's last CQ's reply slot. Every mode is logged as itself (FT4: `MODE` MFSK, `SUBMODE` FT4).

**The answer queue** (`main/ft8_auto.c`): a CQ picked with ↩ while something runs waits its turn instead of being refused. One QSO at a time: when nothing runs or waits to go out, the first in line is answered in the first slot of the other parity from its last CQ. A station heard calling CQ again gets its latest slot; one heard working someone since its CQ is passed over until it calls again; one not heard calling for 5 minutes is dropped. No CQ goes out while anyone waits. Stopping, a band change, or switching a mode off empties the queue (that mode's part).

The sequencer remembers the grids it hears (the last 96 calls, from any message ending in a grid), so a QSO that started without one (a report-first answer, or a station that answered with a report) is logged with the grid it sent in its CQ.

`main/qso_log.c` keeps the log: append-only ADIF records (`main/qso_adif.c`, host-tested: about 300 bytes each) in 512-byte slots with a CRC, in a `qsolog` partition (1 MB at 0xC00000, in `partitions_s3.csv`; registered at run time on boards whose table predates it). 2048 records; a record is written once, right after its QSO.

| Endpoint | What |
|---|---|
| `GET /ft8/auto` | `on`, `dry`, `mode`, `tx_hz`, `cq_even`, FT8's QSO in progress (`step`, `them`, `tries`), `last_tx`, `why` (the last decision), `stopped_because`, `qsos` this session, `log_count`, `dial_hz`; `ft8_on`, `ft4_on`, `cq_mode`, and `ft4`: FT4's `step`, `them`, `tries`, `repeats`, `last_tx`, `why`, `next_cq`, `dial_hz` (its TX dial) |
| `POST /ft8/auto` | `{"on":true,"dry":true,"tx_hz":1500,"cq":"even"\|"odd","ft8":true,"ft4":false,"cq_mode":"ft8"\|"ft4"\|"both"}`; `{"on":false}`; while on, without `on`: `{"tx_hz":1650}`, `{"cq":"odd"}`, `{"dry":false}`, `{"ft4":true}`, `{"ft8":false}` (a mode switched off drops its QSO), `{"cq_mode":"both"}` change the session at once (the transmission waiting for its window follows, up to 3 s before it; on air with the schedule tunes first); `{"cq_every_min":10}` (saved); the band schedule: `{"schedule":true\|false}`, `{"after_min":60}`, `{"before_min":60}` (saved) |
| `POST /ft8/auto` `{"answer":"ZS6ABC","grid":"KG33","window":N,"snr":-12}` | A CQ picked by hand (the ↩ by a CQ on the `/ft8` page): your call in the next slot of the other parity; `"mode":"FT4"` and `"window_ms":N` (its slot start, UTC ms) for an FT4 CQ; `"track":N` the track its CQ was heard on: the QSO goes out there (that track takes the mode's channel while it runs, any FT8 channel's track or an FT4 track); while a QSO runs or a transmission waits, the station goes in **the answer queue** (8 at most), answered in order as the station goes idle; the QSO carried through and logged; refused while a QSO runs. With automation off, the page sends one message from the transmit panel instead |
| `POST /ft8/auto` `{"listen":"ZS6ABC","track":N}` | Listen for the station's next CQ (the contact card's **Listen for CQ** on `/ft8`): heard on any FT8 channel or FT4 track (`track`: only there; 0 or none: any), it is answered at once, in the slot right after its CQ (FT8 up to 1 s late, FT4 0.4 s; the automation's own CQ waiting for that slot gives way), on the track it called on; while a QSO runs it goes first in the answer queue. Once: the entry goes when it fires; 8 at most; cleared when automation stops. Its reply is encoded into a TX slot at once. `{"unlisten":"ZS6ABC"}` (`"*"`: all); `GET /ft8/auto` gives `listen` (`call`, `track`, `since_s`) |
| `POST /ft8/auto` `{"unqueue":"ZS6ABC"}` | Out of the answer queue (`"*"`: all). `GET /ft8/auto` gives `queue` (in order: `call`, `mode`, `grid`, `snr`, `heard_s` since its CQ was heard, `busy`) and `queue_max` |
| `GET /ft8/auto` → `schedule` | `on`, `after_min`, `before_min`, `band_now` (the band it wants), today's `day_from`/`day_until` and `next_switch` (UTC seconds), `switching`, `listening_s`, `note` (the last band change) |
| `GET /ft8/log?last=N` | `count`, `capacity`, `last_export` (UTC s, 0: never), `new` (QSOs ended since then), and the newest N records (ADIF text) |
| `GET /ft8/log.adi` | The whole log as an ADIF file; `?since=S` only the QSOs that ended at S (UTC s; `last`: the last export) or later; `&mark=1` makes this export the last one (`/ft8`'s Export buttons: "Export ADIF since", filled in with the last export, and All) |
| `POST /ft8/log` | `{"call":"LA8ENA","grid":"JO48","rst_sent":-12,"rst_rcvd":-15,"start":N,"end":N,"dial_hz":7074000,"tx_hz":1500}`: a QSO written by hand (UTC seconds; the station's call and grid added), for one the log missed or one worked from the transmit panel; `"mode":"FT4"`; `"replace":true` corrects a record: the older one of the same call and start is voided once the new one is in (`replaced` in the answer) |

The `/ft8` page has an Automatic QSOs panel (FT8 and FT4 toggles and the CQ mode, kept in the browser; dry ticked by default; while it runs, its inputs show the session's own settings and a change goes to it at once) and the log with its ADIF download; the FT8 RX LCD view shows automation's status on its bottom line while it runs.

#### S3: TX control, the bridge or the web app (0.14.0)

Who may transmit through the bridge (`main/tx_control.c`), set by hand and saved; every RF path is held to it, since all go through the bridge. **Bridge:** a client's CAT `TX` commands are dropped before the radio (the client gets `?;`, so its confirmation fails at once), `POST /tx-play` is refused; `RX;` always passes. **Client** (the web app): the bridge's transmitter refuses everything and automatic QSOs cannot start. Switching is refused while anything is keyed or queued, and to the web app while the bridge's automation runs. The web app reads it (`src/lib/cat/bridgeTxControl.ts`): its PTT and TUNE refuse with the reason while the bridge holds control, and a "TX: bridge / TX: this app" chip next to PTT hands it over; the `/ft8` page has the same switch.

| Endpoint | What |
|---|---|
| `GET /tx-control` | `owner` (`bridge` or `client`), `keyed` |
| `POST /tx-control` | `{"owner":"bridge"\|"client"}` |

#### S3: the console log over Wi-Fi

`GET /log`: the last 16 KB of the console log (ESP_LOG output kept in a PSRAM ring, boot included), for a bridge out of USB reach. It found why the FT8 transmitter, automation and PSK uploads did not start with I/Q processing on (internal RAM at boot); now the I/Q test-signal task starts only when its source is picked and the PSK task's stack is in PSRAM, and all of it starts with I/Q at 96 kHz (13.6 KB internal free).

#### S3: never RF in two consecutive slots

The operator's rule, in the transmitter (`main/ft8_tx.h`, `FT8_TX_RF_QUIET_MS`): an RF key-down at least 7 s after the last key-up (while keyed, its projected end), whatever asks: automation, a manual send, a CQ answered by hand, TUNE, voice. FT8 (12.6 s on air in a 15 s slot) and FT4 (5 s in 7.5 s) keep their normal cadence, every other slot, and the next slot is refused; an FT4 slot right after an FT8 one is refused too. Dry runs and the dry TX level calibration (no RF) do not count. A band change waits for it before its TUNE.

#### S3: PSK Reporter uploads (0.14.0)

`main/psk_report.c` reports what the receiver hears to PSK Reporter, as the web app does (`src/lib/ft/pskreporter/ipfix.ts`, `spotQueue.ts`: the same IPFIX templates and rules), but straight over UDP to `report.pskreporter.info:4739`: the sender of each message (not hashed calls, your own call, the bridge's own TX windows or the deep decoder's hint matches, which are expected messages rather than decodes), at the dial plus its audio offset, with its grid when the message carries one, the bridge's SNR estimate. Every FT8 channel the bridge decodes reports: channel 1 at its dial, and with bridge v3's FPGA channels 2 and 3 at their track's dial, FT4 tracks' messages as mode FT4; a spot needs the radio's CAT VFO. One packet every 5 minutes with ±30 s of jitter, each callsign at most once per band and mode per 5 minutes, the templates in the first 3 packets of a session and then hourly; the receiver record is the station call, its locator (all 6 characters when saved so: `POST /ft8/station` takes 4 or 6, messages carry the first 4), "Signal-Decoder bridge <version>" and the antenna when one is set. Off by default; with the web app reporting under the same call, keep only one on.

The FT decodes page (`/ft8`) has a PSK Reporter card: on/off, the call and grid it reports as (set under Transmit), the antenna, the counts, the next packet, a test send and the recent spots (queued or sent; a click filters the messages to that call), with a link to PSK Reporter's map of the station's spots. The Stations list marks the calls spotted. The band page shows a one-line state under the FT8 channels, linking to the card.

| Endpoint | What |
|---|---|
| `GET /ft8/psk` | `on`, `call`, `grid`, `antenna`, `queued`, `packets`, `spots`, `by_ch` (spots sent per channel), `last_sent`, `next_at`, `now`, `interval_s`, `last_error`, `recent` (the queue's newest 25, then the last 40 sent, newest first: `call`, `grid`, `rf_hz`, `snr`, `ch`, `track`, `utc_s`, `sent`, 0 while queued) |
| `POST /ft8/psk` | `{"on":true\|false}` (saved; the first packet a minute after); `{"antenna":"..."}` (40 characters, saved; empty: none; a change starts a new session, templates again); `{"test":true}`: the queue as it is to the test listener (port 14739), nothing consumed |

#### S3: crash dumps over Wi-Fi

`GET /coredump` returns the last crash's core dump (404 when there is none); `POST /coredump` erases it. Decode it against the ELF of the build that crashed:

```sh
curl -o core.bin http://<bridge>/coredump
esp-coredump --chip esp32s3 info_corefile -t raw -c core.bin build-s3/esp32-cat-bridge.elf
```

#### S3: tuner and frequency-module serial lines

Two plain byte pipes: tuner on UART2 (GPIO12 TX / GPIO13 RX), frequency module on UART0 (GPIO47 TX / GPIO21 RX; GPIO1/2 before 0.13.0, now the status LCD's). Both run 9600 8N1 by default.

| Endpoint | What |
|---|---|
| `ws://<bridge>/serial?line=tuner\|freq` | Bytes from the device arrive as BINARY frames; a client's frame goes to the device |
| `GET /serial-status` | Per line: pins, baud, client count, byte counters |
| `POST /serial-config` | `{"line":"tuner","baud":9600,"loopback":false}`; the baud is saved, loopback is a live self-test |

Flash layout is a custom table (`partitions.csv`, not the ESP-IDF default)
so there's room for the app, the control page's SPIFFS partition and the
CAT log on the same 4MB chip: **two 1600KB app slots** (`ota_0`/`ota_1`)
plus an 8KB `otadata`, a 256KB `storage` partition for `spiffs_data/`, and
a 512KB raw `catlog` partition. `idf.py flash` writes all of them; editing
anything under `spiffs_data/` just needs a rebuild + reflash, same as any
other source change.

### OTA updates (over Wi-Fi)

The bridge normally lives attached to the radio, not on a desk, so after
the first UART flash further updates go over the network:

```bash
idf.py build
curl -X POST --data-binary @build/esp32-cat-bridge.bin \
     http://usdx-bridge.local/ota
# -> {"ok":true,"bytes":1136096,"partition":"ota_1","rebooting":true}
```

The image is streamed straight into whichever app slot isn't running,
validated by `esp_ota_end()` (a truncated or corrupt upload is rejected
there, before anything points the bootloader at it), then the bridge
reboots into it. ~8s for a ~1.1MB image on a normal LAN.

`GET /ota-status` reports which slot is running and which is the update
target — the slot flips on every successful update, which is the simplest
confirmation the new image actually took:

```bash
curl http://usdx-bridge.local/ota-status
# {"ota_supported":true,"running":"ota_1","running_size":1638400,
#  "update_target":"ota_0","update_slot_size":1638400,"pending_verify":false}
```

**Rollback.** `CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE` is on: a freshly
written image boots once in `ESP_OTA_IMG_PENDING_VERIFY`, and `app_main`
marks it valid only at the very end of startup, after every subsystem has
come up. A build that crashes or aborts during bringup — the realistic way
a bad flash strands a unit that's out of UART reach — is reverted to the
previous slot by the bootloader on the next reset. `pending_verify:true`
from `/ota-status` means that gate hasn't been passed yet.

Two constraints worth knowing:

- **The first OTA-capable image must arrive over UART.** A unit still
  running the old single-slot (`factory`) table has nowhere to put a second
  image; it reports `ota_supported:false` and rejects `POST /ota`. Moving to
  the OTA table is a partition-table change, so it needs a full
  `idf.py flash`, not an app-only write.
- **`POST /ota` refuses while a TX slot is playing** (same guard as
  `POST /tx-audio`) — erasing the inactive slot is flash-bus-heavy and ends
  in a reboot, which must not happen mid-transmission.

`nvs` stays at the same offset across the table change, so Wi-Fi
credentials and settings survive it. `storage` and `catlog` move: SPIFFS is
rewritten from `spiffs_data/` by the same flash, and the CAT log ring (a
debug feature, off by default) is lost.

### Flash and PSRAM speed (`GET /bench`, experimental)

The A1S runs its flash in QIO at 80 MHz and PSRAM at 80 MHz, and is built for chip revision 3 or later, which drops the PSRAM cache workaround. Measured on this board (ESP32-D0WD-V3 rev 3.1, Zbit flash):

| Setting | PSRAM → internal | Random PSRAM read | Flash read via cache |
|---|---|---|---|
| DIO 40 MHz, PSRAM 40 MHz (before) | 13 MB/s | 1860 ns | 7.5 MB/s |
| QIO 80 MHz, PSRAM 80 MHz | 25 MB/s | 985 ns | 24.6 MB/s |

- **Flash mode and clock are applied by the bootloader, which OTA never rewrites.** Moving a board to these settings takes one USB flash (`idf.py -p <port> flash`); NVS settings and the CAT log are kept.
- **A chip below revision 3** refuses an image built this way, and the bootloader keeps the previous one.

`GET /bench` runs the measurement in 1–2 s and returns JSON:
- RAM copy speeds, random PSRAM read time and cached flash read speed.
- How long a task on the other core stalls while one flash sector is erased and written. It writes only to the inactive OTA slot's last sector, and only when that sector is blank; otherwise `other_core_stall_us` is negative.
- `?steps=0..4` stops after a given stage.
- While it runs, the web server is busy, so streams pause briefly.

### Radio firmware updates (`POST /radio-ota`, 0.9.0)

Flashes the uSDX app over the CAT UART: the radio carries an Optiboot 8
bootloader (radio firmware `bootloader/`) entered with CAT `UG;`. The
bridge borrows the UART exclusively (CAT forwarding paused, `/cat`
clients get nothing meanwhile), switches to 38400 for the bootloader,
checks the chip signature, writes every 128-byte page, reads every page
back and compares, leaves programming mode and confirms `FV;` at the CAT
baud. ~25 s; EEPROM untouched, so the radio keeps its settings.

```bash
avr-objcopy -I ihex -O binary usdxBLACKBRICK.ino.hex app.bin
curl -X POST --data-binary @app.bin http://usdx-bridge.local/radio-ota   # 202 {"started":true,...}
curl http://usdx-bridge.local/radio-ota-status                          # state, pages_done/total, error, version
```

Refused while a TX slot plays, while `pa_sense` reports the external PA
energized, if the image isn't an ATmega328P app (≤ 32256 bytes, JMP reset
vector), or if the radio doesn't answer `UG1;` (keyed, or older firmware). A
failure before any page is written leaves the old app running; one after
needs the ISP cable. The control page's "Radio firmware" card does the same
from a `.hex` file.

### Control-page updates (over Wi-Fi, no app update)

`POST /ota` writes only the app slots; the control page lives on the
separate `storage` SPIFFS partition. `POST /ota-storage` (0.8.0, feature
`ota_storage`) rewrites that partition from the image `idf.py build` makes
from `spiffs_data/`, so page-only changes need no app update and no reboot:

```bash
idf.py build
curl -X POST --data-binary @build/storage.bin http://usdx-bridge.local/ota-storage
# -> {"ok":true,"bytes":262144,"page_ok":true}     (~2 s)
```

- The body must be **exactly** the partition size (a full-partition SPIFFS
  image) — an app `.bin` or a truncated file is rejected before anything is
  touched.
- Refused while a TX slot is playing, like `POST /ota`.
- The partition is unmounted, erased and written sector by sector, then
  remounted; `page_ok` reports that `index.html` is present.
- There is no A/B slot for storage: a failure part-way leaves the page
  unavailable until a good image is uploaded again. Everything else — the
  JSON endpoints, `/cat`, `/ota` and this route — lives in the app and keeps
  working, and the page routes stay registered even when the mount fails,
  so a restored page is served again without a reboot.

## Known limitations (first pass — fine for now, worth revisiting later)

- **Wi-Fi reconnect bookkeeping is minimal.** The retry/backoff event bits
  aren't cleared across a connect → disconnect → reconnect cycle. Nothing
  currently re-reads them after boot, so this has no observed effect, but a
  future feature that inspects Wi-Fi state transitions should double-check
  this first.
- **No forced eviction of a stale WebSocket client.** If a browser tab
  disconnects uncleanly (no clean WS close frame — e.g. laptop sleep), the
  old socket relies on the OS/httpd's own timeout to notice; until then it
  still counts toward `WS_MAX_CLIENTS` even though nothing's really there.
- **Static-file hosting is SPIFFS-only, for the control page alone.** The
  ESP32 does not serve the Signal-Decoder web app's own `dist/` —
  `partitions.csv`'s `storage` partition (256KB) has room to spare if
  that's wanted later, but a full app bundle is a different order of size
  than the control page's few KB.
- **PA_MAX_ON_SECONDS (300s default) is a placeholder.** Should reflect the
  longest realistic legitimate transmission for this station's actual use
  (a long FT8 sequence, a ragchew on SSB, etc.) with real margin — not yet
  tuned against any real-world usage pattern.
- **PA Sense/Emergency wiring is not yet electrically verified.** GPIO19/
  GPIO5 need a continuity/multimeter check against the real board (confirm
  neither carries a surprise pull resistor the way GPIO2 did in an earlier
  revision, and confirm the interface board's actual output logic levels)
  before trusting this on a live PA — see PA safety watchdog above.
- **`/pa-emergency-clear` has no auth beyond reaching the bridge at all**
  — same trust model as the rest of `http_control`'s LAN-only surface (see
  the standalone-control-page no-auth note just below), but worth calling
  out separately here since this one re-enables a safety-critical path
  rather than just changing settings or restarting.
- **PSRAM is present but unused.** `CONFIG_SPIRAM` is deliberately left
  disabled — nothing in this firmware needs it yet. Revisit once the audio
  feature needs the extra RAM for buffering.
- **96kHz I/Q mode's ES8388 clocking is unverified for signal QUALITY,
  though the register write itself is confirmed to apply cleanly on real
  hardware.** `audio_monitor_start()` writes ADCCONTROL5/DACCONTROL2 to
  `0x22` (double-speed mode, ratio 256 — see that register's own comment
  in `audio_monitor.c` for the datasheet citation/sourcing) whenever I/Q
  mode is selected at 96000Hz; boot logs confirm this write succeeds and
  the bridge comes up cleanly (I2S reports `slot_mode: STEREO,
  sample_rate_hz: 96000`, no crash, no watchdog trip, heap stays healthy).
  What's still unverified is whether the ES8388 is actually clocking
  correctly at the resulting ~24.576MHz MCLK — the datasheet-specified
  single-speed range tops out around 8-48kHz, and the driver's own
  DLL-disable comment already flags 44.1/48kHz as untested beyond
  8/16/32kHz being hardware-verified, so double-speed mode is genuinely
  new territory; confirming real signal fidelity (not just "it boots")
  needs a scope/logic-analyzer check or a real I/Q source and a known
  reference signal. This is exactly why it's a selectable,
  defaulted-but-not-forced option (see `bridge_settings.h`'s
  `input_mode_name` comment) rather than the only I/Q rate — 48kHz stereo
  I/Q is a real, already-hardware-verified fallback if 96kHz turns out not
  to clock cleanly.
- **WiFi throughput is the practical ceiling on I/Q rate, independent of
  the codec question above.** Measured on real hardware (RSSI -75dBm,
  `phy: bgn`, `BW20` — already this chip's best available PHY mode, WiFi
  TX power already near its max): a plain HTTP GET (no WebSocket/I/Q code
  involved at all) sustains only ~150-160KB/s. 96kHz stereo I/Q needs
  ~384KB/s at its ideal 50ms broadcast cadence — roughly 2.5x over that
  ceiling — so `/iq-data` frames arrive at a much slower, uneven cadence
  than designed (observed ~150-200ms average gaps instead of 50ms; the
  per-client backpressure fix means this degrades gracefully — no lockup,
  no heap growth — rather than failing outright). 48kHz stereo I/Q's
  ~192KB/s requirement sits much closer to the measured ceiling and
  performed noticeably better in the same test (~55-60ms average gaps).
  This is a physical/environmental limit (distance/obstruction between
  the ESP32 and the router), not something fixable in firmware — moving
  the bridge closer to the AP, or accepting 48kHz as the practical I/Q
  rate on a given installation, are the real levers here.
- **I/Q's DMA descriptor count is scaled up to protect liveness, with a
  real crash history behind the current, PREVENTIVE design.**
  `audio_monitor_start()` scales `dma_desc_num` (not just `dma_frame_num`)
  so every supported rate/mode combination keeps roughly the same
  ~180-210ms of buffered headroom against scheduling jitter — found via
  real-hardware analysis: the frame-size cap needed to stay under the I2S
  driver's 4092-byte single-descriptor limit was quietly shrinking that
  headroom to ~62.5ms at 96kHz I/Q (under 3x the CAT UART reader's own
  worst-case 20ms block, down from ~9x at every other rate).

  **This scaling caused two real crashes on real hardware before landing
  in its current form, both while I/Q + 96kHz + the persistent CAT log
  were active together** (CAT log's one-time ~64KB boot-recovery
  allocation, freed just before, leaves the DMA-capable pool — a STRICTLY
  NARROWER pool than general internal RAM, see `GET /system-stats`'s
  `dma_free`/`dma_largest_free_block`, added specifically to diagnose
  this — too fragmented for I/Q's larger descriptor request):
  1. First crash: `ESP_ERROR_CHECK` around `i2s_channel_init_std_mode()`
     turned an `ESP_ERR_NO_MEM` from the DMA allocator into a hard abort
     — a genuine crash-reboot LOOP. Fixed by handling that failure
     gracefully (audio monitor disabled, rest of the bridge keeps
     running) instead of aborting.
  2. Second crash, found immediately after fixing the first: still
     crashed, this time a `Guru Meditation (LoadProhibited)` inside
     `esp_codec_dev_open()`'s own internal I2S reconfig — because this
     codec is opened `ESP_CODEC_DEV_TYPE_IN_OUT`, its `channel=2` (I/Q's
     stereo request) gets applied to BOTH the RX (ADC/capture) and TX
     (DAC/mic-send) directions internally, but this firmware's own TX
     I2S handle was still configured MONO going in — so
     `esp_codec_dev_open()` forced a SECOND, unplanned DMA reallocation
     on the TX channel that the first fix's memory pre-flight check never
     accounted for (it only budgeted for RX). That second allocation's
     own failure cascaded into memory corruption rather than a clean
     error, deep inside vendored driver code not safely patchable
     call-by-call.

  **The actual fix is prevention, on both sides of that gap:**
  - `audio_monitor_start()` now configures the TX I2S handle STEREO too,
    in I/Q mode — matching what `esp_codec_dev_open()` will end up
    requesting internally, so its internal reconfig becomes a genuine
    no-op (`i2s_std_set_slot()`'s own "only reallocate if buffer size
    changed" check) instead of a second surprise allocation. Since `/audio`'s
    mic-send data is always mono regardless of input mode,
    `audio_rx_callback()` now duplicates each mono sample onto both L/R
    slots (dual-mono, not silence-padded) before writing to the now-stereo
    TX handle — verified via `/audio-mic-sniff` that the ORIGINAL mono
    samples still reach the sniffer unduplicated, only the wire
    representation to the DAC changed.
  - The `dma_desc_num` calculation now checks real available DMA-capable
    memory (`heap_caps_get_largest_free_block(MALLOC_CAP_DMA)`) BEFORE
    attempting the allocation, budgeting for BOTH TX and RX's stereo-sized
    requests (not just one), and backs off to the safe 6-descriptor
    baseline — with a 25% safety margin, not the full measured amount —
    rather than requesting more than what's actually free. This is why
    the failure mode is now genuinely graceful rather than theoretically
    graceful: verified via repeated real-hardware reboots at the exact
    worst-case combination (I/Q + 96kHz + CAT log enabled) with zero
    crashes, correctly logging `"only N descriptors fit..."` and falling
    back to a smaller headroom instead. At that specific worst case,
    memory runs out one level further down instead — `audio_iq_start()`'s
    own client-buffer preallocation and `audio_task`'s read buffer both
    fail their OWN allocations gracefully (audio capture disabled, logged,
    rest of the bridge keeps running) rather than the DMA layer failing
    ungracefully. At the ORIGINAL `CAT_LOG_CAPACITY` (1000, ~64KB
    transient + ~51KB permanent RAM cost — see `cat_log.h`), that's
    exactly what happened: 96kHz I/Q's own allocations failed and audio
    capture never started while the log was enabled. **Fixed by lowering
    `CAT_LOG_CAPACITY` to 250** (~16KB transient, ~13KB permanent) —
    confirmed on real hardware across repeated reboots that this clears
    the collision with real margin: 96kHz I/Q + CAT log enabled together
    now both work, with real I/Q data flowing (48 frames/921600 bytes in
    5 seconds, matching the expected 96kHz-stereo frame size exactly) and
    the persistent log itself unaffected beyond its smaller "most recent
    N frames" window (flash retention is separate and untouched — see
    `cat_log.h`'s own comment on why this constant doesn't bound that).
- **Simultaneous TX + RX + CAT at 96kHz I/Q is safe but not reliable —
  a real capacity ceiling, distinct from the crash/memory fixes above.**
  Everything above was tested with `/iq-data` RX alone (no simultaneous
  mic-send). Adding sustained `/audio` mic-send (TX) and CAT polling on
  top, all at once, at 96kHz: the device NEVER crashed or needed a reboot
  in repeated real-hardware tests, but `heap_min_free` was observed as low
  as 220 bytes (versus several KB with RX alone) and BOTH `/audio` and
  `/iq-data` WebSocket connections tended to fail outright within
  seconds (`no close frame received or sent` / `invalid opcode` protocol
  errors) while CAT polling kept working cleanly throughout. Serial logs
  during a failure showed the shared httpd worker task genuinely
  overloaded (`httpd_txrx: error in send: 11` / EAGAIN, forced socket
  closures) — this is the SAME single-worker-task architecture the
  mic-sniff-era backpressure fix (see "Backpressure" above) already
  protects against lockup, and it did its job here too: the device always
  self-recovered once load dropped, with no reboot needed. But recovering
  from overload isn't the same as handling the load — at full 96kHz, TX
  and RX together are pushing past what this device's WiFi
  throughput/shared-httpd-worker/heap can sustain concurrently, not
  something more error handling can fix. 48kHz I/Q has real margin to
  spare for RX alone (see "WiFi throughput is the practical ceiling"
  above); simultaneous TX+RX+CAT at high I/Q rates should be treated as
  an open capacity question, not yet a supported combination — client
  software (the web app) should not assume it works smoothly.
- **The standalone control page has no auth.** Anyone on the LAN — or, while
  in AP fallback, anyone who joins the fallback AP itself — can view
  status, change its Wi-Fi network, or restart it. Acceptable for a
  home-network device with no sensitive data behind it, but worth a second
  look before ever exposing this bridge beyond a trusted network, and worth
  remembering that the fallback AP's password is a fixed Kconfig default,
  not something the control page lets you change.
- **ES8388 PA-enable polarity (`ES8388_PA_REVERTED` in `bridge_config.h`) is
  unconfirmed.** Cross-referenced community sources for this exact board
  (v2.2) didn't give an explicit active-high/active-low statement — current
  value is a best guess based on circumstantial evidence. If the amp turns
  out permanently on, permanently silenced, or audio_monitor's level
  readings look inverted/wrong, this is the first thing to check.
- **No compression on `/audio`.** Raw PCM was a deliberate choice (see Audio
  bridge above) — trivial bitrate at 8kHz on a home LAN, zero codec CPU cost
  on the ESP32. G.711 (halves bandwidth, negligible CPU) and Opus (much
  better quality/compression, real CPU + flash cost, WebRTC-grade) were both
  considered; revisit if this bridge ever needs to run over a link where
  128kbit/s actually matters.
- **`/audio` has no per-client mixing.** If more than one browser sends mic
  audio at once, whichever `esp_codec_dev_write()` call lands last on a
  given ~50ms window wins — same "last command on the wire" model `/cat`
  already uses for CAT commands, just applied to audio instead. Fine for
  the expected one-remote-operator-at-a-time use case; would need real
  mixing if that assumption ever changes.
- **Audio sample rate is fixed at 8kHz mono.** `ES8388_SAMPLE_RATE_HZ` in
  `bridge_config.h` — plenty for SSB voice (~2.7kHz bandwidth) and keeps
  `/audio`'s bitrate trivial; revisit only if a future mode needs wider
  audio bandwidth than voice.

## Web app integration

`src/lib/cat/useRadioCAT.ts` supports both transports — pick "Wi-Fi CAT
bridge" instead of "USB / Serial cable" in the Radio CAT panel's connection
settings and point it at the bridge's WebSocket URL (defaults to
`ws://usdx-bridge.local/cat`, or use its IP if mDNS doesn't resolve on your
network — check `GET http://<ip>/status` from another device on the same
network to confirm the bridge is up and see its reported IP). The
parsing/queueing logic (frame prefixes, batched queries, poll loop,
auto-report handling) is identical either way; only the `connect`/`write`/
read-loop plumbing at the bottom of `useRadioCAT.ts` differs per transport.
The web app's Bridge panel (in the Radio CAT settings) also exposes the
`http_control` endpoints above — status, restart, Wi-Fi network change, CAT
baud rate, PA emergency clear — gated on whatever `GET /info` reports the
connected bridge supports. A tripped PA emergency shows as a prominent red
banner at the top of the Bridge panel (above the normal status grid),
distinct from the panel's PA-sense status row further down. The web app
itself doesn't have a CAT frame monitor/log — that's
only on the standalone control page (see CAT monitor above); the web app's
own `useRadioCAT.ts` already parses every frame it needs for its own UI, so
a raw log there would just duplicate what the control page already covers
for debugging.

`src/lib/cat/useAudioBridge.ts` (also gated on `GET /info`'s `"audio"`
feature) opens the `/audio` WebSocket, plays received samples via Web Audio
(back-to-back `AudioBufferSourceNode`s, since there's no "append to an
ongoing stream" primitive), and captures the browser's mic through the
same `createCaptureNode` AudioWorklet the app's decoders use, linearly
resampled to `ES8388_SAMPLE_RATE_HZ` before sending. It also exposes an
`AnalyserNode` per direction (tapped onto the existing playback/capture
graphs) for `src/components/AudioQualityPanel.tsx` — see Audio quality
visualization above. The standalone control page (`spiffs_data/app.js`)
implements the same audio protocol AND the same quality-analysis logic
independently in plain JS (`ScriptProcessorNode` instead of an AudioWorklet
module, a hand-rolled canvas-2D scrolling waterfall instead of
`GLSpectrogram`, since that page has no bundler) — useful for debugging the
audio path directly from the bridge itself, without the web app in the
loop at all.
