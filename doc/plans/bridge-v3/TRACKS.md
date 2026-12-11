# Tracks: the user decides what is tracked, decoded and recorded

The band view (`/band`) today shows the FPGA's full-span waterfall, the band
map's detected signals, and one signal's details in a panel on the right. Auto
tracking (`POST /fpga-track {"auto":true}`) points the four tracking slots at
the map's strongest signals by itself. This plan turns the band view into a
station console: the user keeps a list of **tracks**, each one a signal or a
sub-band they own, with its own decoder, recording and listening; auto
tracking becomes a source of **hints** the user can promote.

## Terms

- **Suggestion:** an entry of the band map (`fpga_monitor.c`), found by the
  bridge: FT8/FT4/JS8/WSPR sub-bands, SSB, CW, data, carriers. Read-only.
- **Track:** an entry the user owns. Its origin is **manual** (drawn on the
  waterfall) or **detected** (a promoted suggestion). Kept on the S3 (NVS),
  by RF, so it outlives a retune, a reboot and the browser.
- **Slot:** one of the FPGA's four tracking channels (`trk_chan`): 3, 6 or
  12 kHz complex, the middle half clean, up to ±46 kHz from the VFO. The
  zoom borrows one while the view is 6 kHz or narrower.
- **FT8 channel:** the FPGA's single 3.2 kHz FT8 channel (`ft8_chan`), today
  fixed on the FT8 window; its oscillator can be moved.

## What a track holds

| Field | Values | Default |
|---|---|---|
| Title | free text | kind + centre ("FT8 7.075.500") |
| Origin | manual, detected | how it was made |
| Type | ft8, ft4, js8, wspr, ssb, cw, rtty, mfsk, psk, sstv, data, unknown | the suggestion's kind, else the band plan's, else unknown |
| Range | RF low – high | the suggestion's edges (the map's are exact: FT4 on 40 m is 7.047.5-7.050.5); a drawn digital range on whole kHz (never finer), the rest on 10 Hz |
| Follow | on/off: the slot re-centres on a drifting signal | on for CW, data, unknown; off for sub-bands and SSB |
| Skip auto | auto tracking leaves this range alone | **on** |
| Decoder | on/off, and an engine: FPGA, S3 or browser | off; the first engine the type and the design allow |
| Decoder options | per type, for the browser engine (below): CW speed and filter, RTTY mode and reverse, MFSK mode, PSK speed, SSTV mode | each decoder's usual |
| Record | on/off: the track's I/Q to a file | off |

The listening controls (USB/LSB/CW, volume) stay per track, in the browser.

## Engines: what can decode what

| Type | FPGA | S3 | Browser |
|---|---|---|---|
| FT8 | ft8 design: the FT8 channel + LDPC/OSD in the FPGA | `ft8_rx` on the FT8 channel (the band design has the channel, not LDPC) | ft8_lib WASM (about 50 KB, fits the page storage) on the slot's I/Q |
| FT4 | – (later) | – (later) | ft8_lib WASM |
| CW, RTTY, PSK | – (the multdec design, MODE-DESIGNS.md) | `sdec.c` on the track's slot: up to 4 (one a slot), no page needed | the web app's decoders (`src/lib/cw`, `rtty`, `psk`), built as one module for the page |
| MFSK, SSTV | – (the multdec and sstv designs) | – | the web app's decoders (`src/lib/mfsk`, `sstv`) |
| SSB, unknown | – | – | listen and record only |

- The page offers only the engines the running design's CAPS, the type and
  what is free allow; the others show greyed with the reason ("needs the ft8
  design", "all 4 S3 decoders in use").
- **Counted places.** Every S3 and FPGA decoder is one mode at a fixed cost,
  so each engine has a number of them and the page shows how many are free
  (`capacity` in `GET /tracks`, a line under the Tracks title): the tracking
  slots (4), the S3's CW/RTTY/PSK decoders (4: one a slot, about 1 % of a
  core each), the FT8 channel (1, the S3's FT8 decoder) and the FPGA's LDPC
  (1, with the ft8 design). The browser has no count: it decodes as many as
  the computer keeps up with, while the page is open.
- The browser decoders' options, kept with the track (`decoder.opts`):

  | Type | Options |
  |---|---|
  | CW | speed 12, 20, 30 or 40 WPM (where the decoder starts; it follows the sender), filter narrow, medium or wide |
  | RTTY | 45/170, 50/170, 75/170, 50/450, 50/850 or 75/850 (Bd/Hz shift), normal or reverse |
  | MFSK | MFSK4, 8, 16, 32, 64 or 128 (fldigi's) |
  | PSK | BPSK31, 63 or 125 |
  | SSTV | auto (VIS, else the sync pulses' spacing) or one mode |
- One FT8 channel: one FT8 track at a time on the FPGA/S3 engines. A second
  FT8 track uses the browser engine (each needs a 6 kHz slot for a 3 kHz
  sub-band, 12 kHz for a merged one like 7.074–7.079).
- FPGA and S3 engines run without a browser. A browser engine runs while a
  page is open: the track and its choice of engine stay on the S3, so when a
  page connects again its browser decoders start again by themselves. The
  card says when no page is running one.
- What a browser decoder produces (its decodes, history, recordings) stays in
  that browser's storage (IndexedDB), with the user's own settings (view,
  contrast, listening volume). The S3 keeps only the tracks.
- ft8mon (the web app's deeper FT8 decoder, 790 KB) is too large for the
  page storage; the browser engine starts with ft8_lib.

## Who gets the slots

Four slots, in this order:

1. tracks that need one: held ("Hold a slot", on for a new track), a
   browser decoder, or recording; a track keeps its slot, else takes a free
   one, then an auto one, then the zoom's;
2. the zoom (the view at 6 kHz or narrower): a free slot, else an auto one;
3. auto tracking's suggestions, outside the ranges of the tracks that hold
   a slot or skip auto.

A track's slot is centred on its range: FT8/FT4 at 12 kHz (the browser's
ft8_lib takes 12 kHz audio), the others by width (up to 1.2 kHz: 3 kHz, up
to 2.8 kHz: 6 kHz, else 12 kHz).

A track that finds no slot shows "waiting for a slot" and gets the next one
freed. The S3 makes these choices (`fpga_track.c`), so they hold with no page
open; `/fpga-track` stays the low-level slot API and each slot reports the
track it serves.

## The page

- **Left: the tracks panel**, a vertical list of cards. Collapsed, a card
  shows the title, the type's colour, the frequency, an origin badge, the
  slot, small marks for decoding, recording and listening, and a ✕ that
  deletes the track (after asking). **One card
  opens at a time**, in place: everything today's right panel shows (the
  zoom strip, when in the window it is on, decodes, the slot's figures, the
  slot spectrum, listen) plus the track's settings (title, type, range,
  follow, skip auto, decoder and engine, record, delete).
- **Under the tracks: Detected**, the suggestions not yet tracked, each with
  **Track it** (promote). Promoting copies its kind and range and sets skip
  auto.
- **Top bar:** the auto tracking switch (on/off), next to the existing view
  controls.
- **Centre: the waterfall**, wider than today (the right panel goes). Tracks
  draw as labelled ranges over it; the open card's range has handles to drag
  its edges.
- **Creating a track on the waterfall**, at any zoom: a click still opens a
  spot (as today); dragging across the waterfall with Shift held (or in a
  "draw" mode for touch) marks a range and opens a new manual track on it,
  its type guessed from the map and the band plan. The spot gains **Track
  it** too.
- The signals table stays below.

## Bridge API (S3)

- `GET /tracks`: the tracks, each with its state (slot, engine running,
  waiting, last decode). `POST /tracks` adds or changes one (by `id`);
  `POST /tracks {"id":N,"delete":true}` removes it. Up to 12 tracks, in NVS
  (3900 characters at most: a change that does not fit is refused with a
  400). `decoder.opts` is a small JSON object (63 characters at most)
  the S3 keeps and does not read.
- `/fpga-track`: each slot gains `"track":N`; `{"auto":bool}` stays the auto
  switch, now skipping the "skip auto" ranges.
- The FT8 channel's dial follows the first FT8 track decoding on the S3 or
  the FPGA (its range's low edge, `fpga_ft8_set_track_dial`); that turns the
  S3's receiver on, on the FPGA's samples, and the FPGA engine sets the LDPC
  engine's use. `/ft8/decodes` is unchanged: the page matches its messages
  to a track by frequency, as it does for the map's sub-bands.
- Browser engines read `/fpga-track/iq?slot=k&v=2` (the header adds the first
  sample's UTC, for the FT8 windows) and post nothing back; their decodes
  live in the browser's storage.
- `GET /tracks/text?id=N&after=SEQ`: an S3 decoder's text since SEQ (the last
  2048 characters kept), its lock, where it listens (RF), PSK's quality and
  CW's speed. The open card reads it while it is open.

## Steps

All of 0-4 are built (December 2026), with PSK, SSTV, the other MFSK modes
and the decoder options after them; 5 is later.

0. **The zoom bug:** a spot click sent the view back to the whole
   span. Two quick spot clicks made a double-click, which reset the view;
   now only a double-click on the scale does. The wheel also adds up its
   scroll and zooms one step per notch, so small scroll nudges do nothing.
1. **Tracks without new decoders:** the table on the S3 and its API, slot
   allocation by the order above, the tracks panel, promote, drawing a track
   on the waterfall, skip auto, the auto switch. Listening works per card.
2. **FT8 per track:** the S3/FPGA engine on the FT8 channel (one track), and
   the browser engine (ft8_lib WASM on a slot's I/Q) for any other FT8 or FT4
   track.
3. **Browser decoders for CW, RTTY and MFSK**, built from the web app's
   libraries into one module for the page (size checked against the page
   storage: 935 KB, 347 KB used).
4. **Recording:** the browser saves a track's I/Q as a WAV (complex, at the
   slot's rate) while the page is open.
5. Later: FPGA engines for other modes come with the multdec design
   (MODE-DESIGNS.md); recording without a browser needs storage the S3 does
   not have (an SD card).

## As built

- `main/tracks.c` (the table, NVS key `tracks`, `/tracks`), the scheduler in
  `main/fpga_track.c` (`tracks_alloc`, once a second).
- The page: `band.html`, `band.js` (the view), `tracks.js` (the cards,
  Detected, drawing, the settings in `localStorage`), `engines.js` (the
  browser decoders and recording, IndexedDB `band-view`), `decoders.js`
  (`firmware/esp32-cat-bridge/web/decoders.ts`, built with the WASM copies
  by `npm run build:bridge-decoders`), `ftworker.js`, `ft8lib.js/.wasm`.
- The browser's audio for a decoder: the track's centre mixed to 0 Hz, a
  129-tap low-pass to its half width plus 100 Hz, then up to where the
  decoder listens. FT8/FT4: the range's baseband kept per UTC window (15 s,
  7.5 s; a window under 80 % filled is skipped), then cut for ft8_lib,
  which hears 200 to 3000 Hz: a range up to 2.9 kHz is one piece with its
  low edge at 200 Hz, a wider one (up to 6 kHz) pieces of 2.8 kHz every
  2.6 kHz, each low-passed and moved down on its own; messages found in two
  pieces count once (the better SNR). SSTV: the centre at 1700 Hz (6 kHz
  slot up to 2.8 kHz wide). CW, RTTY, MFSK and PSK: the centre at a quarter
  of the slot's rate. For those four an AFC (2048-point FFTs, averaged)
  finds the type's tones inside the range (CW one, RTTY the mode's two,
  MFSK its 16 or 32, PSK an idle's two lines) and moves the centre onto
  them; PSK then holds the carrier itself (to a quarter of its baud), the
  comb only moving it while the squelch is shut. MFSK runs four decoders a
  quarter symbol apart and shows the one that reads best.
- PSK: `src/lib/psk` (BPSK31/63/125: a one-symbol Hann filter, the
  sampling point at the envelope's peak, the AFC from the squared symbol
  change, Varicode). SSTV: the web app's VIS and sync-timing detectors and
  line decoder (`web/sstv.ts`), fed 80 ms at a time (it finds about one
  sync a call); the picture shows as it arrives, and each finished one is
  kept (the last 12, JPEG in IndexedDB) under it.
- The S3's decoders (`main/sdec.c`, plain C, also built on a PC for its
  checks; `main/track_dec.c` runs them on the slots' samples every 250 ms):
  the same AFC on 512-point spectra; CW a boxcar envelope (50, 100 or 200 Hz),
  a threshold between the signal's and the noise's levels, the speed from the
  marks and the gaps inside a character (12 to 40 WPM from any start); RTTY
  the mark and space energies over a bit, the start bit's edge, Baudot with
  unshift on space; PSK as the page's, on complex samples. PSK's AFC (here
  and in the page) looks at the squared signal: one line at twice the
  carrier, whatever the data; it moves the decoder's carrier only when they
  disagree by more than a quarter baud, since half a baud off reads as locked.
- Offline checks (through `engines.js` itself, I/Q at the slot's rate):
  MFSK4-64 on the sigidwiki recordings, RTTY, CW and PSK31/63/125
  synthesised, and SSTV Robot 36, PD 120, Martin M1 and Scottie S1 from the
  web app's encoder all decode. The real Robot 36 recording in
  `test-samples` decodes straight at 6 kHz (72 of 240 lines), but band-
  limited its VIS is no longer found (its header has dropouts; the sync
  timing still finds the mode).
- Recording: float32 I/Q WAV (I left, Q right) at the slot's rate, kept in
  5 s chunks, the last 30 minutes.

## Decided

- Tracks live on the S3: shared by every browser, kept across reboots.
- Browser decoders stop with the page and start again when a page connects;
  their data stays in the browser, the tracks on the S3.
