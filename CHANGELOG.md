# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Release automation reads this file: when a branch is merged into `main`, CI
creates a GitHub release for the topmost `## [x.y.z]` section if that tag does
not exist yet. Add new entries under `[Unreleased]` while developing and move
them into a version section when cutting a release.

## [Unreleased]

## [0.35.0] - 2026-12-27

The web app gets the bridge's look and views (`doc/plans/web-app-ui/PLAN.md`):
the dark panels you can move, a QSO globe and glowing QSO lines on the map,
bridge-style contact cards grouped by country, a CQ answer button in the
decode table, and in every mode a waterfall with a rolling UTC ruler, FT
callsigns on the traces and markers in the mode's colour. Callsign colours
now come from where the station is, the same on the bridge's pages and in
the web app, and the bridge's `/ft8` and `/band` draw with the web app's
code. Web app 0.35.0; bridge firmware 0.17.0 and the FPGA designs unchanged
(only the bridge's pages changed: upload the storage image).

### Changed

- Waterfall, every mode: a rolling UTC ruler beside the 2D waterfall (marks
  every second, highlighted at 5, 10 and 30 s), its time lines rolling with
  the rows. 3D: the newest row at the far edge and the history falling
  toward you, deeper (128 rows), UTC marks along the side. FT shows its
  decodes' callsigns on the waterfall in their colours (2D and 3D) and starts
  slower so a whole transmission fits. Markers in the mode colours: RTTY's
  mark and space per session, CW's tones, MFSK's tones; SSTV marks its sync
  and image band.
- Bridge `/band`: the same ruler, and the FT decodes' callsigns on the 2D
  waterfall.
- FT Contacts cards look like the bridge's: the call with its flag, marks and
  age; country, locator, distance, bearing and SNR (best); the last message
  in colour. The card edge (and the map pin) is coloured by country by
  default; callsign, SNR, age, worked and distance stay as choices.
- FT decode table: a CQ shows its CQ mark, and ↩ after it queues the answer
  in the Transmit panel (shown while the panel can operate: call and grid
  set). Callsigns in messages have their place colour even before they are
  a contact.
- Bridge `/ft8` contact cards and map dots: coloured by country by default
  (a new "by country" setting beside track, SNR and age). Each country keeps one
  colour everywhere; the busiest FT8 countries get hues spread far apart, with
  Brazil's neighbours set apart from it, and the map key lists the countries
  heard with their flags. A browser that had chosen another mode starts on
  country once.
- Bridge `/ft8` globe: place names, borders and roads now lie flat on the
  ground as on a regular map, sharper as you zoom in, down to street level;
  only the stations' callsigns float. A new Map style (a dark street map)
  joins Satellite, Terrain and Outline. Satellite is sharper close up, and the
  layers are now Names and Roads. City lights fade as you zoom in to a region,
  and the night side is lighter there.
- Bridge `/ft8` globe: a new Streets style uses the flat map's own
  OpenStreetMap tiles, darkened the same way, so its detail builds up as you
  zoom just as on the flat map. It replaces the dark gray map.
- Web app: the bridge's look, first step (`doc/plans/web-app-ui/PLAN.md`,
  phase 1): its dark surfaces, lines and text inks as Tailwind colours
  (`bg-ui-card`, `text-ui-t2`…) in every mode, and its fonts, Inter and
  JetBrains Mono, served by the app (offline too). The header is the bridge's
  bar, with each mode's tab in its own hue (RTTY, SSTV and MFSK get their own
  hues beside FT8's, FT4's and CW's), and Start Decoding takes the mode's
  hue. Selected and primary controls use the bridge's blue accent; green is
  kept for states (live, CQ, levels).
- Web app: every mode's three columns are the bridge's movable panels. Drag
  a panel's ⠿ to move it, ⇔ puts it on a full row, ▾ collapses it to its
  header, and the gaps between panels still resize them. The layout is kept
  per mode in the browser; Reset layout in the toolbar puts the mode's own
  back. Panel titles and the How to Use, Privacy and Transmit sections use
  the bridge's small-caps headings.
- Web app FT Contacts: the map is now `[ Globe | Map ]`, as on the bridge's
  `/ft8` (`doc/plans/web-app-ui/PLAN.md`, phase 2). The globe draws every QSO
  heard as a glowing line from station to station, a light running from the
  sender for each message and a new QSO's line drawing itself from the
  caller; Satellite, Terrain, Streets (loaded from the internet) or Outline
  (offline), with names, borders and roads on the ground, day/night, rings
  round the selected station and the Maidenhead grid. The flat map gets the
  same lines and the grid. A QSO list beside both picks the lines (Ours, All
  live, None, or a row), and opening a card turns the globe to the station.
  The drawing code is framework-free TypeScript in `src/lib/views/`, for the
  bridge to share.
- Bridge `/ft8`: the globe and the flat map's QSO lines now run on the web
  app's drawing code (`spiffs_data/ui/views.js`, built from `src/lib/views`
  by `npm run build:bridge-views`), so both draw the same way; `ui/globe.js`
  keeps the page's controls, key and QSO list. Station dots near the globe's
  edge no longer sink half into the ground, and a QSO is marked ours once
  the station's call loads, even if its messages came first.
- Bridge pages: callsign colours come from the station's place, so stations
  close together get similar colours (the atlas in
  `doc/plans/callsign-colour/PLAN.md`), the same on `/ft8`, `/band` and the
  globe. A station whose locator isn't known yet takes its call area's or
  country's colour, muted, and gets its own colour as soon as a locator is
  heard; the spans already shown are recoloured in place. The locators heard
  are kept in the browser for 30 days. A contact card's callsign tells where
  its colour comes from.
- Web app FT contacts: the same place colours as the bridge. A contact's
  colour comes from its call area or country until its locator is heard,
  then from its locator; the locators are remembered in the browser for 30
  days, ADIF imports included.

### Added

- Bridge `/ft8` globe: a Grid layer, the Maidenhead locator grid drawn on the
  ground (fields, then squares, then subsquares as you zoom in, each with its
  name), offline too. The flat map has it too, with a Grid switch in its bar
  that shares the setting with the globe.
- Bridge `/ft8` flat map: the QSO list (Ours, All live, None) and the globe's
  QSO lines, glowing in their track's colour, with a light per message and a
  new QSO's line drawn from the caller. Clicking a QSO fits the map to its
  line. This works on the online map and on the offline outline.

### Fixed

- Bridge `/ft8` globe: the wheel zooms by the height over the ground, so close
  up it no longer jumps straight to the closest view, and it zooms on the
  point under the cursor. Station dots and rings sit closer to the ground
  close up, so they stay where they belong.
- Bridge `/ft8`: the online flat map no longer breaks when the page opens on
  it (Leaflet was started twice).

## [0.34.0] - 2026-12-26

The bridge's pages get a new dark look: `/band` with a time ruler and a 3D
view of the waterfall, `/ft8` with a globe of the QSOs heard (Satellite,
Terrain or Outline map), pages served gzip-compressed with their fonts. The
automation gets an answer queue, Listen for a contact's next CQ, FT4 next
to FT8, long callsigns, a TX track per mode and split TX; TUNE and voice by
hand from `/band`, FT8/FT4 on any frequency, ADIF export since the last
one; and the S3 boots without running out of internal RAM. Bridge firmware
0.17.0 (S3), FPGA ft8 design 0.32 (the Dock's LEDs as a wave; band 0.26
unchanged), web app 0.34.0 (no change of its own).

### Added

- Bridge (S3): a new dark look for the bridge's pages (plan:
  `doc/plans/bridge-web-ui/PLAN.md`). Same data, same controls, no new
  polls or sockets.
  - `/band`: header with a live pill, VFO steps and a Settings popover;
    track cards with the decoder (FPGA, S3, browser) and recent activity; a
    PSK Reporter card; a spectrum with peak hold; inferno or turbo
    waterfall; mode-coloured curtains; a crosshair readout with
    **+ Track**; a drawer with decodes (callsigns coloured, a click opens the
    station's card on `/ft8`), spots and waterfall settings.
  - A rolling UTC time ruler beside the waterfall, marks at 1, 5, 10 and
    30 s, that follows zoom.
  - A **3D** terrain view of the same waterfall (orbit, presets, surface,
    ridges or hybrid, track ribbons, picking).
  - `/ft8`: a **globe** (toggle with the map) with a thin glowing line per
    QSO, ours and other stations', a light running along it for each
    message; a new QSO's line draws itself from the caller to the station
    it calls. Opening a contact's card centres the globe and the distance
    rings on it and shows all its QSOs at once. Day and night, a QSO list
    and layers.
  - The globe's map: **Satellite | Terrain | Outline**. Satellite and
    Terrain are online, loaded by this browser: NASA's Blue Marble relief
    with the ocean's depth, or ASTER's elevation colours and hillshade
    (down to 31 m), sharper tiles as you zoom in, Black Marble city lights
    on the night side, and Natural Earth's borders, state lines, and
    country and state names, more as you zoom in. Outline is offline, the
    bridge's own outlines.
  - `/` in the same look. `/v2`, `/v2/band` and `/v2/ft8` redirect.
  - Pages are served gzip-compressed, with the Inter and JetBrains Mono
    fonts from the bridge (no internet needed). Flash the app before the
    storage image.

- Bridge (S3): QSOs with long callsigns (PI26SANTA, PJ4/K1ABC, up to 11
  characters). The ↩ by their CQ, the answer queue, Listen and the
  automation's callers take them; the QSO's messages carry one call hashed,
  as WSJT-X's (`<PI26SANTA> PU7FTW HI22`, `PU7FTW <PI26SANTA> -10`,
  `<PU7FTW> PI26SANTA RR73`), logged under the full call. A long call is
  answered only once the receivers decoded it as a callsign, so a free
  text's word is still refused; my call and the QSO's partner stay in the
  receivers' callsign tables meanwhile, so their hashed form decodes by name.

- Bridge (S3): listen for a contact's next CQ. The contact card on /ft8 has
  **Listen for CQ** (any track, or one it was heard on; its last CQ's by
  default): the automation answers that CQ at once, in the slot right
  after it, on the track it called on, its own waiting CQ giving way;
  during a QSO it goes first in line. The reply is encoded into a TX slot
  as soon as it listens. Answers by hand (↩) and the queue also go out on
  the track the CQ was heard on now, FT8 tracks past channel 1 included:
  the QSO's track takes the mode's channel while it runs. A CQ only the
  deep pass decodes (a weak station) counts too: that pass is often done
  within a second of the next slot, still in time for it.

- Bridge (S3): ADIF export since the last export. `/ft8`'s Log card has
  "Export ADIF since", filled in with the time of the last export (any time
  can be picked), an Export and an All button, and says how many QSOs are
  new since. `GET /ft8/log.adi?since=S&mark=1`; the plain `/ft8/log.adi`
  is still the whole log, unmarked.

### Changed

- Bridge (S3): track colours follow the mode: each mode has a hue and its
  tracks are shades of it, the same on `/`, `/ft8` and `/band`.

- Bridge (S3): the answer queue's replies go into the TX audio slots as
  soon as they are queued, and the bridge's transmissions play from all
  four slots, reused as needed (an empty one, then the one sent longest
  ago; never the one playing or the next). Its slots hold the message
  encoded, the samples made as it plays: the 404 KB of PSRAM slot 3 kept
  for FT8 samples is free. The bridge page's TX cache shows each slot in
  the colour of its track, with an FT8/FT4 tag and its state (next,
  playing, sent, staged).
- Bridge pages: a track has one colour on every page, /ft8's (its FT8 and
  FT4 tracks in order, then the others, `colors.js`): /band's track bands,
  cards and decoder boxes and the TX cache's stripes now use it too. Mode
  pills and the band map's detections keep the mode colours.
- Bridge (S3): a TX track per mode. `/ft8`'s Transmit card picks an FT8
  and an FT4 track (or Auto) for sends by hand and the automation's; the
  transmission keys on that track's dial (split), so a track drawn on any
  range, a DX window say, is where the station calls and answers. The FT8
  one takes FPGA channel 1 (the deep pass, the automation's decodes), the
  FT4 one channel 2. `POST /ft8/tx {"track_ft8":N}`, saved.
- Bridge (S3): FT8 and FT4 go out on any frequency. The dial fence
  (7.074/21.074 MHz, FT4 7.0475/21.140) is gone: a transmission keys on the
  receive dial, or split on the FPGA channel its mode decodes on, wherever
  that sits. The "nothing decoded in 10 minutes" refusal and the
  automation's quiet-band waits (FT8 with the schedule on, FT4 always) are
  gone too: a CQ goes out on a silent band. TUNE and voice by hand
  likewise take any frequency (they were held to 40 m and 15 m). The 7 s
  gap between RF transmissions and the 48 kHz split reach stay.
- Bridge (S3): each `/iq-passband` client has its own passband (two at most),
  with its own centre, rate and gain, set by a text message on its socket.
  Two `/band` pages listen to two signals; before, the S3 had one passband
  and the last page to pick a signal moved everyone's (and a page on SSB
  silenced one on AM). `/band` no longer posts `/iq-config` to listen, keeps
  one socket from signal to signal, and says so when both places are taken.
  Clients that set nothing (the web app) follow `/iq-config` as before. A
  passband without a client costs nothing (DSP load 22 % idle, was 31 %);
  two cost 44 %, the second's filter in PSRAM.
- Bridge pages (`/`, `/ft8`, `/band`, tracks, Tang): no confirmation dialogs.
  Transmit, answer, automation, TUNE, TX control, I/Q, restart, Wi-Fi,
  sample rate, input mode, CAT log/baud, radio update, track delete/clear
  and FPGA design loads act at the click; a browser dialog stopped the
  page's polling and drawing while it was open. The NTP server is typed
  in place, a refused design load shows under the design line, and the
  radio update's notes sit next to its button.
- Bridge (S3): the `/band` waterfall reaches the window's bottom (240 to
  1200 rows; was 440 rows), and follows window resizes and panel moves.

### Added

- Bridge (S3): an answer queue in automation. The ↩ by a CQ no longer
  waits for the QSO in progress: the station goes in line (8 at most)
  and is answered in order as the bridge goes idle, in the other parity
  of its latest CQ heard. One heard working someone is passed over until
  it calls again, one not heard for 5 minutes is dropped, and no CQ goes
  out while anyone waits. `/ft8` shows the queue under the automation
  line: its places taken out of 8, then a card per station in order (mode,
  grid, SNR, how long ago its CQ was heard, a ×), the next one answered
  outlined and the busy ones dashed; queued CQs are marked in the list.
- Bridge (S3): the RGB LED runs through a full rainbow while the radio is
  keyed (any transmission, dry runs too); a PA emergency still outranks it.
- Bridge v3 FPGA (ft8 0.32; 0.30 and 0.31 were built without the DDR3 by mistake): the Dock's LEDs are a
  wave in place of the I2S blink and the PLL light (LED0/LED1, on the
  DONE/READY pins, show the configuration first): rolling while the radio is keyed, a dot
  sweeping fast during a quick decode and slowly during a deep pass on the
  FPGA's engines, off when idle. The S3 sets the mode in CONTROL bits 3:2.
- Bridge (S3): a contact card on `/ft8` (mine too) shows consecutive
  repeats of a message once, with a ×N counter; hovering the row lists
  every time (and SNR).
- Bridge (S3): FT4 in automation, alone or with FT8. A second sequencer
  works FT4 on the S3's FT4 track (7.0475 or 21.140 MHz, its FPGA
  channel's dial, split TX), answering three slots on since an FT4 decode
  lands about 3 s after its slot. With both modes on, one QSO runs at a
  time across them (the other mode listens meanwhile) and CQ goes out in
  FT8, FT4 or both taking turns, a CQ kept out of the other mode's reply
  slot. The ↩ by an FT4 CQ answers it, with automation or by hand; the
  transmit panel sends FT4 too (`POST /ft8/tx` `"mode":"FT4"`). FT4 QSOs
  are logged as MFSK/FT4, and the log on `/ft8` has a Mode column. The
  RF rule is now 7 s after the last key-up (was 20 s after the last
  key-down): the same for FT8, every other slot for FT4.
- Bridge (S3): `POST /ft8/log` `"replace":true` corrects a logged QSO (the
  older record of the same call and start is voided).
- Bridge (S3): the `/ft8` automation panel's Hz, CQ half and Dry change a
  running session at once, and the transmit panel's Hz and Dry change the
  hand transmission waiting for its window (re-synthesized, up to 3 s
  before it). While either runs, its inputs show the bridge's own values
  and the automation line names its Hz and CQ half. `POST /ft8/log` writes
  a QSO by hand.
- Bridge (S3): `/ft8` has my own card in Contacts, first and in its own
  colour, with what this station sent (each message once on its way, dry
  runs marked). A callsign anywhere on the page (messages, stations, PSK
  spots, the log, the transmit and automation lines) opens its card, the
  Contacts panel expanded; one the filters hide, or not heard here, too.
  Automation is an on/off toggle, with a Stop that only interrupts the
  transmission going on; both Stops are greyed out when nothing is sent.
  The transmit and automation Hz and Dry are kept in the browser.

- Bridge (S3): `/inform`. Something on the LAN POSTs there about once a
  second (a TR-069/CWMP client's path; not this project's). POST answers
  404 and logs the sender once a minute (address, User-Agent, the device
  its Inform names); GET shows the last one.

- Bridge (S3): split FT8 transmissions, the web app's Fake Split on the
  bridge. The FPGA receiver keeps the radio's dial away from the FT8
  sub-band (7.050 for 7.074); a transmission, and TUNE, now moves the dial
  to the FPGA FT8 channel's dial before its window, read back from the radio
  or nothing keys, and back right after key-up. The receive side keeps the
  receive dial meanwhile, a reboot mid-transmission restores it, automation
  watches the receive dial and logs the TX dial, and band changes park the
  dial on the receive dial. Before, TX was refused unless the dial itself
  sat on 7.074 or 21.074 MHz.
- Bridge (S3): TUNE by hand (`POST /tune`), a button on `/ft8` and on
  `/band` (on the FT8 dial, or on an SSB signal's carrier): the 5 s CW tune
  carrier for the antenna tuner, as automation's, without starting it.
- Bridge (S3): voice on `/band`. An SSB track or spot has a Talk section:
  the PC's microphone through the browser, streamed to the bridge, and a
  hold-to-talk button (or Space) that keys the radio on the signal's
  carrier in its sideband (`POST /voice-tx`: the dial hops there and back,
  each step read back). Dry by default (diagnostic mode); 3 s without the
  page's keep-alive or 2 minutes end an over; anywhere on 40 m or 15 m
  within reach of the receive dial, with no on-air prompt. The radio's TX
  audio report is shown after each over.
- Bridge (S3): Talk has USB and LSB buttons. The voice goes out on the
  sideband last chosen for the signal, there or by listening to it (the
  Listen menu, the listening bar), so what is heard is what is sent; the
  carrier moves with it (an SSB track: its top edge on LSB, its bottom on
  USB). Before, Talk took a spot's side from the band only.

### Fixed

- Bridge (S3): a crash in lwIP (a null per-thread semaphore) with internal
  RAM exhausted: each transmission and test tone made a task with a 4 KB
  internal stack. One playback task, its stack in PSRAM, is made at boot.
- Bridge (S3): a reboot shortly after boot: the FPGA monitor could find
  the demodulator before its lock existed, and the FT4 receiver's first
  read took a null lock (the LDPC engine had the same race).
- Bridge (S3): routes missing after a boot (`/tracks`, `/fpga-track`,
  `/ft4`, `/fpga-demod`...: the band view showed no tracks). The end of
  bringup has next to no internal RAM, with the pages reconnecting at
  once, and a route refused for memory stayed missing. Clients are let in
  only once bringup is done (a connection before is closed at once; the
  pages poll again), and every route tries again for up to 10 s, a
  failure logged with its reason.
  Tasks with their stack in PSRAM try again the same way (their control
  block is internal: the tracking slots' task failed, and with it the
  FPGA FT8 channel and automation's start).
- Bridge (S3): the ↩ by a CQ answered words that are not callsigns
  (EN35UARL), sending a message no standard FT8 message
  carries. The sequencer and the ↩ by a CQ take only callsigns a standard
  message carries (a one- or two-character prefix, the area digit, up to
  three letters, /P or /R).
- Bridge (S3): a QSO started without the station's grid (a report-first
  answer) was logged without one. The sequencer remembers the grids it
  hears (the last 96 calls) and logs the one from the station's CQ.
- Bridge (S3): the FT8 deep decoder never ran while automation was on.
  Automation decodes each window early (14 s) so a reply starts on time,
  and the deep pass was skipped for any decode before 14.9 s, so
  automation and the `/ft8` page got ft8_lib's quick decodes alone (about
  half of what the deep pass finds) and a late reply never reached the
  next decision. The deep pass reads the whole window's samples itself:
  it now runs after the early quick decode too.
- Bridge (S3): "no PSRAM for the FT4 decoder". FT4 took and gave back
  ~0.7 MB every 7.5 s slot and at times found no block for it. Its two
  biggest buffers are now the FT8 deep pass's (the two already took
  turns), one pair taken at boot; `GET /ft8/decodes` counts a deep pass
  without its buffers in `deep.no_memory`.
- Bridge (S3): the QSO log logged nothing. A QSO's ADIF record is about
  300 bytes and the log's slots held 244, so every completed QSO was
  refused (the `/ft8` log stayed at "No QSOs yet" after real QSOs), and
  the formatter wrote past its buffer while trying. Slots are 512 bytes
  now (2048 records; the log was empty, so nothing moves), and the record
  is built by `main/qso_adif.c`, which refuses one that does not fit
  without writing past it, with a host test (`test/qso_adif_test.c`).
- Bridge (S3): the first transmission after a boot could fail with "TX
  slot 3 is busy, or out of PSRAM": its ~1.2 MB audio buffer was taken as
  the window began, while the deep decoder holds most of the PSRAM. It is
  taken at boot now, and kept (as it was after a first transmission).

- Bridge (S3): automation did not answer a reply that only the deep
  decoder found (a third of the messages, seconds after the quick ones).
  A window's late messages were merged into the next window's decision,
  which picks a transmission in the sender's own half of the minute, so
  the sequencer skipped them; the QSO went on calling as if unanswered
  (PT7BI's report sent twice, never answered). They are now kept per half
  of the minute and merged 30 s on, where the reply can go out.
- Bridge (S3): automation takes up a station calling it at any time, not
  only right after its own CQ (one still sending its report after the
  QSO was dropped here is carried on), and answers a caller that begins
  with a report (no grid) with R+report, as WSJT-X does, instead of a plain
  report. Always in the other half of the minute from the caller.
- Bridge (S3): `/ft8`'s Send with "Window: next" to a station heard goes in
  the other half of the minute from that station's last window (it does
  not listen while it sends); before, simply the next window.

- Bridge (S3): the POST handlers read true/false only when written without
  spaces (`"on":true`): `{"on": true}` from a script was refused or taken
  as absent (`"dry": false` stayed dry). They now take any spacing
  (`main/json_flag.h`).

- Bridge (S3): `/band` showed SSB signals at their middle, which no radio
  dial reads. Spots, tracks, the map's signals, the list and the listening
  bar now show an SSB signal at its carrier with its sideband (LSB: the top
  edge, USB: the bottom), the carrier listening and Talk use; other kinds
  keep their middle. An SSB track's edge by the carrier is now the carrier
  itself: setting or dragging it to 7.065.000 hears 7.065.000 (it heard
  300 Hz past the edge, so a voice set by its edge sounded off). A track
  made from a spot keeps the spot's carrier; from the map's signal or a
  drawn range, the carrier ~300 Hz past the voice.
  FT8, FT4 and JS8 tracks and sub-bands read as their USB dial (the
  bottom edge, "7.074.000 USB"), not their middle.

- Bridge (S3): the dial the bridge knows came also from `FA` set commands
  going to the radio (its own and clients'), so a read-back could never
  fail and the bridge could show a dial the radio was not on. It comes
  from the radio's reports only now.
- Bridge (S3): FT8 TX was refused with "out of PSRAM" once the FPGA store
  and the passbands had taken their share: the GFSK synthesis needed
  1.2 MB at once (an 829 KB phase array, the audio, then a copy into the
  TX slot), against 592 KB free. The phase is summed per sample now and the
  audio is synthesized straight into the slot: 404 KB, bit-identical output.

- Bridge (S3): firmware and page uploads (`/ota`, `/ota-storage`) failed
  with "failed to allocate receive buffer" when many pages were open: their
  4 KB buffer came from internal RAM, whose largest block was then 4096
  bytes. It comes from PSRAM now.

## [0.33.0] - 2026-12-13

The ft8 design 0.29 runs the deep decoder's demodulator on the FPGA, from a
channel store in DDR3; the S3 decodes FT4 from the ft8 design's channels 2
and 3, reports every FT8 channel and FT4 to PSK Reporter, and `/ft8` gets a
world map and contact cards; `/band` listens to AM. Bridge firmware 0.16.0
(S3), FPGA ft8 design 0.29 (band 0.26 unchanged), web app 0.33.0 (no change
of its own).

### Added

- Bridge: AM listening on `/band`, for the broadcasters of 41 m. A waterfall
  spot has AM (10 kHz) beside SSB, and a map signal heard through the S3 has
  it in its mode list: the S3's passband runs at 24 kHz, and the page takes
  the envelope less the carrier. Listen only: no tracks or decoders for it.
  Listening through the S3 (any mode) now keeps the passband's gain out of
  clipping: a strong carrier at the fixed +24 dB was cut flat (97 % of a
  -21 dBFS broadcaster's samples), its AM gone and an SSB voice distorted.
  The page lowers it 12 dB when the frames clip and raises it 6 dB after 3 s
  under -18 dBFS (0 to 42 dB).

- Bridge: FT4 on the S3. An FT4 track set to the S3 engine takes FT8 channel 2
  or 3 of the ft8 design. The S3 reads each 7.5 s slot's samples from the
  FPGA's DDR3 and decodes them (`main/ft4_deep.c`, `main/ft4_rx.c`): ft8_lib's
  quick decode, then a deep pass with Costas sync on the samples, WSJT-X's
  bit metrics, BP, an a-priori CQ try, OSD and a second pass after
  subtraction (161 decodes on 163 slots of 40 m against `jt9`'s 134). Its
  slots show on `/ft8` with an FT4 tag, and its spots go to PSK Reporter as
  FT4. `GET`/`POST /ft4` has its figures and settings; `GET /ft4/iq` gives a
  slot's samples to the PC model (`fpga-bridge-v3/model/ft4_dec.c`). Receive
  only; the FT4 and FT8 deep passes take turns in the PSRAM.

- Bridge: a world map and contact cards on `/ft8`. Every station heard
  becomes a card (country, locator, distance and bearing from the station,
  SNR, messages, tracks; CQ, PSK Reporter and QSO marks), kept in the
  browser for 24 hours. The map places them, coloured by track, SNR or age,
  with great-circle paths from the station's locator and the night side:
  Leaflet with OpenStreetMap tiles from the internet, or an offline outline
  map from the bridge (`geo.js`, by `scripts/bridge-geo.mjs`), which the page
  falls back to when Leaflet cannot load.
- Bridge: collapsible, movable panels on the control page, `/band` and
  `/ft8` (`panels.js`): drag a panel by its grip, to another column too,
  set it full-row or collapse it; kept per page in the browser, with a
  Reset layout button.
- Bridge: a PSK Reporter card on `/ft8`: reporting on/off, the call and
  grid it reports as, an antenna setting, the counts and the next packet,
  a test send, the recent spots (queued or sent) and a link to PSK
  Reporter's map; the Stations list marks the calls spotted, and `/band`
  shows a one-line state that links to the card. The bridge also reports
  FT8 channels 2 and 3 now, at their track's dial, each call once per band,
  and no longer reports the deep decoder's hint matches.
- Bridge: the station locator takes 6 characters (`POST /ft8/station`,
  checked): FT8 messages carry the first 4, PSK Reporter gets all 6.
- Bridge v3: the deep decoder's demodulator for the FPGA (`ft8_demod.v`):
  it reads a candidate's samples from DDR3, mixes
  and downsamples them in two FIR stages (64 and 65 taps, to 200 Hz),
  runs the coarse and fine sync and writes the 79×8 symbol DFTs back to
  DDR3, about 2.5 ms a candidate. The model's integer path
  (`ft8d_ds_mode 3` in `ft8_deep.c`, `--ds 3` in `ft8_wfdec`) decodes 246
  messages on 24 recorded windows against the FFT path's 247;
  `tb_demod` checks the RTL against it bit for bit.
- Bridge v3, ft8 design 0.29: the demodulator in the build (`dm_link.v`),
  run by the S3 for the deep decoder's first pass (`fpga_demod.c`,
  `GET/POST /fpga-demod`): the S3 finds the window's samples in the DDR3
  by matching a run of them, starts each candidate and reads back its
  79×8 DFTs through a streaming DDR3 reader; the second pass, on the
  samples after subtraction, stays on the S3. `ft8_wfdec --dm-emu` runs
  the same calls on the PC model. On air its downsampled samples equal
  the model's bit for bit and the first pass decodes through it (6
  messages on a window the PC also decodes 6 on), about 3 ms a candidate
  on the chip and 10.4 ms a call on the S3. Its sums of products are Gowin
  DSPs put down by hand (`dm_macc.v`) or adders in logic: the DSPs the
  synthesis inferred for them gave 0 or a run's last product alone on the
  chip, though simulations of the same Verilog were right; `tb_demod`
  runs on Gowin's own model of the DSP. The 0.29 build misses its clocks
  by 0.28 and 1.03 ns at worst and works on the board.

### Changed

- Bridge pages: they use the browser's whole width (no centred column).
- `/ft8`: the decode time as three tiles, the quick decode, the deep pass and
  the total, each with its mean; the decode-time chart stacks the deep pass
  on the quick decode.
- Bridge (S3): `/ft8` is the view of every FT channel the bridge decodes
  itself: channel 1 (quick, then deep) and channels 2 and 3 (quick), each
  message tagged with its track, a filter per track, and a separator per
  window with each track's count. Channel 1's quick decode now shows about
  2 s after the window and the deep pass's messages replace it a few
  seconds later (`/ft8/decodes`: per window `ch`, `track`, `mode`,
  `pending`; per message `via`). Tracks on the browser decoder are not
  included; answering a CQ stays on channel 1.
- Bridge (S3): `/band`'s list of free decoder places is a panel of boxes
  (FT8 channels, S3 decoders, tracking slots), each with its track's
  colour and title or marked free; a click opens the track. `/tracks`
  lists the tracks on the S3 decoders (`capacity.s3.tracks`).
- Bridge v3, the ft8 design: ft8_multi's delay lines and channel rings
  packed into fewer block RAMs (20 from 26), its sine table read from
  `wf_sin.hex`; a channel store (`ch_store.v`) writes the channels'
  samples to DDR3 in groups of 8 instants, with a client port for reads
  and writes (not in the build yet).
- Bridge v3, ft8 design 0.28: the channels' samples go to DDR3 through
  the channel store, and ft8_multi's FFT reads each window back from it
  (`ch_win.v`, a 512×36 buffer filled 64 instants at a time; `ch_arb.v`
  shares the store's client port), in place of the per-channel rings; the
  LDPC engine's edge memories and the OSD engine's tables moved from
  distributed RAM into one block RAM each (LDPC 1,079 to 835 LUTs, 117
  to 15 SSRAM). The design fills 63% of the chip and meets timing at
  110 MHz. On air it makes 187 rows a window on all three channels, and
  the deep decoder's BP and OSD run on the packed engines (0 errors).

### Fixed

- Bridge: the deep FT8 decoder's OSD sorted with a comparator shared by its
  two workers (a race); each sort now carries its own values.
- Bridge: an OTA image that found no internal RAM to mark itself valid at the
  end of bringup tries again for 30 s instead of rolling back on the next
  reset.
- Bridge v3, the ft8 design: reads from the channel store crossed DDR3
  pages. A command's beats stay in their 128-beat page on this
  controller (the column wraps), so since 0.28 a 64-beat window read
  starting inside a page brought back beats from two places. The store
  now splits each read into commands of 2^k beats inside a page (another
  length stops the controller returning reads at all); `tb_demod`'s DDR3
  model enforces both rules.
- Bridge v3: the ft8 builds' timing constraints. A Gowin project keeps a
  single SDC, so adding the LDPC one had dropped the clock groups and
  clocks of every ft8 build since 0.24; the build now merges them into
  one file per design.
- Bridge (S3): the deep decoder skipped every window once the receiver's
  hint buffer was in ("0 of 0 candidates, passes 0"): each pass needed
  1.15 MB of PSRAM at once for its 48,000-point FFT, more than the largest
  free block. The spectrum is now made from two 24,000-point FFTs (the
  even and the odd samples) combined in place: 768 KB a pass, the same
  decodes.

## [0.32.0] - 2026-12-11

Bridge v3: a Tang Primer 20K FPGA in the station (`firmware/fpga-bridge-v3`,
`doc/plans/bridge-v3/`), with the **band** design 0.26 (the full span, the
band map, tracking slots) and the **ft8** design 0.27 (three FT8 channels,
BP and OSD for the deep decoder), switched from the browser; the S3's band
view with the operator's tracks. Bridge firmware 0.15.0 (S3), web app 0.32.0.

### Added

- Bridge v3 (FPGA design 0.5): the FT8 channel in the FPGA (mixer, CIC,
  FIR to 3.2 kHz, ft8_lib's spectrogram every 80 ms) and its samples
  queued for the S3; the S3's receiver decodes it twice: ft8_lib's quick
  decode for the automation, then a deeper decoder (`ft8_deep.c`:
  WSJT-X-style demodulation, OSD on BP's sums, a-priori CQ, the expected
  messages of the last window's QSOs, subtraction and a second pass).
  On 56 test windows it finds 495 of the 544 messages WSJT-X's jt9
  decodes, and 43 that jt9 cannot (stock ft8_lib: 248). `POST /ft8/rx`
  `source` and `deep`; `GET/POST /fpga-ft8`, `/fpga-ft8/wf`, `/fpga-iq`,
  `/fpga-reg`.
- Bridge v3: the S3 notices a reloaded FPGA (its sample queue found off)
  and sets the FT8 channel up again (`fpga_resets` in `GET /fpga-ft8`);
  an FPGA without the channel at boot (the older design in its flash) is
  looked at again every 5 s, so a design loaded later is picked up;
  the deep decoder's own messages reach PSK Reporter, and the automation
  adds them to its next window's decision (a weak reply moves a QSO on);
  the station display's SPI clock can be slowed from register 0x40, and
  its chip select now frames each byte (the panel stayed white with it held
  low through the init: one stray clock edge on the wires shifted every
  byte after it).
- Bridge v3 (FPGA design 0.6): the station display's text views and the
  Dock's keys. The FPGA draws a 40 × 40 text plane above and below the
  waterfall or over the whole screen; the S3 fills it (`fpga_view.c`): the
  dial and UTC, receiver figures, the waterfall's frequency scale, the
  newest decodes, a status page. S1 changes the view, S2 the zoom, S3 the
  dB range, S3 held moves the waterfall; the choices are saved.
  `GET/POST /fpga-view`.
- Bridge v3 (FPGA design 0.7): the station display in landscape (the
  waterfall sweeps across all 256 bins) and 128 glyphs the S3 defines.
  The S3's views get boxes and rules, a frequency ruler with ticks and
  coloured markers (TX, VFO, dial, the stations heard), the VFO, and the
  decodes newest first, grouped by window. A new band view shows up to the
  whole 96 kHz; S2/S3 move it, held zoom it, and moving past the I/Q band
  moves the radio's VFO (put back on leaving the view). S0 changes the S3
  LCD's view. The SNR of the deep decoder's messages is now measured
  before the subtraction (no more -30 dB), calibrated against jt9.
  `GET /fpga-view/screen`.
- Bridge v3 (FPGA design 0.9): FPGA updates without USB. The FPGA writes
  its own configuration flash; the S3 takes a new image over Wi-Fi
  (`POST /fpga-ota`, `make ota-bridge`), verifies it by CRC, and it starts
  at the Dock's reconfigure key. `GET /fpga-flash`, `POST /fpga-link-test`
  (the SPI link is clean up to 13.3 MHz).
- Bridge v3 (FPGA design 0.10): the core board's DDR3 (128 MB) through
  Gowin's controller, and a bench the S3 runs (`POST /fpga-ddr`): 1.48 GB/s
  read, 1.22 GB/s write, 251-452 ns latency, the whole 128 MB written and
  read back without an error.
- Bridge v3 (FPGA design 0.11): the last 60 s of I/Q in the DDR3 as a ring
  (46 MB of 128); `GET /fpga-ring`, `GET /fpga-iq-clip?seconds=S&ago=A`
  (a WAV with its first frame's UTC).
- Bridge: FT8 dial lock (`POST /fpga-ft8 {"lock":true}`): decoding stays on
  the FT8 dial while the radio's dial is turned (the FPGA channel follows the
  VFO within ±40 kHz; the VFO is read once a second). PSK Reporter spots now
  carry the FPGA channel's dial (they were 5 kHz low: VFO + audio).
- Bridge (FPGA design 0.12, S3): the station display's callsigns in the web
  app's colours (the same hash), a contrast control (S1 held: range and a
  black level above the noise floor), the waterfall band cleared at each
  layout. `GET /fpga-iq-clip?...&bits=16`.
- Bridge v3 (FPGA design 0.14, S3): the S3 reads the full-span monitor's
  spectrum (MON_PTR, port 3, no RAM added) and maps the span from it:
  `GET /fpga-monitor` lists the signals with their SNR, how much of the 15 s
  window they are on and their kind (FT8, FT4, carrier...), and the FT8/FT4
  sub-bands. The FPGA image upload sleeps now and then (over a fast link
  it starved core 0's idle task: the task watchdog reset the S3).
- Bridge v3 (FPGA design 0.15, S3): I and Q can be swapped at the FPGA's
  input (CONTROL bit 0), for the ring, the monitor and the FT8 channel; the
  S3 keeps the choice (`POST /fpga-ft8 {"iq_swap":true}`, shown in
  `GET /fpga-ft8`) and sets it after every reload. The uSDX's tap gives a
  mirrored spectrum now that its Q works: swapped, the FT8 channel decodes
  again. `/fpga-iq-clip` and the FPGA image upload run below core 0's other
  tasks (long clips and uploads reset the S3 through the task watchdog).
- Bridge v3 (FPGA designs 0.18-0.19, S3): full-band monitoring. Four
  tracking slots in the FPGA (12, 6 or 3 kHz channels into DDR3 rings, a
  gain each from 0.19) follow signals: exact frequency, SNR, width, level,
  drift. A band map named from the band plan (IARU Region 2) and the modes'
  fixed widths: FT8/FT4/JS8/WSPR sub-bands, SSB voice, CW, data, carriers.
  The `/band` page: the full-span waterfall, the map's signals as markers,
  a details panel, tracking, and listening (USB, LSB, CW demodulated in the
  browser). The station LCD is left out of the board build (the chip is
  full). The monitor, tracker and FT8-channel endpoints answer other origins
  (CORS); the FT8 receiver no longer loses audio while its deep pass runs.
  Designs switched from the browser: the FPGA's flash in 1 MB slots, a
  catalog on the S3, and `/mode` copies a kept design over the boot slot
  (14-17 s) for the Dock's reconfigure key to start (designs 0.23: CAPS and
  KIND tell the S3 what each has; `bandlcd`, the band design with the
  station display). The ft8 design's first piece (0.24): an LDPC engine in
  the FPGA for the deep FT8 decoder's belief propagation, bit for bit its
  integer model (which decodes as many messages as the S3's floats on
  recorded windows), ~0.6 ms a call. A finer waterfall: every spectrum (47 a second, Speed on the page), and
  at spans of 6 kHz or less a tracking slot drawn as the waterfall (down to
  1.5 Hz bins).
- Bridge v3 (FPGA design 0.26, S3): the monitor's common-mode canceller.
  Lines the radio makes after its mixer (the uSDX's 7812.5 Hz processing
  rate, supply noise) land on I and Q alike and show at both +f and -f; a
  station through a working I/Q path does not. Per bin pair the FPGA learns
  how the mirror is locked and scales that part down, so the waterfall and
  the band map lose the radio's own lines and stations pass. On recorded
  I/Q: the 7812.5 Hz line 22 dB over its floor to 0.5 dB, the floor 12-40 kHz
  out 15 dB lower, FT8 decodes unchanged. Off by default: the band page's
  "Clean radio noise", or `POST /fpga-monitor {"cmc":true}` (saved; CONTROL
  bit 1, CAPS bit 7).
- Bridge (S3): the band map's digital sub-bands sit on exact edges: a known
  window's own (FT8 on 40 m: 7.074.000-7.077.000, no longer the bins'
  7.073.992-7.077.015), a cluster found elsewhere widened to the whole kHz
  around it, and sub-bands of one mode that touch merged into one (FT8
  signals just above the window no longer show as a second sub-band). The
  band view's scale is a ruler: labels spaced to the width, minor ticks
  and a taller half step between them.
- Bridge (S3): tracks on the band view (`doc/plans/bridge-v3/TRACKS.md`).
  The user keeps up to 12 tracks on the bridge (`GET`/`POST /tracks`,
  saved): a title, a type (FT8, FT4, JS8, WSPR, SSB, CW, RTTY, MFSK16,
  data, unknown), an RF range up to 6 kHz, the origin (drawn or a promoted
  map signal), follow, skip auto, a decoder and its engine, and record.
  The S3 hands out the tracking slots: the tracks first, then the zoom,
  then auto tracking, which leaves the tracks' ranges alone (skip auto, or
  holding a slot; each slot
  names the track it serves). The page: the tracks as cards on the left
  (one open at a time, with the signal's details, its slot, listening and
  its settings), the map's other signals under them with Track it, ranges
  drawn over the waterfall (Shift-drag makes one at any zoom; an open
  track's edges drag), the auto tracking switch. Decoders: FT8 on the S3's
  FT8 channel (its dial moved to the track) or with the FPGA's LDPC (the
  ft8 design); in the browser, on the slot's I/Q, FT8/FT4 (ft8_lib's WASM)
  and CW, RTTY and MFSK16 (the web app's decoders, with an AFC inside the
  range). The browser can record a track's I/Q (a float WAV, 30 min kept);
  decodes, recordings and the view's settings stay in the browser.
  `/fpga-track/iq` gives the first sample's UTC with `&v=2`; a slot keeps
  2.7 s at 12 kHz.
- Bridge (S3): more decoders on the band view's tracks, in the browser:
  PSK (BPSK31/63/125, a new `src/lib/psk`), SSTV (the web app's VIS,
  sync-timing and line decoders; the picture shows as it arrives and the
  last 12 are kept, to download) and MFSK4 to MFSK128. Each type's options
  are kept with the track (`decoder.opts` in `/tracks`): CW speed and
  filter, RTTY mode (45 to 75 Bd, 170 to 850 Hz) and reverse, the MFSK and
  PSK mode, the SSTV mode or auto. FT8/FT4 tracks wider than 2.9 kHz are
  decoded whole (in 2.8 kHz pieces, messages counted once). A card's ✕
  deletes its track; the settings stay inside the card. FT messages show
  each callsign in its colour, the FT8 page's and the web app's
  (`callcolor.js`, shared). The waterfall draws with WebGL2 when the
  browser has it (the rows kept on the GPU, a pan or zoom one draw; canvas
  2D otherwise, `?gl=0`). The header's Set tunes the radio over CAT
  (`POST /ft8/radio`). `/tracks` refuses a change that no longer fits its
  NVS entry. The band map keeps a known window's edges, less a first or
  last kHz with nothing in it.
- Bridge (S3): the S3 decodes CW, RTTY and PSK tracks itself, with no page
  open (`main/sdec.c`, one decoder a tracking slot; the text at
  `GET /tracks/text`). Each S3 and FPGA decoder is one mode at a fixed cost,
  so `/tracks` gives each engine's places (`capacity`) and the band view
  shows how many are free. PSK's AFC, here and in the browser, now finds the
  carrier from the squared signal, so a PSK31 signal 20-60 Hz off the
  range's centre locks (before, more than a quarter baud off did not, or
  locked half a baud off and read nonsense).
- Bridge (S3): tracks say "no tracking slots in this FPGA design" (or "no
  FPGA") when the running design has none, instead of an empty state, and
  an FT8 track on the S3 or FPGA engine takes the FT8 channel without them
  (the ft8 design has the channel and LDPC but no slots: its track was
  never scheduled).
- Bridge (S3): the band view shows the running FPGA design under Tracks
  (what it has; "no tracking slots" in the ft8 design) and loads another
  from the FPGA's flash (the copy and check, then KEY4 starts it). The
  capacity line counts no slots in a design without them, and a track out
  of reach says so before saying there are no slots.
- Bridge (S3): the band view's header bar while listening shows ♪, the
  track's title and frequency (a click opens it), and USB/LSB/CW tags (a
  click switches the mode) and ■ to stop; before, any click stopped. The
  ruler's FT8/FT4 bracket takes the edges of the track that covers it.
- Bridge v3 (FPGA design 0.27, the ft8 design): three FT8 channels
  (`ft8_multi`). One mixer, CIC, FIR and FFT serve all three; each channel
  has its own NCO, CIC state, delay line and sample ring. Each channel's rows
  match `ft8_chan` at its NCO bit for bit (`sim/tb_ft8m.v`). Channel 2 takes
  its window 1.25 ms after channel 1, and channel 3 2.5 ms after, so the
  shared FFT never reads a sample that has been overwritten. A row carries
  its channel at byte 902. FT8_CTRL with bit 7 set picks a channel for the
  OFS/NCO bytes in the same write; reading FT8_CTRL gives the number of
  channels. The ft8 design drops the DDR3 and the I/Q ring (`CFG_NO_RING`;
  only the monitor and the tracking slots read them), and the build leaves
  their pins and clocks out of the constraints: 46 of 46 block RAMs, 60% of
  the logic, timing met at 108 MHz.
- Bridge (S3): each FT8 track decoded on the S3 or the FPGA gets its own
  channel. Channel 1 goes to the first track on the FPGA engine (else the
  first FT8 track); it feeds the deep pass and the automation. Channels 2
  and 3 follow the next tracks' dials and get ft8_lib's quick decode after
  the window's own. `/ft8/decodes` reports them under `channels`, each
  window with its dial, and the band view matches their messages to the
  signals. Capacity counts the FT8 channels. The channel I/Q ring is now
  41 s (was 82) to make room for the new channels' rows, and `/ft8/decodes`
  replies from a fixed buffer.
- Bridge (S3): the band view without the FPGA monitor (the ft8 design) draws
  its waterfall from the S3's own spectrum of the I/Q (`/iq-spectrum`, 4096
  bins, about 10 rows a second), its floor flattened like the monitor's;
  the badge reads "Live · S3". The S3 now notices a reload into a design
  without the monitor (band to ft8 on KEY4): the monitor used to stay
  "active" with no rows, and the waterfall stayed empty.
- Bridge (S3): the LEVELS view's bottom line gives the I/Q correlation, with
  OK, HIGH or BAD: near 0 on a healthy input, high when I and Q carry the same
  thing (a lost ground or contact on the I/Q lines). `POST /iq-tone
  {"hz":N,"amp":0..1}` plays a quadrature test signal from the PCM5102A (cos
  on the left, sin on the right; a negative `hz` is the other sideband) for a
  loopback into the WM8782; `{"on":false}` stops it. While it runs it replaces
  everything the DAC plays, TX audio included.
- Bridge (S3): band view tracks. A spot has type chips (SSB, CW, RTTY, PSK,
  FT8, FT4, Data): SSB by default, 3 kHz wide (CW and RTTY 500 Hz, PSK
  200 Hz), heard on the band's side (LSB below 10 MHz); the next spot keeps
  the type picked. Its ♪ Listen chip has a peek through the S3 before Track it
  (a type change while listening is heard the new way). Each track keeps how
  it is heard (`"listen"`: usb, lsb or cw; empty: by its type) on the bridge,
  set in its card, the panel or the header bar; a new SSB track starts on its
  side. A ♪ on every card's title, collapsed too, starts and stops listening
  (its slot, else the S3; dimmed out of reach). A click inside a track's range
  on the waterfall opens the track instead of dropping a spot.
- Bridge (S3): listening follows the waterfall. While something is heard, a
  click on another spot, signal or track moves listening to it (a spot keeps
  the mode picked for the last one of its type, a track is heard its own
  way); out of reach it stops and the header says why.
- Bridge (S3): tracks out of the I/Q span (more than 46 kHz from the VFO; an
  FT8 track on the FT8 channel: its dial out of the channel's reach) give up
  their tracking slot, S3 decoder and FT8 channel, on the bridge with no
  page open, and get them back when the VFO returns (an S3 decoder starts
  afresh). `GET /tracks` marks them `"out":true`; the band view greys their
  cards and has "Hide the N out of the I/Q span"; browser decoders stop too.
- Bridge (S3): listening without a tracking slot. A signal or track with no
  slot (a design without them, or all four busy) gets Listen in its panel,
  played from the S3's own passband (`/iq-passband`, one signal at a time);
  `POST /iq-config` takes `pb_gain_db` (0-48, default 0), which listening
  sets to 24 while it plays.
- Bridge (S3): the band view's other large replies (the map, the spectra,
  a slot's I/Q, the zoom, `/fpga-track`) stream through buffers made at
  start, so none fails while the FT8 decoder holds the PSRAM; the pages
  take only whole binary replies.
- Bridge (S3): the status LCD's LEVELS view shows the I/Q band level: the
  I and Q bars are solid up to their RMS and dashed on to the peak.
- Bridge v3 (FPGA designs 0.16-0.17, S3): the ring read as a stream (two
  128-byte halves filled ahead, RING_CTRL bit 2) in 4 KB DMA transfers, and
  the link at 10 MHz (0.17: a port's next byte is ready at a byte's end; it
  came out zero past 4 MHz). An I/Q clip: 1.1 s a second of audio (5.3 s
  before), the FPGA reads 0.76 s of it; the monitor's spectrum in 4 reads
  instead of 65. `/fpga-link-test` checks a port read too; `?stream=0` reads a
  clip block by block. The FT8 channel's set-up after an FPGA reload now
  restores the I/Q swap and the link's clock too.
- Bridge (S3): a manual VFO for the receive side while CAT gives none:
  `POST /fpga-vfo {"manual_hz":N}` (saved; `GET /fpga-vfo` says which is in
  use). The FT8 channel's tuning, the band map and the station display use
  it; transmitting and PSK spots never do (spots now need the CAT VFO).
- Bridge v3 (FPGA design 0.13): the full-span monitor, a 4096-point FFT of
  the whole 96 kHz from the I/Q ring 46.9 times a second (23.4 Hz bins);
  the station waterfall now comes from it (`wf_core` left the build).
- Bridge v3 (FPGA design 0.25, the ft8 design): an OSD engine for the deep
  FT8 decoder (`osd_eng`, bit for bit its model `osd_decode_q`, 6-bit
  reliabilities, the distances from block-RAM tables): with the LDPC engine
  and the FT8 channel, OSD takes 0.62 s a window on air instead of 2.0 s on
  the S3, and the deep pass 8.8 s with no candidate cut.
- A PSK31/63/125 decoder library (`src/lib/psk`, with tests), built into
  the bridge's band view (`npm run build:bridge-decoders`).
- Scripts: `npm run iq:record` (the S3's raw I/Q from `/iq-raw` to a 24-bit
  WAV + JSON) and `npm run iq:sd-extract` (FPGA SD sessions to WAV + JSON).
- Bridge v3 FPGA tools in TypeScript: the table generators (`tools/gen_*.ts`,
  `remez.ts` for the FT8 channel's FIR), `fs2bin.ts`, `ft8q_wav.ts` and the
  `tb_trk` check, run with the repository's `tsx`; their output is byte for
  byte what the Python ones made.

### Changed

- Bridge (S3): big static buffers in PSRAM: 40 KB of internal RAM free
  instead of ~7 KB, which had made Wi-Fi replies queue for seconds.
- Bridge (S3): frequencies on the station display and the Nokia LCD in
  grouped digits (7.074.000), with no k or K.
- Bridge (S3): the clock is set at once when SNTP finds it more than 250 ms
  off (it was slewed at ~16 ms/s: after a reset it kept a time seconds off,
  and FT8 decoded nothing for minutes). The band map: busy from the short
  average, the floor at the 20th percentile, each signal's busy share per
  second of the window (`by_second`), and I/Q image pairs of sub-bands marked
  (`image`, or `mirrored` when the image rejection is lost).
- Bridge (S3): the FPGA's page moved into the control page's hardware card
  as the "Tang 20k" block: the running design, its parts and link, I/Q
  swap, the canceller, the manual VFO, the designs in the flash's slots and
  Switch (`/mode` now sends there; `mode.html`/`mode.js` replaced by
  `tang.js`). A "Band view" link next to the FT8 one. The display's event
  icons fold away (closed by default, remembered per browser), and each
  card and hardware block has a border colour of its own.
- Bridge (S3): no CAT polling. The uSDX reports its dial by itself, so the
  S3 only listens: the FT8 dial lock no longer sends `FA;` every second,
  the station display no longer asks `FA;` every 5 s while no VFO is
  known, and the transmitter no longer asks `FA;MD;DG;` every 15 s. The
  dial and mode are still asked when a transmission or an automatic QSO
  starts, and once at boot.
- Bridge (S3): FT8 channels go to tracks within reach of the VFO first; a
  track the VFO has left gets one only when no track in reach wants it
  (before, a 40 m track held channel 2 while the VFO was on 15 m). On air
  at 15 m, a second track on 21.074 MHz got its own channel and decoded the
  same messages as channel 1 in the same windows.
- Bridge (S3): `GET /status` `radio_linked` means heard within 10 minutes
  (the radio reports by itself, so a good link can be quiet), and
  `radio_last_rx_s` says when; the control page and the web app show it.
  cJSON allocates in PSRAM first. `GET /tracks` gives `load`, how the stored
  tracks loaded; a stored list that did not load is tried again and never
  overwritten.
- Bridge (S3): the band map retuned for working I/Q: the floor per 1.5 kHz
  block (it falls ~40 dB from the centre: 6 kHz blocks read a false signal
  across the centre), held within 2.25 dB of its neighbours so a crowded band
  cannot lift it; busy at 6.75 dB over the floor (noise bins read busy a
  quarter of the time at 5.25 dB); each signal checked against its mirror and
  marked `image` when that is 15 dB or more stronger. The I/Q correction of
  `/iq-config` is saved; the core dump is saved again after a crash (the I2S
  interrupt in IRAM).

### Removed

- Bridge v3 (FPGA design 0.8): no SD recorder on the Tang (a card, if the
  station gets one, will sit on the S3's board); 14 block RAMs free again.

### Fixed

- Bridge (S3): app uploads no longer reset the S3 part-way (task watchdog,
  IDLE0): a tracking slot that fell behind while flash writes held the
  cache caught up on up to 11 s of samples without a pause; now it skips
  to its last 2.7 s and yields between reads, and the LCD's upload
  progress is redrawn every 5 % instead of every 4 KB.
- Bridge (S3): the band view's waterfall no longer clears itself every FT8
  slot. `GET /fpga-monitor/rows` needed one 64 KB buffer per reply and
  answered 500 while the deep FT8 decoder held most of the PSRAM; the page
  read the error text as rows with a different VFO and cleared both
  waterfalls. The rows now go out one at a time from a buffer made at start,
  and the page takes only whole replies.
- Bridge (S3): app uploads erase as they write (`OTA_WITH_SEQUENTIAL_WRITES`)
  and wait 20 ms (two ticks) after each 4 KB, page uploads 20 ms a sector.
  With the band design the whole-image erase up front (one ~15 s call that
  leaves core 0 a tick in every 20 ms) starved its idle task into the task
  watchdog about 20 s in, every try: the monitor's 10 ms poll took every gap.
  On the band design 0.26 an app upload now goes through in about 20 s.

## [0.31.0] - 2026-11-05

### Added

- **Bridge clock from NTP (S3, firmware 0.14.0).** The bridge keeps UTC by itself: NTP at start-up and every 15 minutes (`pool.ntp.org` by default, changeable on its control page), later corrections slewed in so the clock never jumps. `GET /time` reports it; the control page's Status card shows it. `utc_offset_min` sets the local time the LCD shows. The first step of standalone FT8 on the bridge (`doc/plans/standalone-ft8/PLAN.md`).
- **FT8 decoding on the bridge, benchmark (S3, firmware 0.14.0).** `/ft8-bench` decodes live windows of the bridge's `/audio` source, or an uploaded 12 kHz WAV, with ft8_lib on the bridge itself, and reports how long each stage takes; `GET /ft8-bench/wav` downloads the last live window. Decoding the best 60 candidates on both cores finishes about 1 s after each window ends, in time to answer in the next one (phase 0 of standalone FT8; the results are in its plan).
- **An FT8 receiver on the bridge (S3, firmware 0.14.0).** The bridge decodes every FT8 window of its `/audio` source by itself, with no computer, about 1.2 s after each window ends; `GET /ft8/decodes` reports the last windows and their messages, `POST /ft8/rx` turns it off or on. **The bridge's own FT8 page** (`http://<bridge>/ft8`, linked from its control page) shows the messages live in colour, the stations heard with their grids, and charts of the last 80 windows, without the web app. A new LCD view, **FT8 RX**, follows it: state, local time and window dial, decodes, stations heard, mean DT, a graph of decodes per window with its scale, decode time against its budget, and the newest messages in turn (phase 1 of standalone FT8).
- **FT8 transmit from the bridge, by hand (S3, firmware 0.14.0).** `POST /ft8/tx` (or the panel on the bridge's `/ft8` page) sends one FT8 message the bridge encodes and synthesizes itself: it keys the radio over CAT at the window boundary, confirmed by the radio, plays the audio, and un-keys, with a 13.3 s hard stop. Dry run by default (the radio's diagnostic mode, no RF). Refused unless the station call is set and is the sender, NTP and DT are good, the dial is on 7.074 or 21.074 MHz in USB, and nothing else transmits. The radio's TX audio report comes back with the result, and the receiver decodes the TX loop to check each transmission (phase 2 of standalone FT8).
- **Automatic FT8 QSOs and a QSO log on the bridge (S3, firmware 0.14.0).** From the `/ft8` page or `POST /ft8/auto`, the bridge calls CQ every few minutes (10 by default), listens between, and completes standard QSOs with the stations that answer, with SNR reports from its own estimate; it never answers a CQ by itself, but a ↩ by any CQ on the page answers that one in the next window, and automation carries the QSO through. **Band schedule:** 15 m by day and 40 m by night from sunrise and sunset at your grid; each change, and the start, runs a TUNE (5 s carrier) and the TX level calibration on the bridge, then listens two windows before calling. It runs until stopped, and stops itself when the dial is changed at the radio or a transmission is refused; it is off at every boot, and dry (no RF) by default. Completed QSOs go to the bridge's own ADIF log in flash (`/ft8/log.adi`), separate from the web app's (phase 3 of standalone FT8).
- **I/Q processing can be turned off (S3).** `POST /iq-config {"enabled":false}`, or the switch on the `/ft8` page, restarts the bridge without its I/Q spectrum and passband, freeing about 60 KB of internal RAM for the standalone FT8 station.
- **PSK Reporter uploads from the bridge (S3).** `POST /ft8/psk {"on":true}`: the bridge reports what its own receiver hears to PSK Reporter by itself, with the web app's packet format and pacing (every 5 minutes, each station once per 5 minutes). Off by default.
- **TX control between the bridge and the web app (S3).** One switch decides who may transmit through the bridge, its own FT8 station or the web app, never both: the bridge drops the other side's transmissions. In the web app, a "TX: bridge / TX: this app" chip next to PTT shows it and hands it over; PTT and TUNE say why they are refused while the bridge holds it.
- **The bridge's console log over Wi-Fi (S3)** at `/log`, and the FT8 station now starts with I/Q processing on as well.
- **Never RF in two consecutive windows (S3).** The bridge's transmitter refuses an RF key-down less than 20 s after the last one, automation, manual sends and TUNE alike: FT8's normal every-other-window cadence passes, the next window does not.
- **Crash dumps over Wi-Fi (S3).** `GET /coredump` returns the last crash's core dump, to decode against the build's ELF; `POST /coredump` erases it.

## [0.30.0] - 2026-11-03

Web app 0.30.0, bridge firmware 0.13.1 (S3).

### Added

- **An LCD view for the FT decoder.** Picked from the Decoded Messages panel (it is marked in the picker): the newest window's decodes and decode time, the stations heard in the last 10 minutes, the window clock, and the four newest decoded messages with their SNR, a message to you inverted. The FT session view, before your first QSO, shows the stations heard and the newest decode (one to you first) instead of "NONE YET THIS SESSION".
- **Fox auto-call (Fox/Hound, Hound side).** With 🦊 F/H on, click the Fox's "Call Fox" card, then **🦊 auto**: the app keeps calling the Fox every cycle for 2 minutes (click its card again to extend, like WSJT-X's "re-enable Tx every two minutes"), in the other half of the minute from the Fox, at 1000 Hz or above where Fox listens. When the Fox reports you, the R+report goes out on its own, even with Auto-Reply off, at the frequency the Fox called you on, and the QSO ends at its RR73. Messages to a Fox with a compound call use its base call (`KH7Z`), as Hounds do.
- **Automatic TX level.** TUNE now also sets the TX level (the bridge's DAC level, never the radio's drive): after the carrier, a dry run in diagnostic mode with the bridge's test tone at your Audio Hz (about 5 s, nothing on air) puts the radio's envelope 6 dB above full power with the mic input under 60%. It runs when the radio is on the bridge and has diagnostic mode; the Last TX box shows its report, and only a failure is spelled out next to TUNE. **Follow TX level** (FT transmit panel, off by default) then takes at most one small step after each real transmission from the radio's key-up report: +2 dB when the carrier was gated off or below full power, −3 dB when the mic input passed 80%, −1 dB when the envelope was more than 12 dB above full power; between −40 and −6 dB, never during a transmission.
- **TX and RX counters on the LCD contact view.** Under the grid line: the station's transmissions you decoded (antenna) and the times others called it (arrow), as on its contact card; an icon animates and its number blinks for 2 s when it rises. In a QSO with you the view keeps one message line instead of two to make room.
- **A window clock on the LCD FT session view.** The seconds-left counter in its corner is now a small dial that fills clockwise over the TX/RX window (15 s in FT8, 7.5 s in FT4). The view's times (session start, last QSOs) are in local time instead of UTC.
- **Suggestion cards keep the history of stations you exchanged with.** Once you called a station or it called you, its card keeps up to 40 lines (its messages to you, yours to it with every repeat, its last few to others) in a small box that scrolls and stays at the newest lines unless you scroll up. Your side comes from the Sent Log, so your calls no longer vanish while the other station keeps transmitting to others. Cards of stations you never exchanged with stay short.
- **Who heard my TX, on the FT Sent Log.** Each row shows how many stations reported it on PSK Reporter, with country flags and counts (`📡 7 🇺🇸3 🇦🇷1 🇵🇹1 +2`), even when nobody answered; 🎯 when the station you called heard you. Hovering lists every country and its stations with SNR and distance. A repeated message counts once per station across its repeats. At most one lookup every 5 minutes, shared by all tabs, only while a TX from the last 30 minutes is waiting for reports, and through the relay Worker's new `GET /heard`, cached 5 minutes per callsign for everyone. On by default; "Show who heard my TX" in the PSK Reporter panel switches it off. Needs the Worker redeployed (`proxy/pskreporter-worker`). PSK Reporter keeps one report per station for about 20 minutes, so a later row nobody reported shows a dimmed "recently" chip (`📡 ~3`) with the stations that reported you just before, once a check has run late enough to have seen that row; until then the row shows ⏳ with the next check time. Contact cards show 🎯 when that station reported hearing you, and 📻? when others heard it in your reply slot while you decoded nothing from it, a likely answer you missed (looked up only for stations you called twice without hearing them, at most 3 per check).

### Removed

- **"Suspend I/Q spectrum during TX".** The I/Q spectrum keeps running while transmitting. The switch worked around Wi-Fi contention on the A1S bridge; its place in the FT transmit panel now holds "Follow TX level".

### Fixed

- **"Carrier off 1%" on almost every FT8 TX, and Follow raising the level for it.** FT8 audio ramps in and out and the radio stays keyed a moment past the audio, so a full-power TX reports about 1% gated. Up to 3% gated now counts as the TX's edges when it was at full power the rest of the time: the Last TX chip says full power, Follow leaves the level alone, and the bridge LCD's Last TX overlay agrees (bridge firmware).
- **Fox/Hound sequence.** The Hound now answers the Fox's report with R+report (not RR73) and sends nothing after the Fox's RR73, as WSJT-X's FT8 DXpedition Mode User Guide has it; a missed RR73 repeats the R+report. The Fox's compound messages (`K1ABC RR73; W9XYZ <KH1/KH7Z> -17`) are read as the RR73 and the report they carry, so your report or RR73 inside one is seen.
- **Unresolved hashed callsigns from the FT8 decoder read as `<...22>` / `<...12>`.** ft8mon writes an unknown hashed call with the hash's size; the rest of the app expects `<...>`, so messages like `<...22> R2SL KO94` were not read as standard messages. They now are, with the known station (R2SL, KO94) recorded as from any other decoder.
- **CQs and answers went out with no grid when My Grid had 6 characters.** A standard FT8/FT4 message carries a 4-character grid; with `HI22NU` the encoder sent `CQ PU7FTW` and `PR2AE PU7FTW`. Receivers then never spotted the answers to PSK Reporter, and the app read its own answers as unknown messages, so they were missing from the suggestion cards' threads and the QSO log's record of your side. The square (`HI22`) now goes on air; the full locator stays in the settings and in PSK Reporter uploads.
- **The LCD contact view kept a QSO "in progress" after the station moved on.** When a station you called goes back to working others or calling CQ without answering, the view now says MOVED ON (with the step reached) instead of blinking the next step, and the session view stops showing it as the current QSO. Its last-messages lines show two different messages, a repeat as one line with its count (`CQ PW2DSY GH64 X2`), instead of the same CQ twice.
- **My own TX counted twice when the receiver stays on during TX.** A transmission recorded as sent and also decoded back by my own receiver now counts once in the contacts, the suggestion cards' threads and the QSO log. The decoded-messages list still shows the decode. (The FT8 decoder writes callsigns with their packed field's spaces, ` W4PSK PU7FTW HI22`, which kept the two copies from matching; its messages now have single spacing.)

## [0.29.0] - 2026-10-30

### Added

- **Status LCD on the S3 bridge (bridge firmware 0.13.0).** A Nokia 5110 module soldered to the board edge shows six views: radio, spectrum, levels, TX, system and network. On top of any view it can show a PA emergency, Wi-Fi setup, upload progress, or a Last TX report after key-up. Its look: rounded bars and panels, segmented meters, and small animated pixel icons. The bridge control page gets a Display section with a live preview of the screen, a view picker, auto-cycle, contrast, backlight and invert. The frequency-module serial line moves from GPIO1/2 to GPIO47/21 to free the pins.
- **Client views on the S3 status LCD.** A web app or any other tool can add up to 4 views of its own to the LCD, over the `/display-ws` WebSocket or `POST /display/client`. The client draws the picture; the bridge adds the title bar, page dots, slide and overlays, and drops a view that stops updating for 10 s. A view can ask for the glass while the radio transmits. The control page lists client views next to the built-in ones, and its preview now follows the screen live over the same socket.
- **Events on the S3 status LCD.** `POST /display/event` (or the same over `/display-ws`) pops up a short announcement over whatever the LCD shows, drawn by the bridge like its upload overlay: a title, up to three lines and an icon each side. Icons come from the built-in set, from a library of 21 animated icons stored with the control page (`lcd_icons.txt`, editable), or as the client's own small static picture. Clients can also lay their own picture over the LCD the same way.
- **LCD views from the web app.** An LCD button in the header picks any box on the page, like a browser's screenshot tool, and puts it on the bridge's LCD: canvases such as the waterfall are mirrored, other boxes redrawn about once a second, with a contrast slider per view. Picking the FT transmit panel gives a QSO view made for unattended operation: what the station does now, this session's completed QSOs and countries, and the last two. Each completed QSO pops up a "QSO n!" announcement over whatever the LCD shows.
- **TUNE on the S3 status LCD.** While the web app's TUNE carrier is on, the LCD shows a TUNE overlay with the band, the frequency and the seconds on air ("TUNE DRY" in diagnostic mode).
- **The S3 status LCD follows TX.** At key-down it switches to the TX view (or a client view that asked for TX) and goes back to the previous view 2 s after key-up. Auto-cycle pauses meanwhile.
- **Event icons on the bridge control page.** The Display section shows every icon an LCD event can use, built-in and library, animated as on the LCD (`GET /display/icons?rows=1`).

### Fixed

- **S3 bridge crash at boot when internal RAM ran short.** The I/Q passband filter wrote through a null pointer when its buffers didn't fit in internal RAM. It now falls back to PSRAM, or switches the passband off cleanly. The status LCD keeps its stack and frame buffers in PSRAM and drives the SPI without DMA, so it costs little internal RAM.

## [0.28.1] - 2026-10-27

### Fixed

- **TX audio sent to a bridge carried mirror images.** The 12 → 16 kHz resampler applied the rate ratio twice when building its filter table, so every FT8/FT4 slot upload added an image of each tone mirrored around 2 kHz, 9–18 dB below it (a 2500 Hz tone also put one at 1500 Hz). Images are now below −83 dB. The A1S firmware's 16 → 48 kHz upsampler gets the same correction (harmless at that ratio).

## [0.28.0] - 2026-10-27

### Added

- **Second bridge board, the ESP32-S3 (bridge firmware 0.12.0), working on air.** One firmware builds for the AI-Thinker A1S or an ESP32-S3-N16R8 board with separate converters. On air at 7074: FT8 decodes over I/Q, the radio's audio, and both at once, and FT8 transmissions were spotted worldwide on PSKReporter. Slot uploads no longer cause connection drops. Build notes and the board drawing are in `hardware/bridge-s3/`.
  - **Converters:** a WM8782 for I/Q, a PCM1808 for the radio's audio and a PCM5102A for TX audio. Both ADCs stream at once, and either can feed either stream.
  - **I/Q rate:** the WM8782 runs at 48, 96 or 192 kHz, set by its DIP switch. The bridge measures the rate and follows. At 192 kHz, FT8 decoded 84 kHz away from the VFO.
  - **Bridge-side DSP:** the bridge computes the I/Q spectrum and passband itself, sending about 94 KB/s instead of 375 KB/s of raw I/Q.
  - **Two serial lines** for an antenna tuner and a frequency-sensing module (`/serial?line=tuner|freq`).
  - **Wiring:** CAT runs at 19200 baud with a 1 kΩ pull-up on the RX line.
- **One model for every bridge's inputs, outputs and routing:** `GET /capabilities` and `GET/POST /routing`, with older firmware described from `/info` and `/status`. The app picks the I/Q source and the decode audio separately.
- **Probe**, in the CAT connection settings, for both the bridge and USB serial. It reports the bridge's model, firmware, inputs, outputs, DSP and features, and the radio's model, firmware and capability list. The bridge address no longer needs `/cat`.
- **PCM5102A output level and soft mute** (`/dac-level`, S3). While TX goes to a bridge that has it, the app's **TX Level** slider sets that level instead of each mode's own gain, and the modes send at full scale.
- **"Last TX" chip** next to TUNE, from the radio's TX audio report: full power, below full power, carrier gated off, close to clipping or clipping, with the mic peak as a share of the ADC rail. It shows live while keyed in diagnostic mode.
- **Bridge control page:**
  - Audio tools and Hardware settings cards, grouped by device.
  - Hover tooltips instead of long hints, and a wider desktop layout.
  - System card: CPU and memory graphs, storage bars and a sortable task list.

### Changed

- **RX source changes apply to a running decode**, and **Stop closes the bridge streams that Start opened**, so the audio stops too.
- **The radio's audio controls lock by the RX source in use**, not by the bridge's mode. On the S3 they stayed locked in audio mode.
- **S3 network buffers:** the TCP send buffer and window are 16 segments, so a lost Wi-Fi frame is resent at once.

### Fixed

- **S3 I/Q passband:** short reads from the input buffer were dropped, losing 5 ms chunks. The audio sounded metallic, with cuts, and FT8 didn't decode from the I/Q.
- **Bridge page playback** (Listen and the mic sniffer):
  - **Chunk resampling:** each chunk was resampled on its own when the browser ran at 44.1 kHz, which showed as a broadband comb under a clean tone.
  - **Sample rate:** the I/Q card could overwrite the audio sample rate.
- **Bridge page:**
  - The I/Q spectrum card disappeared on the S3.
  - The A1S's RX channel buttons flipped every few seconds.
- **CORS:** POST `/iq-config` and `/audio-source` sent two CORS headers, so browsers rejected them.

## [0.27.0] - 2026-10-11

### Changed

- **The A1S bridge runs its flash and PSRAM twice as fast or more (bridge firmware 0.10.0).** Flash moved from DIO at 40 MHz to QIO at 80 MHz, PSRAM from 40 to 80 MHz, and the build targets chip revision 3 or later, which drops a PSRAM workaround only early chips need. Measured on the bridge: PSRAM to internal RAM 13 → 25 MB/s, random PSRAM reads 1860 → 985 ns, program reads from flash 7.5 → 24.6 MB/s, and a 56 KB smaller app. Several minutes under load (I/Q stream, CAT polling, repeated measurements) gave no resets. **Flash mode and speed live in the bootloader, which an OTA update never rewrites:** a bridge moves over with one USB flash (`idf.py -p <port> flash`), keeping its settings and CAT log.

### Added

- **`GET /bench` on the bridge** measures RAM copy speeds, random PSRAM reads, flash reads through the cache, and how long the other core stalls while a flash sector is written. It writes only to a blank sector of the inactive OTA slot. Listed as `mem_bench` in `/info`.

## [0.26.0] - 2026-10-10

### Added

- **The web app reads the radio's capability report.** On connect it sends one `CL;` and, from then on, queries only what the radio lists, plus diagnostic mode (`DG`) when listed. Firmware without the report answers `?;` and the app keeps the fixed query list it always used. The reply is the version check, because both firmware builds report `FV4.02c;`.
- **PTT and TUNE turn blue while the radio is in diagnostic mode.** The app follows `DG` from the radio and the bridge page (read once at connect, then by auto-report or the poll) and never sets it. The red "TX not confirmed off" alarm stays red.

### Changed

- **TUNE stops on its own after 5 seconds**, with a countdown on the button. The limit lives only in the web app; the radio's TX time-out stays the hardware backstop.

### Fixed

- The radio's 5-value `TA` report after an SSB transmission is recognized again instead of being logged as an unexpected frame.

## [0.25.0] - 2026-10-10

### Added

- **The radio updates over the air.** The uSDX now carries a stock Optiboot 8 bootloader (20 MHz, 38400 baud), burned once over ISP. From then on the ESP32 bridge flashes it over the CAT line — page "Radio firmware", or `POST /radio-ota` with the app binary: CAT `UG;` makes the radio jump into its bootloader, every page is written and read back, and the radio restarts and answers `FV;`. About 25 seconds, and **EEPROM is never touched, so the radio keeps its settings** — cable flashes wiped them on the first boot. Refused while the radio is keyed, the external PA reports energized, or a TX slot is playing; recovery from an update that dies mid-write is the ISP cable.
- **Diagnostic mode on the radio (`DG`, menu "Diag mode").** Every transmission runs the real path but nothing reaches the HF line — no PA drive, no TX clock, external amp never keyed, TX time-out off — and the display shows **D** instead of T. The bridge page's new **Diagnostic** card plays a test tone, keys such a dry transmission and graphs, every half second, what the bridge sends against what the radio's mic input actually receives, so the audio path can be tuned without transmitting.
- **The radio reports its transmit audio (`TA`).** After every SSB transmission it pushes the mic level, the drive reached against the PA's ceiling, and how much of the time the carrier was gated off by its low-level gate. Evaluated on the bridge page only. It found the cause of weak FT8 output on this station: almost no audio reaches the radio's mic input.
- **`CL;`** lists every query the radio answers in one reply.
- **Bridge control page.** CAT monitor: direction tags telling the radio, this page and another client (the web app) apart, a filter (S-meter flood hidden by default), and command-building chips from one `CL;` query. TX cache: play a staged slot, optional Auto-PTT around it, monitor it in the browser, with a countdown.
- **Bridge: control-page updates over Wi-Fi** (`POST /ota-storage`), no USB and no app update needed.

### Fixed

- The bridge forwarded other clients' CAT commands to the web app as if the radio had sent them. They now travel as text frames, which the web app ignores.

### Changed

- Bridge firmware 0.9.0. The radio firmware keeps reporting 4.02c: its settings layout is unchanged, and a version bump would wipe settings on first boot.
- The radio app is now 32,200 of 32,256 bytes — the next radio feature needs room made first.

## [0.24.0] - 2026-10-10

### Added

- **One-click TUNE for an external antenna tuner.** A TUNE button next to PTT (uSDX BLACK_BRICK profile) selects CW, arms the radio's new CW Tune mode and keys an unmodulated carrier on the dial frequency; a second click un-keys, disarms it and restores the mode it started from. The external amplifier is never keyed during a tune, so the tuner finds its match on the uSDX's own few watts. The radio's own TX time-out still ends a forgotten tune. Nothing new is polled: the radio's reply to the arm command is the firmware-support check, and changes made on the radio's menu arrive as auto-report pushes.
- **A retune hint.** The tuner's match depends on frequency, so TUNE shows an amber "retune?" once the VFO crosses an amateur band edge, or drifts more than f (MHz) × 3.5 kHz from where it was last tuned — ±24.8 kHz at 7.074 MHz, ±73.8 kHz at 21.074 MHz. It is display only and never keys anything.
- **uSDX firmware: CW Tune (menu 2.3, CAT `TU`).** With it ON, PTT or CAT `TX;` in CW mode keys a plain carrier at the configured PA bias max; OFF keeps CW receive-only as before. It is never stored and always boots OFF, so the EEPROM layout is unchanged and no settings reset is needed. `TU0;`/`TU1;` set it over CAT and echo the effective value; disarming it mid-carrier un-keys.

### Fixed

- **PTT now follows the radio when it un-keys by itself.** When the radio's TX time-out fired, the app kept showing PTT on until it was clicked. An `RX0;` the app did not ask for now means the radio stopped transmitting, outside a short grace window that absorbs the firmware's repeated status replies. A running tune finishes its stop sequence the same way.

### Changed

- uSDX firmware sends its `TX0;`/`RX0;` status in CW mode too. The exception dated from a Spectrum add-on; without the status, the bridge could not confirm a CW Tune key-up.
- While a tune is running, other transmitters (FT8/FT4, RTTY, SSTV) cannot key, and an un-key request from any of them ends the tune cleanly.

## [0.23.0] - 2026-09-29

### Added

- **RTTY can transmit through the ESP32 bridge.** Previously only FT8/FT4 could; RTTY played to the computer's speakers, which in I/Q mode means the radio never hears it at all. Messages are now staged: type, click to upload into one of the bridge's four TX slots, then click a staged message to transmit it. The upload is a deliberate, visible step and the transmission is a separate act on a buffer already proven to be on the device — what contest and remote operation want. Transmitting keys PTT exactly as FT8 does, reusing the same pre-key/post-key holds so an external amplifier's timing is configured once rather than per mode.
- The bridge's slot pool is now **shared across modes**. An operator can stage a RTTY exchange, switch to FT8, and still find it there. Each slot's owning mode is recorded in the 32-byte label the device already stores, so a reloaded page — or a different browser — can say whose audio a slot holds, with no firmware change. Allocation is first-free; a full pool is shown plainly rather than treated as an error. Only a mode's own slots are sendable from its panel.
- **Per-decoder squelch for RTTY.** Each session already measured its own mark/space band, but shared a single threshold, so a setting that suited a loud local station muted a weak one in the next card. Each session now carries its own, set from a slider on the session card or by dragging the squelch line on the spectrum, which edits whichever session is active.
- **A Clone button on each RTTY session card**, copying that decoder's settings — shift, baud, parity, sideband, squelch — into a new one, so a second signal can be chased from a known-good starting point. Decoded text is deliberately not copied: the clone never received that audio.
- RTTY carrier shifts are now one shared list including 150 Hz, used by both the transmit composer and the decoder's quick-add, rather than two lists that had drifted apart.

### Fixed

- **PSK Reporter now reports from the published app.** It worked in development and silently never sent in production: GitHub Actions substitutes an unset secret as an empty string, and `??` only falls back on null/undefined, so the relay URL came out empty and the app reported itself blocked. The workflow already documented "leave the secret unset to use the default Worker"; the code now honours that.
- **The spectrum's frequency ruler repeated its labels** — a 3 kHz view at 7.069 MHz showed "7.071" three times. Ticks were chosen on round *audio* offsets and then labelled as absolute frequency to kHz precision, so four consecutive ticks rounded to the same string. Ticks now land on round absolute frequencies, preferring whole-kHz steps so labels read like the radio's own display, with one prominent mark at the midpoint between labels and finer quarter marks below it.
- **The zoom preset chips were near-impossible to click on the raw I/Q tap** — they blinked on hover and never took the click. The I/Q state object is replaced many times a second by the signal meter, so anything derived from it rebuilt at frame rate, recreating each chip button; a button replaced under the pointer loses hover and never receives the click.
- **Zoom presets are centred on the carrier in raw I/Q view.** That spectrum runs either side of the dial, so a 24k preset selected [0, 24000] and discarded the entire lower half. A preset now names a width and is placed according to the source: centred when the source is bipolar, anchored at zero for decoded audio.
- RTTY's one-shot transmit and live keying now respect the selected output sink at the hook level rather than relying on the UI to disable them, so neither can send audio to the local speakers while the operator believes it is going to the radio.
- The bridge is now told to stop playing when transmission is stopped. It plays from its own memory, so a browser-side stop was only half a stop: PTT dropped while the device transmitted to the end of the buffer. This affected FT8 as well.

### Changed

- Live keying is unavailable when RTTY output is set to the bridge, and says so rather than being silently disabled. A slot holds a complete message uploaded before playback begins, so there is nothing to stage until the message is finished; per-character uploads would need a round-trip inside each 165 ms character period at 45.45 baud.

## [0.22.0] - 2026-09-29

### Added

- **PSK Reporter spotting.** Decodes that clear the confidence gate can now be uploaded to [pskreporter.info](https://pskreporter.info), off by default and inert until a callsign and grid are set. Only the transmitting station is reported, only on FT8 and FT4, only when a radio has supplied a real dial frequency — a spot on the wrong band is worse than no spot — and each station at most once per five minutes, as the protocol asks. Sends are jittered rather than aligned to the clock so reporters do not all fire on the same boundary.
- Reporting cadence is selectable: every N minutes (default 5, what the protocol recommends) or as each decode window finishes, which gets new stations onto the map within seconds. Either way a station is still reported at most once per five minutes. Window-triggered uploads are scattered over a few seconds because FT windows are UTC-aligned and would otherwise have every decoder uploading on the same instant.
- PSK Reporter ingests IPFIX over UDP, which no browser can send and which Cloudflare Workers cannot send either — `connect()` is TCP-only. The collector turns out to accept the same messages over TCP, so uploads go through a small Worker (`proxy/pskreporter-worker/`) that checks the request origin and validates the packet before relaying it, which keeps it from being usable as a reflector. The relay URL is hard-coded, so a fork gets working reporting without configuring anything; `VITE_PSKREPORTER_PROXY_URL` overrides it for testing against another relay.

## [0.21.1] - 2026-09-25

### Fixed

- **Transmissions in I/Q mode now go out on the frequency the operator is listening to.** When the passband is parked away from the dial — which is the normal way to work in I/Q mode, to dodge a noise peak — the operator's "Audio Hz" is measured from the passband, not from the dial. Receive already knew this, but transmit did not, so a reply went out one passband-offset *below* the station being answered: with the dial at 7.069.000, the passband at 7.074.000 and audio 800, the expected 7.074.800 was transmitted at 7.069.800. The two transmit paths did at least agree with each other — Fake Split's arithmetic was internally correct — so the fault was the reference, not the maths. The retune target is now dial-relative and applies whether or not Fake Split is on, since the offset needs correcting either way. Encoding the tone higher instead is not possible: the dial-relative target in that example is 5800 Hz, outside the radio's own SSB passband.
- Fixed a phantom decode appearing several kHz away from the real traffic during a Fake Split transmission. The app can hear its own signal, and a Fake Split transmission retunes the dial — so a decode window sampled mid-transmission captured the shifted dial and then had the passband offset added on top, counting it twice. Decoding continues through transmissions (in I/Q mode there is often other traffic worth catching in that window); only the frequency stamp is corrected.
- Fixed the Fake Split "Sweet Spot" field being impossible to type into. It committed on every keystroke into a setter that clamps to a 300 Hz minimum, so the first digit of "1000" was clamped to 300 and written straight back over what was being typed. The same applied to "Auto-CQ every". Both now commit on blur or Enter; bounds are still enforced.

### Changed

- The Transmit bar's toggle chips move from a two-column block pinned to the far right into a three-column group in the normal flow, with the numeric controls taking the slack — the chips were stacking three rows tall against the panel edge with a wide empty band beside them.
## [0.21.0] - 2026-09-24

### Added

- **I/Q signal controls beside the soundcard device picker** — invert (swap/negate I or Q), noise reduction, and a highpass on the decoded audio, alongside the device selection in the gear panel. The soundcard source previously had no controls of its own: these existed but were only reachable from the ESP32 bridge panel, which a soundcard operator has no reason to open. They drive the same pipeline stages either way, so a setting made in one place applies to whichever I/Q source is live, and all persist across sessions.
- **The decoded-audio highpass corner is now selectable** (20–1000 Hz) instead of fixed at 300 Hz. The old fixed value came from the radio firmware's voice/CW setting, but FT8 and MFSK tones are routinely tuned near the low edge of the passband where a 300 Hz corner cuts real signal rather than just hum.
- **Soundcard capture rate selection** (8 kHz through 1024 kHz, plus "Browser default"). The soundcard input previously opened its audio context without requesting a rate, so a specialised wideband card was opened at the browser's default — typically 48 kHz — and the rest of its spectrum discarded before the app ever saw it. Note that the browser may refuse or substitute a rate, so the rate actually obtained is read back rather than assumed, and a change takes effect the next time decoding starts (an audio context cannot change rate once created).
- **Experimental WebUSB input for RTL-SDR dongles**, as another entry in the Audio source selector, reading raw I/Q directly over USB bulk transfers into the same pipeline as every other I/Q source. **This is untested against real hardware** — the USB identifiers, endpoint and register sequence come from the published protocol and existing open-source implementations, not from observation. It is also Chromium-only (WebUSB is not implemented in Firefox or Safari), so the option is hidden entirely in browsers without it. The tuner chip is not yet configured, so centre frequency is not settable: tuning is done with the passband marker within whatever the dongle powers up receiving. The default rate is 250 kS/s rather than the RTL-SDR's own 2.4 MS/s, which would exceed one CPU core at the current demodulator cost.
## [0.20.0] - 2026-09-24

### Changed

- **I/Q demodulation is now 7–20× cheaper**, which is what makes decoding in one tab while another decodes alongside it practical. Profiling found the SSB demodulator consuming ~51% of a CPU core in real time at a 48 kHz capture, all of it on the main thread competing with decode and rendering; the spectrum FFT was ~1% and the mixer's per-sample trig ~0.1%, so essentially the entire cost was one wide FIR filter.

  Two changes address it. The demodulator now **decimates to 12 kHz** — the FT8/FT4 decoder resamples everything to that rate before decoding anyway, so running long filters at the capture rate was pure waste. And the single wide lowpass is replaced by a **cascade of halfband decimators** feeding one sharp passband filter at the low rate, exploiting polyphase evaluation (only computing outputs that are kept), halfband zero taps, and symmetric-tap folding.

  Measured on the same synthetic I/Q, with the test tone recovered at exactly the right frequency and adjacent bins at zero in every case:

  | capture rate | before | after |
  |---|---|---|
  | 48 kHz | 50.6% of a core | **7.0%** |
  | 96 kHz | ~200% | **9.7%** |
  | 192 kHz | — | **11.4%** |
  | 392 kHz | ~3893M MACs/s (infeasible) | **18.3%** |

  The old design scaled quadratically with capture rate (tap count grew with the rate *and* the filter ran once per input sample). It now scales roughly logarithmically: 8× the capture rate costs 2.6×, not 67×. A 392 kHz capture is now cheaper than 48 kHz was before this work, which matters for wider bandwidths on future hardware.

### Added

- `doc/IQ_CPU_DESIGN_NOTE.md` — records the remaining restructure (cut the passband out of the wideband stream before any heavy DSP, since only the graphs need the full band and they only need cheap FFT magnitudes), and the still-open question of moving the demodulator off the main thread.
## [0.19.4] - 2026-09-24

### Fixed

- Fixed the I/Q passband being drawn half a bandwidth below where it actually is, which made strong signals appear to sit inside the passband and then never decode. The passband marker's `centerHz` is the *bottom* of the demodulated window, not its middle — the demodulator's mixer shifts it to audio 0 and the wanted sideband occupies audio `0..bandwidth` — but the shaded band was drawn as `centerHz ± bandwidth/2`. For a 3000 Hz passband that claimed 1500 Hz of spectrum below the marker that is never demodulated, and omitted the top 1500 Hz that is. Signals in that phantom lower half looked like they should decode and never could. Confirmed on air: with the dial at 7.069.000 and the passband at 7074.971, a station decoded at 7.075.491 is 520 Hz above the passband value, which only holds if `centerHz` maps to audio 0.
- Reverted 0.19.1/0.19.3's decoded-audio axis offset, which had been derived from that same wrongly-drawn shading and shifted the whole audio axis half a bandwidth low. The axis again references `VFO + centerHz`. The passband marker line itself, and the frequencies reported for decoded messages, were correct throughout and are unchanged.
## [0.19.3] - 2026-09-23

### Fixed

- Fixed the "Decoded audio" view's frequency axis sitting half a passband too high in I/Q mode. 0.19.1 corrected that axis to follow the passband rather than the VFO, but referenced it to the passband *centre*; it should be the low edge, since the demodulated stream carries the whole passband as baseband audio `0..bandwidth`. With a 3000 Hz passband centred on 21075.5 kHz — which the marker draws as covering 21074.0–21077.0 — the audio view labelled 21075.5–21078.5, so switching between the I/Q and demodulated views appeared to move the signal. Both views now agree on where a signal is, which matters precisely because the passband selector exists to decode something that *isn't* at the dial centre. The frequencies reported for decoded messages are unchanged and were already correct.

### Changed

- Added selective test scripts for the development loop: `npm run test:changed` (suites importing anything uncommitted), `npm run test:since` (suites affected by the current branch), and `npm run test:fast` (everything except five slow SSTV DSP suites — 718 tests in ~5s, against ~170s for the full run). These use Jest's own import-graph tracking rather than hand-maintained groupings, so they can't drift as imports change. The full suite now also runs in CI on every push to `main`; previously nothing ran tests there.
## [0.19.2] - 2026-09-22

### Fixed

- Fixed the contacts map showing "API KEY REQUIRED" watermarks across every tile. CARTO now requires a key for its basemap CDN — an unkeyed request still returns a real tile, just with the watermark burned in — so the key is now sent with each tile request. It is supplied at build time from the `CARTO_API_KEY` repository secret (see `.github/workflows/deploy.yml`), the same pattern already used for the analytics measurement ID. Builds without it — local development, and forks — fall back to the watermarked tiles rather than failing. Note that the key is substituted into the published bundle and is therefore readable by anyone using the site: the secret keeps it out of git history, not out of the browser, so it should carry a referrer restriction and a usage cap on CARTO's side.
## [0.19.1] - 2026-09-22

### Fixed

- Fixed the Signal Analysis frequency axis being labelled against the bare VFO on the "Decoded audio" tap in I/Q mode. That tap reads the post-demodulation analyser, whose bins are baseband audio measured from the *passband* — the demodulator's mixer has already shifted the passband centre down to 0 Hz — so both taps ended up drawing the same span and the decoded signal appeared well below the window actually being demodulated (with the passband at 21075.5 kHz and the dial at 21069.0, it was drawn around 21.069–21.071 instead of inside 21.0755–21.0785). The raw I/Q tap is unchanged: its bins genuinely are centred on the dial. This completes 0.19.0's decoded-frequency fix, which corrected the message table and logs but deliberately left the plots alone.

### Changed

- The I/Q signal-strength meter in the Signal Analysis header now sits immediately after the Signal source selector instead of being pinned to the far right edge, reclaiming the empty gap between them on a panel that is otherwise tight for width.
## [0.19.0] - 2026-09-22

### Changed

- **Callsign colours are now derived from the callsign itself**, so the same station gets the same colour in every session, on every band, in every browser — with nothing stored. Previously a station's colour was assigned from a 15-entry palette by *when* it was first heard, so the same operator came up a different colour every session, changed colour whenever the contact list was cleared, and swapped with someone else if two stations happened to be heard in a different order. The new scheme hashes the callsign (FNV-1a with a MurmurHash3 finisher) into 315 colours generated in the same visual family as the palette it replaces — saturation and lightness bands matched to that palette's own measured range so colours stay legible on the dark UI, with the muddy yellow-greens excluded. Compound and portable calls (PU7FTW/P) keep their own identity, since the app already tracks them as separate contacts.

### Fixed

- Fixed decoded messages being reported at the wrong RF frequency in I/Q mode whenever the passband was tuned away from the VFO. In I/Q mode the app tunes *within* the received spectrum — the Signal Analysis passband marker drives the demodulator's complex mixer — so a decode at audio frequency `f` sits at `VFO + passband offset + f`. The message table, contact merge and QSO log all computed `VFO + f`, ignoring the offset. That is harmless while the passband sits on the dial and wrong by exactly the offset when it does not, which is a normal thing to do in I/Q mode (parking the passband away from a noise peak is one of the reasons to use it). Reported from real use at a 6500 Hz offset, where every decode was listed outside the window actually being heard. The ADIF export and the map's VFO filter, which compare stored contact frequencies against the dial, are corrected to match. The spectrum plots and the real TX frequency are deliberately unchanged: those reference the raw VFO.
## [0.18.0] - 2026-09-21

### Added

- **Soundcard I/Q input** — a new "Soundcard (I/Q)" audio source for a direct-sampling/quadrature receiver (SoftRock, QRP Labs, an SDR feeding a line input) on an ordinary stereo device, I on the left channel and Q on the right. It joins the same pipeline the ESP32 bridge's I/Q stream already uses, so it inherits every existing control unchanged — passband, AGC, noise reduction, the DC/imbalance/swap-negate corrections, the spectrum view and speaker monitoring — and decoders read it through the same handle. Pick the device in the gear panel; the capture opens on Start Decoding and is released on Stop, so it never holds the audio device (and the browser's recording indicator) open with nothing consuming it. Browser echo-cancellation, noise-suppression and auto-gain are all disabled on this input: each rescales the two channels independently and would destroy the phase/amplitude relationship that carries the signal.
- **GPU-rendered spectrum trace** — the green plot at the top of the Signal Analysis panel now renders on the GPU, the last plot still drawn per-bin on the CPU (the waterfall/terrain view moved to WebGL earlier). Falls back to the previous 2D-canvas path automatically if WebGL is unavailable or a browser runs out of live contexts — no setting, no new control.
- The spectrum trace is now **coloured by magnitude** using the same palette the waterfall below it uses, driven by the same Colors selector, instead of a single flat green varying only in opacity. A carrier that reads bright in the waterfall reads bright in the trace directly above it.
- **Debug mode** — a toggle in the gear panel (under Diagnostics, next to the audio ring buffer settings) that shows a small render-rate readout on each graph. Off by default, persisted. The counters are ticked from each plot's actual draw calls rather than from `requestAnimationFrame`, so they report what a plot really achieves rather than the animation frame rate, and drop to zero when a plot stops drawing.
- `scripts/tx-playback-rate-probe.ts` — replays a slot the bridge already holds and tracks its reported `position_ms` against wall clock, to diagnose bridge playback-timing problems over Wi-Fi with no serial console attached.

### Fixed

- Fixed the spectrum and waterfall squeezing into the left portion of their box whenever the selected View range extended beyond what the current signal source covers — reported as the trace "fading out" from left to right and hiding weak signals near the right edge. The visible slice was clamped to what the source had, but every renderer stretches whatever it receives across the full plot width, so (for example) 6 kHz of real data was painted as though it spanned an 18 kHz view. The slice is now zero-padded to represent exactly the requested range, so bins with no data read as floor and bins with data sit at their correct frequency. Present since at least 0.16.0.
- Fixed a per-frame reactive leak in the three rAF-driven countdown rings (TX panel, FT decoder, and the collapsed-panel mini ring): they read component props from inside their `requestAnimationFrame` callback, where Solid has no owner, and each call site passes a computed expression that compiles to a lazy memo getter. Dev consoles filled with "computations created outside a `createRoot` or `render` will never be disposed" in steadily growing bursts.
- Fixed a reference-counting bug that could switch the raw I/Q FFT off for a Signal Analysis panel still displaying it, when two panels were mounted at once.
## [0.17.0] - 2026-09-21

### Added

- ESP32 bridge: **OTA firmware updates over Wi-Fi** — `POST /ota` streams a new image straight into the inactive app slot and reboots into it (~8s for a ~1.1MB image), so the bridge no longer has to be physically fetched and flashed over USB-UART for every change. `GET /ota-status` reports which slot is running and which is the update target. The partition table moves from one 1500K `factory` slot to two 1600K OTA slots (`nvs` keeps its offset, so Wi-Fi credentials and settings survive the change). Bootloader rollback is enabled and the image is only marked valid at the very end of startup, so a build that crashes during bringup reverts itself rather than stranding a unit that's out of UART reach. The first OTA-capable image still has to arrive over UART, since moving to the two-slot table is itself a partition-table change. See `firmware/esp32-cat-bridge/README.md`.
- `scripts/tx-playback-rate-probe.ts` — replays a slot the bridge already holds and tracks its reported `position_ms` against wall clock, to diagnose bridge playback-timing problems over Wi-Fi with no serial console attached.

### Fixed

- Fixed FT8/FT4 TX audio playing at **half speed** when the bridge is in I/Q input mode — one over took ~2 window-lengths, which on air is indistinguishable from the message being transmitted twice back to back (and overran the following window). `audio_monitor_set_tx_slot()` reconfigured the TX I2S channel to mono, but in I/Q mode that channel is opened stereo (`esp_codec_dev_open()` forces both directions to the same channel count) and the write path correspondingly duplicates each mono sample onto both slots; the mismatch left the driver pacing that buffer as twice as many mono frames. It ran on every I/Q-mode boot. Measured on real hardware before/after on the same 12.639s waveform: 2.047x → 1.024x stretch, 24080 → 48740 samples/s drain rate against a configured 48000.
- Hardened the bridge TX playback wait: a `/tx-status` poll that fails, or that reports `playing:false` during the brief window after `POST /tx-play` returns but before the firmware's playback task has been scheduled, is no longer treated as "playback finished". The TX loop also now sleeps to the next window boundary after transmitting instead of relying on playback having consumed the window, making one-transmission-per-window structural rather than a property of how long playback happened to take.
- Fixed the three rAF-driven countdown rings (TX panel, FT decoder, and the collapsed-panel mini ring) leaking an undisposable reactive computation on every animation frame — they read component props from inside their `requestAnimationFrame` callback, where Solid has no owner, and each call site passes a computed expression that compiles to a lazy memo getter. Dev consoles filled with "computations created outside a `createRoot` or `render` will never be disposed" in steadily growing bursts.
## [0.16.0] - 2026-09-02

### Added

- FT8/FT4 TX: **Fake Split** toggle — on TX, always encodes audio at a fixed "Sweet Spot" tone (1750 Hz by default, adjustable in the TX panel — 300-2800 Hz) and retunes the VFO via CAT to make up the difference, so the operator's actual chosen TX frequency (Audio Hz, or a per-message pinned tone) still goes out over the air — matches WSJT-X's real "Fake It" split mode. Requires a live, frequency-reporting CAT connection; warns (rather than blocking) when Auto-PTT is off or CAT is on the unconfirmed serial transport. If a page reload/crash (or a Stop click) interrupts a Fake Split cycle before the VFO is restored, a compact warning appears with the leftover frequency and a one-click revert. See `src/lib/ft/doc/FAKE_SPLIT_AND_WINDOW_PARITY_DESIGN.md`.
- FT8 TX: **Even/Odd** window-parity toggle — restricts transmission to one parity of the two 15s windows per 30s period (Even: :00/:30, Odd: :15/:45), for coordinating with a QSO partner using the other slot. FT8 only; both new toggles are session-persisted the same way as the existing Auto-CQ/Auto-PTT/Consecutive-TX chips.

### Fixed

- Fixed the app re-sending an identical 73/RR73 to a station after the QSO was already complete: the auto-sequencing logic treated a repeated peer message (their RR73/RRR/report showing up again in a later decode window) as "my last transmission was lost, resend it" — correct for mid-QSO steps, but 73/RR73 are one-shot sign-offs with no acknowledgment to wait for, so this kept firing indefinitely with no way to stop. 73/RR73 are now absorbing states: once sent, nothing the peer sends afterward triggers another transmission to them.

## [0.15.0] - 2026-09-01

### Fixed

- Fixed a residual FT8/FT4 decode time-offset (Δ) drift left over after 0.13.0's sample-clock anchoring fix: a one-time deficit (not a compounding ramp) baked into every window boundary for the rest of the session, from stamping the anchor at the instant the capture buffer was allocated rather than the instant real audio first landed in it. Between an AudioWorkletNode connecting and its first genuinely non-empty input, a few render quanta of real wall-clock time are silently skipped over — worse on the ESP32 bridge (WebSocket connect + first status fetch + first playFrame all fall in that gap) than on direct mic capture. The anchor is now stamped from the capture callback's first actual write into the buffer instead of guessed in advance.
- Fixed the same drift re-appearing mid-session (not just at startup) whenever the AudioContext was briefly suspended and resumed — e.g. the OS reclaiming audio focus for a notification or call, or tab backgrounding — since no samples are counted for the entire suspended span while wall-clock time keeps passing. The sample clock now re-anchors after any such gap, the same way it does at startup.

## [0.14.0] - 2026-08-31

### Added

- ESP32 bridge: continuous test tone on the mic-send path, with adjustable frequency (100-4000 Hz) and level, for tuning the radio's preamps against a fixed reference. Appears in the bridge's own mic-sniff waterfall, retunes without clicking while running, and always starts off after a reboot.
- ESP32 bridge: TX slot metadata (message text, label, encoded audio Hz) is now stored on the device alongside the audio, so a freshly loaded page can describe slots it never staged itself.
- ESP32 bridge: TX cache view on the control page, showing each slot's message, frequency, duration, size and hash, with a per-slot Clear button (disabled while that slot is playing).

### Changed

- Bridge TX uploads now skip re-uploading audio that any slot already holds, instead of only checking the requested slot: identical content (e.g. a queued CQ matching the standing auto-CQ) previously cost a second ~400KB POST and a duplicate PSRAM buffer.
- uSDX firmware: `SEND_PA` inverted from `PTX` to `NTX` (active-LOW on TX) to match the interface board's 2N2222 low-side switch. Verified on hardware: the PA keying line now grounds on transmit and stays intact on receive; previously it keyed the PA on receive.
- ESP32 bridge: PA watchdog sense and emergency polarities inverted to match the interface board's NPN low-side switching -- sense is active LOW (energized), emergency is active HIGH (clamp). Sense now uses an internal pull-up, matching the board's own level shifter.

### Fixed

- ESP32 bridge: the PA emergency line's permissive state is now high-Z rather than a driven LOW. Driving it LOW sank the radio's own PTT base current through the clamp diode, silently preventing the PA from keying at all.

### Known limitations

- The PA emergency clamp cannot shut the PA off with the current interface-board wiring: its diode lands on the switching transistor's base junction, so asserting it keys the amplifier rather than stopping it. Automatic tripping is therefore disabled (`PA_WATCHDOG_TRIP_ENABLED 0`); sensing, logging and manual clear remain functional. Re-enable once the hardware has a base-steal or series-interrupt shutdown path.
- The PA watchdog cannot detect loss of its own sense line: with the pull-up matching the board, an unplugged sense wire reads as "PA idle" and the watchdog stays quiet.

## [0.13.0] - 2026-08-28

### Fixed

- Fixed FT8/FT4 decode time-offset (Δ) drift that grew steadily worse over a long session, especially with multiple browser tabs decoding at once: window-boundary detection relied on a `Date.now()` read that could lag arbitrarily under CPU load, misattributing that lag as extra samples and permanently shifting later windows. Now anchored to the audio sample clock, which can't drift relative to the actual audio.
- Fixed a rare but severe bug where dragging the FT8 TX frequency marker could flood the ESP32 bridge with repeated audio re-encodes and uploads, knocking its live audio/I-Q connection offline and sometimes crashing the bridge: an unrelated reactive effect was silently (and unintentionally) re-triggering a real encode+upload on every live drag movement, not just when the marker was released.
- Fixed the ESP32 bridge's speaker jack staying silent regardless of volume settings (the codec's DAC output level was never explicitly set); added a live speaker volume slider and channel selector (Left/Right/Both) to the bridge's web control page.
- Fixed FT8/FT4 TX playback's last note repeating endlessly after the message finished sending.
- Fixed real signal content aliasing back into the audible band on the ESP32 bridge's receive audio, worst at low sample rates — visible as structured, signal-like content well past where the radio's own audio bandwidth should end. Added a firmware anti-alias filter, since the issue traces to the ES8388 codec's own limited stopband rejection rather than a firmware misconfiguration.
- Fixed the CAT connection occasionally getting stuck showing no firmware version or frequency after a brief network hiccup during connect: the initial queries gave up after 3 quick tries; they now retry until they succeed.
- Fixed the Signal Analysis panel's frequency ruler collapsing all its tick labels to the left edge.
- Fixed the Transmit panel's TX Audio Hz field clamping and losing keystrokes while typing.

### Changed

- Signal Analysis panel: added dB axis labels beside the spectrum graph and a subtle elapsed-time ruler beside the waterfall, plus real grid lines (frequency and dB/time) with two contrast sliders.
- Added an Auto/Microphone/Bridge (radio audio)/Bridge (I/Q) selector to the top toolbar, letting the operator force which source every decoder reads from instead of always auto-detecting.
- Removed the "Receiving audio" status line that only took up space with no information.
- Added a persisted "Early decode" setting (was a fixed 2-second margin) for how long before a window's real boundary FT8/FT4 decoding starts.

## [0.12.0] - 2026-08-26

### Fixed

- Fixed intermittent multi-second I/Q stream stalls (heard as metallic crackling, decode-breaking) on the ESP32 bridge's `/iq-data` WebSocket: the bridge's Wi-Fi network broadcasts one SSID from multiple same-channel APs, and the bridge could roam between them mid-session — added an optional BSSID pin (Kconfig default + `POST /wifi-config`) to keep it associated with one AP. Also gave `/iq-data` a small per-client ring buffer (was a single reused slot) so a brief send stall becomes added latency instead of a dropped frame.
- Fixed a periodic click/buzz in audio sent to the radio over the ESP32 bridge (FT8 TX and manual mic-send): the browser-side resampler treated every capture chunk as an independent buffer, discarding the fractional sample position and true next sample at each chunk boundary — now carries that state across the whole session.
- Fixed the ESP32 bridge locking up after several minutes of audio streaming (`/status` and all other requests timing out while the device stayed reachable): `/audio` and `/audio-mic-sniff` broadcasts queued a new send to the shared httpd worker task every 50ms per client with no backpressure, and a degraded Wi-Fi link let that backlog grow faster than the single worker could drain it. Broadcasts now skip a client whose previous frame hasn't finished sending instead of piling on more work.
- Fixed the ESP32 bridge's persistent CAT log crash-looping on boot once it grew large enough that its flash-scan recovery starved the task watchdog.
- Fixed a client-slot leak on `/cat` and `/audio`: a plain HTTP GET (not a real WebSocket handshake) permanently occupied a client slot.
- Fixed CAT frames sent from one browser tab not being broadcast to other connected tabs.
- Fixed the web app's TX audio defaulting to the local speaker instead of the ESP32 bridge even when the bridge was connected.
- Fixed a reconnect storm on weak Wi-Fi: the CAT and audio bridge sockets now back off exponentially (2s–30s) instead of retrying every 2s indefinitely.
- Fixed `GET /cat-log` failing once the log filled, due to a single large heap allocation for the response.
- Fixed the Signal Analysis panel's spectrum/waterfall graphs slowing down since I/Q mode was introduced (most noticeable zoomed into a small slice of a wide I/Q band, or while viewing "Decoded audio"): the I/Q spectrum FFT ran on every incoming frame regardless of whether anything on screen was actually reading it. It now only runs while a panel is genuinely displaying the raw I/Q tap.
- Fixed the Signal Analysis panel's "View" zoom-preset chips (1k/2k/3k/6k etc.) silently reverting the moment they were clicked whenever the preset's range didn't fully fit the current source's bounds. Replaced with 1k/2k/3k/6k presets plus one dynamic preset for the full currently-available span, each capped so it can never request a range wider than the source.
- Fixed CW/RTTY/MFSK's own tone/channel markers no longer appearing on the Signal Analysis panel once I/Q mode was introduced — they were never wired into that code path at all. They now reappear when "Decoded audio" is selected as the panel's signal source (and stay hidden on "Raw I/Q", where they don't correspond to anything).
- Fixed a real decoded callsign, `VP2MAA` (Anguilla), being rejected as invalid: the callsign-shape parser preferred a 2-letter prefix reading ("VP") that isn't itself an ITU allocation, when the correct reading is the 2-letter+digit prefix ("VP2") — same class of ambiguity already handled for D2/V2/A2/T7, just one prefix-length further. Also fixes VP5 (Turks & Caicos) and VP9 (Bermuda).

### Changed

- Signal Analysis panel: numeric Hz fields (Center/Width/View range) no longer clamp or show spinner arrows while typing — a value could get silently snapped back mid-edit before the operator finished entering it.
- Signal Analysis panel: switching the "Signal source" between Raw I/Q and Decoded audio no longer resets the current zoom/pan range back to a default; it's preserved unless the current view is entirely outside what the new source can show.
- Signal Analysis panel: added an icon-only signal-strength meter next to the panel title (I/Q mode only), and moved the "Signal source" selector up next to the title instead of at the bottom of the panel.
- Transmit panel: reworked the top control row for less wasted vertical space — Output device selection, OutputSelector, and "Suspend I/Q spectrum during TX" are one row instead of three; the always-on/off toggles (Auto-CQ, Auto-PTT, Consecutive TX, Auto-Reply) are grouped into a compact 2-column grid; removed the "Output selection requires Chrome 110+" fallback text, which broke the row's alignment on unsupported browsers; and the Auto-CQ interval field is now labeled and sits with the panel's other numeric fields instead of floating unlabeled next to Start TX.

### Added

- ESP32 bridge: a read-only mic→radio audio sniffer (`/audio-mic-sniff`) so the operator can hear and visually inspect the exact audio just written to the radio's mic input — the web app's mic-send path has no return signal otherwise.
- ESP32 bridge control page: the sniffer replaces the previous "Send Mic to Radio" button, with the same spectrum/waterfall/oscilloscope/stats quality view as the "Listen to Radio" channel, including an operator-adjustable max-frequency slider on both channels and a horizontal (rather than frequency-position) rolloff marker.
- ESP32 bridge: an on/off toggle for the persistent CAT log (`POST /cat-log-enable`), default off since it's a debug feature.
- ESP32 bridge: PA sense/emergency-cutoff wiring moved from SD-card pads to header pins (GPIO19/GPIO5), consolidating the two status LEDs into one.
- ESP32 bridge: RX-loop timing diagnostics in `GET /system-stats` (longest loop interval/read/broadcast duration since the last poll) — used to isolate the I/Q stream stall fixed above.

## [0.11.5] - 2026-08-07

### Fixed

- SSTV VIS detection no longer requires a pristine signal: tolerates real HF noise and hard-silence dropouts in the leader/break tones, calibrates for receiver frequency/tuning offset, and fixed a bit-timing bug that could misdecode the VIS header even on a clean signal.
- SSTV decoder recovers from a stale sync lock after an extended noisy stretch instead of stalling permanently for the rest of the transmission.
- SSTV scan-line sync now tolerates a real receiver's frequency offset and a compressed (shorter-than-nominal) sync pulse width.

### Added

- SSTV transmit: pre-key delay setting (Composer, next to Auto-PTT) — holds PTT before starting audio so the VIS leader tone's start isn't clipped by the rig's PTT/ALC settling time.
- SSTV transmit: a horizontal scanline overlay sweeps down the preview image during playback, and the collapsed-panel summary chip now shows a plain countdown instead of a redundant percentage + countdown pair.

## [0.11.4] - 2026-08-07

### Fixed

- SSTV auto-detect no longer cuts a VIS-confirmed decode short on a mid-transmission fade or quiet gap; only the mode's known expected duration (or full line completion) ends it now.

## [0.11.3] - 2026-08-07

### Fixed

- uSDX BLACK_BRICK firmware (4.02b → 4.02c): fixed an AGC gain ratchet with no ceiling or decay that caused a rising RX noise floor over several minutes on a quiet band.
- Fixed a CAT command buffer off-by-one overflow reachable by any exactly-32-byte command.
- Fixed an out-of-bounds array write in the frequency auto-save path when operating on 160m or 6m.
- Fixed a TX drive integer overflow that could momentarily zero out output on loud audio peaks.
- Reduced EEPROM wear by using update-if-changed semantics instead of unconditional writes.
- Reset AGC and CIC-filter internal state on every TX→RX transition (a separate, still-unresolved "foggy" noise floor appearing right after TX is suspected hardware-side — see firmware README).

## [0.11.2] - 2026-08-06

### Changed

- README/CONTRIBUTING/site metadata cleanup: dropped the "vibe coded" phrasing, corrected CONTRIBUTING.md (still described the project as its original SSTV-only fork, with a `npm run lint` step that doesn't exist), and fixed `robots.txt`/`sitemap.xml` pointing at a stale `sstv-decoder.vercel.app` domain instead of the live `acesso.github.io/Signal-Decoder`.
- Regenerated the social-share preview image (`og-image.png`) — it still said "SSTV DECODER" over an old screenshot; now shows the current multi-mode UI with correct branding.
- Added canonical URL, `og:url`, and JSON-LD `WebApplication` structured data to `index.html`; corrected `author`/removed stale `@smolgroot` Twitter attribution; made `<title>`/description/keywords more specific to what people actually search for.

## [0.11.1] - 2026-08-06

### Changed

- FT8/FT4 decode now starts ~2s before the window boundary instead of waiting for it — both protocols' actual transmission ends well before their nominal window length (FT8: 12.64s of 15s, FT4: 5.04s of 7.5s), so the trailing silence was previously just idle wait time.

## [0.11.0] - 2026-08-05

### Added

- RTTY transmit: compose and send text as Baudot/ASCII FSK audio, with independent carrier shift/baud/bits/parity/stop/sideband settings (seeded from the active decoder session) and a Live mode that transmits each character as you type instead of waiting for Send.
- RTTY squelch, matching CW's: drag the line on the spectrum or use the slider to gate the decoder below a signal-strength threshold, per session.
- RTTY transmit panel shows an estimated TX duration next to the message box and the Send button, and defaults to 170 Hz shift / 45.45 baud (the common amateur RTTY parameters) with Carrier Shift now a preset select instead of free entry.

## [0.10.7] - 2026-08-05

### Fixed

- RTTY's active decoder session permanently garbled its own decode (while other, non-active sessions worked fine) — a SolidJS-port reactivity gap made the active session's config effect re-run on every decoded character instead of only on real config changes, resetting the demodulator's bit-sync on nearly every audio chunk.

## [0.10.6] - 2026-08-01

### Changed

- SSTV auto-detect now uses the mode's known, predictable transmission length (height × scan time, from the VIS-identified mode) as the primary signal that a decode is finished, instead of inferring it from silence/stall heuristics. A VIS or sync-timing lock means the mode — and therefore the exact expected duration — is already known, so auto-detect scanning stays suspended for that whole predictable window; the silence and stall checks remain only as fallbacks for a signal that clearly drops out well before that.

## [0.10.5] - 2026-07-31

### Fixed

- SSTV auto-detect could still get stuck decoding forever (e.g. finishing at 249/256 lines and never re-arming for the next transmission) if the tone/silence heuristic missed real dead air. Added a hard backstop: if a decode makes no line progress for 6 seconds, it now force-completes and re-arms VIS listening regardless of what the silence check thinks.

## [0.10.4] - 2026-07-31

### Fixed

- SSTV auto-detect was still looping on a real (weak, ~-84dBm) over-the-air signal after 0.10.3's fix — the silence-timeout completion path was using raw RMS amplitude, which a weak/noisy real signal can dip under for seconds at a time while still transmitting. Silence detection is now based on in-band SSTV tone energy vs. broadband noise energy (Goertzel), which stays accurate regardless of the signal's absolute level.

## [0.10.3] - 2026-07-31

### Fixed

- SSTV auto-detect was still looping on rapid, mostly-black partial captures after 0.10.2's timing guard — the real fix removes the mid-decode VIS re-check entirely instead of just delaying it. Once auto-detect locks onto a transmission, it now decodes undisturbed to real completion or a silence timeout before ever re-arming VIS listening, instead of racing a second VIS scan against the active decode.

## [0.10.2] - 2026-07-30

### Fixed

- SSTV auto-detect mid-decode VIS re-check was false-triggering almost immediately after a decode started (especially over an echoey self-loopback path), causing a rapid loop of mostly-black partial captures instead of one clean image. Mid-decode VIS hits are now ignored for the first few seconds of a decode, when a legitimate back-to-back transmission couldn't yet have started.

## [0.10.1] - 2026-07-30

### Added

- Google Analytics 4 pageview and custom-event tracking (decoder mode switches, decode starts, QSO confirmations, ADIF export/import, PWA install), enabled only in production builds.

## [0.10.0] - 2026-07-29

### Added

- SSTV QSO Card composer: compose and transmit a QSO card image over SSTV, with drop/upload/paste/URL image sources, draggable multi-line text overlays, and draggable/resizable reply boxes for a recipient to fill in by hand.
- Reply-to-received-image workflow: reply from the decoder's gallery pre-fills an inset of the received image, a timestamp/callsign/RSV text layer, and an automatically estimated RSV (Readability/Strength/Video) signal report.
- Saved QSO cards persist and are fully editable — reload a saved card's image, text, and layout back into the composer, save changes in place, rename, or send immediately.
- Auto-PTT, TX gain (dB), and a live transmit countdown/status chip for the SSTV composer, matching the FT8/4 transmit panel's conventions.
- Automatic mid-stream SSTV mode detection: when the VIS header is missed (tuning in after a transmission already started), the decoder now identifies the mode from sync-pulse timing instead of giving up.

## [0.9.8] - 2026-07-28

### Added

- Configurable pre-key (warm-up) and post-key (cool-down) delays around Auto-PTT, for external PAs/relays that need time to switch.
- Fox/Hound (DXpedition) mode toggle for Suggested Messages — jumps straight to RR73 once Fox reports you instead of the normal R+report round-trip.
- Requeue icon on Sent Log entries to quickly resend a past message.

### Fixed

- Suggested Messages could get stuck proposing a report/RR73 reply based on a station's transmission to a *different* callsign, instead of only advancing on replies actually addressed to us.
- The TX Queue countdown and TX ring flashed a full window remaining for one frame at the exact instant a transmission fired, making it look like TX happened a window early.
- The TX Queue countdown reset to a full window and back when the upcoming window had already been decided as a skip (forced listen window, empty queue, or Auto-CQ not yet due) instead of counting through to the real next opportunity.

## [0.9.7] - 2026-07-27

### Fixed

- Suggested Messages kept proposing "continue this QSO" (re-send report/RR73/73) for a station that had already moved on to work someone else — the state machine only looked at the last message that station ever sent *specifically to us*, ignoring that their most recent transmission overall had gone to a different callsign. It now detects this abandonment (their latest heard transmission is newer than our last message to them, and wasn't addressed to us) and resets to a fresh answer instead of endlessly retrying a QSO the other side already left; the suggestion's thread now also shows their abandoning transmission so it's visible in the UI, not just inferred.

## [0.9.6] - 2026-07-27

No functional change — verifies the release/deploy pipeline (and the new update-available prompt) end-to-end.

## [0.9.5] - 2026-07-27

### Fixed

- A tab left open across a new deploy could keep running stale JS indefinitely: the PWA's auto-injected `registerSW.js` only calls `navigator.serviceWorker.register()` once on load with no update detection, so even though the new service worker installs and activates in the background, the already-loaded page never knew to refresh. Now registered manually with update detection, surfacing a small dismissible "Update available — Reload" prompt instead of silently staying stale or force-reloading mid-decode/mid-QSO.

## [0.9.4] - 2026-07-27

### Fixed

- A station that had directly answered our CQ could silently vanish from Suggested Messages: the "CQ only"/"special"/country/VFO/"latest" filter chips applied to every suggestion equally, so a contact mid-QSO with us could be hidden the moment their most recent heard message no longer matched an active chip (e.g. after they answered, `isCQ` turns false, so "CQ only" would then hide them). Separately, the display cap (top 8) only weighted replied-to contacts, it didn't guarantee them a slot, so a busy band (dozens of contacts) could push a real reply past the cutoff. Replied-to contacts are now exempt from the discovery chips and pinned ahead of the display cap.

## [0.9.3] - 2026-07-27

### Fixed

- Real callsigns (e.g. Z62NS, IS0/IK2YCW, IZ6OUX, BG4UCZ, D2UY, 9A60CBM) were rejected as invalid because the hardcoded ITU prefix table was missing Kosovo entirely and only listed several countries' shortest ITU block (Italy as "I", China as "B") while the validator matched longer, more specific sub-prefixes exactly — added the missing entries and every real 2-char sub-block for Italy, China, the US, UK, and Russia, plus corrected Angola (D2-D3), Tanzania (5H-5I), and Zambia (9I-9J).
- Callsigns whose ITU prefix is itself a letter+digit pair (D2 Angola, 9A Croatia, V2 Antigua, etc.) could still fail validation even after the table fix, because the shape regex's required packing digit and the prefix's own digit are the same character in a short callsign — the parser now prefers the longer, actually-allocated reading instead of always backtracking to an unallocated bare letter.

## [0.9.2] - 2026-07-24

### Fixed

- FT8/FT4's UTC clock skew warning could false-positive on a genuinely fresh page load, reporting an implausible multi-hour skew that a plain reload immediately cleared. A real clock is never off by hours; the check now rejects any first reading over 1 hour of apparent skew and silently retries once before showing the warning, instead of trusting a possibly-broken first-load measurement.
- WebGL spectrogram texture was allocated with no initial data, causing the driver to lazily zero-fill it on the first draw call instead of upfront — this triggered a "Tex image TEXTURE_2D level 0 is incurring lazy initialization" console warning on every load. Fixed by eagerly initializing the texture with a zeroed buffer.

## [0.9.1] - 2026-07-24

### Fixed

- FT8/FT4 (and every other mode's audio capture) was completely broken on the deployed production build with `SyntaxError: missing ) after formal parameters` as soon as decoding started. Cause: the shared AudioWorklet processor file was TypeScript, loaded via `audioWorklet.addModule(new URL('./captureWorklet.ts', import.meta.url))` — Vite has built-in transpile support for that `new URL(...)` pattern with `new Worker(...)`, but not with AudioWorklet's `addModule()`, so the production build inlined the raw, untranspiled TypeScript source as a `data:` URL instead of compiling it to JavaScript first. Fixed by rewriting the processor as plain JavaScript (`captureWorklet.js`), which needs no transpilation and loads identically in dev and production.

## [0.9.0] - 2026-07-23

### Added

- WASM SIMD128 and Relaxed SIMD builds of both FT8/FT4 decoders (ft8mon, ft8_lib), with runtime feature detection (`WebAssembly.validate()` probes) and automatic fallback down to the existing baseline build. FFTW is rebuilt per SIMD tier so the gains reach the FFT hot path, not just wrapper code. Verified against all 31 reference WAVs with zero decode-set regressions: ~4% faster (SIMD128) / ~7% faster (Relaxed SIMD) than baseline at a fixed decode budget.

### Changed

- All audio capture (RX for every decoder mode, plus the FT8/FT4 TX tap) migrated from the deprecated `ScriptProcessorNode` (runs on the main thread, subject to jank from UI work/GC pauses) to `AudioWorkletNode` (runs on the dedicated real-time audio thread). No decode logic changed — only the capture mechanism. The old RAF-polling fallback (for browsers lacking `ScriptProcessorNode`) was removed; AudioWorklet is now assumed always available.

### Fixed

- The AudioWorklet capture helper cached its module-load promise globally instead of per-`AudioContext`, so every context after the first (e.g. clicking "Start Decoding" in FT8, or switching decoder modes) failed with `Unknown AudioWorklet name 'capture-forwarder'`. Fixed by keying the cache per-context.

## [0.8.1] - 2026-07-23

### Fixed

- FT8/FT4 audio resampling to ft8mon's 12kHz decode rate had no anti-aliasing filter before decimation, letting content above the new Nyquist fold back into the decode band and corrupt the LDPC soft-decision metric; added a windowed-sinc low-pass FIR before decimation in both the JS worker and the WASM wrapper. Live A/B against a real off-air WebSDR signal showed ~10% more decodes over the same 5-minute window.
- The WASM decoder regression benchmark (`make test-modules`) was silently broken on current Node — its generated test modules are CommonJS but got a `.js` extension in an ESM-typed project, so dynamic import returned an empty module instead of erroring; renamed to `.cjs`.

## [0.8.0] - 2026-07-21

### Added

- ESP32 CAT bridge firmware (`firmware/esp32-cat-bridge`): Wi-Fi-to-CAT bridge for the radio, replacing the USB-serial cable with a WebSocket relay, built on native ESP-IDF (not Arduino).
- The bridge advertises itself via mDNS (`usdx-bridge.local`), supports multiple simultaneous browser clients, and drives a PCD8544 (Nokia 5110) LCD showing live Wi-Fi signal, radio link status, S-meter, and VFO frequency.
- Bridge status/control HTTP API: firmware version + capability discovery (`GET /info`), live status (`GET /status`), and settings changes for backlight, LCD contrast, Wi-Fi network, and a remote restart — all persisted to flash.
- The web app's Radio CAT panel gained a WebSocket transport option alongside the existing Web Serial connection, plus a Bridge panel exposing the above controls, gated on the connected bridge's reported capabilities.
- CAT connection settings (transport, bridge address, serial port config) now persist across browser sessions.
- Over the bridge transport, frequency/mode/PTT/extension-setting changes are now confirmed against the radio's own reply before the UI trusts them, with automatic retries; a failed PTT-off confirmation raises a persistent on-screen alarm and keeps retrying rather than silently assuming the radio unkeyed.

### Fixed

- The FT auto-CQ audio re-encoded on every single click of the Audio Hz stepper (and every keystroke while typing), causing visible lag; it's now debounced to fire once the value settles.

## [0.7.7] - 2026-07-20

### Fixed

- Radio firmware (4.02b) NR (noise reduction, menu 1.9): the filter's cutoff frequency was collapsing geometrically as the setting increased, so most of the range's audible effect was crammed into the first few steps and the rest sounded nearly identical. It now sweeps linearly across 8 evenly-spaced cutoff steps.

## [0.7.6] - 2026-07-20

### Added

- Radio firmware (4.02a) CAT auto-report: the rig now pushes a setting's value the moment it changes locally, plus throttled S-meter telemetry, instead of waiting to be polled.
- The app discovers this capability once at connect and, when present, stops polling entirely and applies the radio's pushed updates directly; a silence watchdog recovers if the radio ever turns the feature off without the app catching the announcement.
- Older firmware is unaffected: the app falls back to its existing long poll exactly as before.

## [0.7.5] - 2026-07-12

### Fixed

- ADIF RST fields exported the raw decoder SNR float (-8.161644894026992);
  now rounded at capture and at export (covers records already logged).
- ADIF entries for QSOs decoded with no radio connected lost FREQ/BAND
  entirely; such records now keep their audio offset and export folds it
  into the export-time VFO, as the pre-log export did.
- package.json still carried the upstream sstv-decoder fork's identity;
  name, description, keywords, author, repository, homepage, and bugs now
  describe this project.

## [0.7.4] - 2026-07-10

### Fixed

- Auto-reply stopped evaluating busy stations entirely: its change detector
  used message counts, which stay constant once the contact's 60-message
  ring rotates (one old message dropped per new arrival).
- The QSO sequencer could not retry — after our RR73 it went silent forever,
  so a peer repeating their R-report (our RR73 lost to fading) killed the
  exchange; it now re-sends the lost transmission like WSJT-X, answers
  tail-end direct reports with R+report, confirms a received RR73 with 73,
  and never replies to a received 73.
- Auto-reply now acts only when the peer's message is newer than our last
  transmission to them (true tx/rx turn order), and drops superseded queued
  auto-reply steps when the conversation advances past them.

## [0.7.3] - 2026-07-10

### Fixed

- Suggested-messages stats were polluted by OTHER stations' messages: the
  Strongest sort used SNR inherited from whoever called the station, Latest
  kept long-gone stations fresh while others called them, VFO-only compared
  the caller's frequency, and never-heard stations (only seen as someone
  else's addressee) were suggested at all — every stat now derives solely
  from the station's own transmissions.
- The map's VFO-only pin filter had the same flaw and now also uses the
  station's own last transmission frequency.
- The 2D waterfall stayed blank after switching to 3D Terrain and back —
  stale WebGL vertex-attribute state from the terrain mesh made every
  subsequent waterfall draw call fail silently.

## [0.7.2] - 2026-07-10

### Added

- Suggested-messages filter chips: VFO only (same passband rule as the map's
  pin filter), Latest (heard in the last 5 minutes), and ✨ special
  (compound/special-event callsigns).
- Compound-callsign badge tooltips now explain each part — base call with
  home country, host-country prefix, and portable/mobile designator meaning.
- The Audio Analysis marker field is an editable Tx input in kHz with Hz
  precision when a radio is connected (was a read-only MHz display rounded
  to whole kHz).
- The ADIF export tooltip shows the saved QSO log's confirmed/partial
  breakdown.

### Fixed

- Plain two-word answers involving compound/nonstandard callsigns
  (e.g. "W5C/H PU7FTW") were rejected as fragments and never reached the
  contact cards — they are the complete grid-less type-4 message form.
- The hamdb.org operator lookup queried the leading prefix of compound
  callsigns (YS3 for YS3/PY8WW), returning the wrong or no operator.

## [0.7.1] - 2026-07-10

### Fixed

- QRZ profile links for compound callsigns pointed at the leading prefix
  (e.g. 9A for 9A/S55X/P); they now link the operator's base call (S55X).
- ADIF export derived QSOs from live contact messages, which rotate (60 per
  contact) — a busy peer's CQ loop alone could silently flush an exchange
  before export; QSOs are now snapshotted into a persistent log the moment
  they are decoded and export reads that log, so entries survive message
  rotation, contact eviction, and page reloads.
- ADIF imports now enter the persistent QSO log and round-trip through
  later exports.
- The contacts Clear button no longer lets the next decode resurrect the
  cleared contacts; it also empties the saved QSO log.

## [0.7.0] - 2026-07-10

### Added

- NAVTEX / SITOR-B decoding: new CCIR476 character decoder (self-aligning on
  bit phase and polarity, DX/RX error recovery) available as an MFSK encoding
  option, with a ready-made NAVTEX preset.
- MFSK 2-tone utility presets: RTTY 75 Bd / 850 Hz, NAVTEX 100 Bd / 170 Hz,
  and Bell 202 / AFSK 1200 (raw bits).
- MFSK tone-group Center and Spacing controls; shift+drag on a marker moves a
  single tone instead of the whole group.
- FT8/FT4 hashed `<bracket>` message forms for compound and nonstandard
  callsigns, generated and parsed automatically (WSJT-X compatible).
- Directed-CQ tags (DX, POTA, …) and numeric QSY CQs are parsed and kept per
  contact; the contacts panel gained "special calls" and per-CQ-tag filter
  chips.
- QSY requests ("CQ 573") are honored as a per-conversation pinned TX
  frequency — the global Audio Hz setting never moves.

### Fixed

- Queued TX messages now re-encode when Audio Hz or mode changes instead of
  transmitting at the frequency captured when they were queued.
- MFSK per-tone frequency input only committed on blur, making its step
  arrows appear dead; replaced with the shared stepper field.
- Custom TX message input rejected valid structured messages longer than 13
  chars, and unpackable messages would silently truncate to 13-char free
  text on air; both are now caught with a helpful hint.
- Doubly-compound portable callsigns (e.g. 9A/S55X/P) were dropped by the
  contact validator and never reached the contact list or reply suggestions.

### Changed

- Reply suggestions for hashed (compound-call) conversations render with a
  dashed amber border, and QSY/pinned-frequency chips show where each entry
  will transmit.

## [0.6.0] - 2026-07-09

### Added

- Spectrogram color themes — Turbo, Viridis, Inferno, Jet, Grayscale, Green —
  selectable per decoder mode and remembered per browser.
- FT8/FT4 TX audio marker on the Audio Analysis panel is now draggable and
  stays in sync with the transmit panel's Audio Hz field.
- Triangular grab handles on draggable frequency markers, on both the
  spectrum and the 2D waterfall, plus a side handle on the squelch line.
- Auto-CQ on/off state persists across sessions (the interval minutes
  already did).

### Changed

- 2D waterfall now renders on the GPU via WebGL (the CPU canvas remains as
  automatic fallback), freeing the main thread for decoding.
- Frequency ruler moved outside the spectrum/waterfall boxes with denser
  ticks; still shows absolute dial frequency when a radio VFO is connected.
- Marker lines are red instead of blue, which blended into the waterfall's
  quiet floor.

### Fixed

- Radio CAT panel no longer flickers between collapsed/expanded while
  scrolling as decoders append content.
- Hovering the squelch line now shows a vertical-drag cursor instead of the
  marker-drag cursor (CW/MFSK).
- Waterfall history texture no longer contains stale columns beyond the
  terrain mesh width.

## [0.5.0] - 2026-07-09

### Added

- ADIF export can now optionally include partial QSOs (two-way handshake,
  no signal report exchanged yet), via an opt-in checkbox next to the
  existing export button.
- FT contacts map: pin color modes — as-is (colored), age-decay, worked
  status (confirmed/partial/none), and distance-from-me — plus an
  independent VFO-passband filter to hide pins outside the current tuning.
- Small up/down step buttons restored on the FT8/FT4 transmit panel's Audio
  Hz and Auto-CQ interval fields (lost in the SolidJS migration when native
  `<input type="number">` was replaced to fix a Firefox focus-loss bug).
- Filter input on the Decoded Messages panel to search decoded text live.
- Collapsed Transmit summary bar now shows the current Auto-CQ interval
  value on its CQ badge.

### Fixed

- Dev server now binds to port 3000 as configured, instead of falling back to
  Vite's default.
- Decoder worker crash-loop caused by a missing module worker type, and the
  resulting `importScripts` incompatibility in FT8/FT4 decoding.
- RTTY session cards losing focus/resetting mid-keystroke on every edit.
- Numeric inputs across all decoder modes silently dropping keystrokes in
  Firefox (a real Firefox focus-loss bug on reactively-bound number inputs).
- Dev mode no longer caches stale JS/worker/WASM bytes across reloads.
- Favicon reverted to the app's branded icon (a Vite scaffold default had
  overwritten it during the SolidJS migration).

## [0.4.0] - 2026-07-08

### Added

- FT8/FT4 decode confidence gate: OSD-decode marking, grid-vs-callsign geo
  plausibility check, and callsign quarantine before contacts/map admission.
- Hard-filter decoded callsigns by ITU prefix allocation, cutting false
  positives from marginal/garbage decodes (~75 prefix-table entries added).
- FT8 frequency-slice parallel decoding, replacing the time-window worker
  pool for real speedup on multi-core machines.
- Sortable FT message table and a live day/night terminator overlay on the
  FT contacts map.
- Firmware: TX time-out guardrail (TOT/TT), AGC level control (AL), PA bias
  (PM/PX), restart/factory-reset (SR/FD), reference-oscillator calibration
  (XF), and version query (FV) CAT commands, with matching web UI controls
  and a guided calibration wizard.
- FT contacts map: dark/light tile toggle, redesigned pin markers (with a
  distinct marker for the operator's own callsign), curved QSO lines, and a
  fading highlight on newly-added contacts.
- Map view (center/zoom), drag-resized panel sizes, list sort order, and
  spectrogram display preferences now persist across reloads for every
  decoder mode.
- Map centers on the browser's reported location by default (no marker
  added) when no saved view exists yet.

### Fixed

- Firmware CAT SET command parser hardened against dropped-`;` corruption
  on VO/AL/TT/A2/NR/DR/PM/PX/XF.
- Advanced settings panel showing blank TX Timeout / factory defaults under
  React StrictMode's double-invoked load effect.
- LCD S-meter ticking noise and freeze-on-CAT-connect on the uSDX firmware.
- Leaflet map losing sync with its container size after a manual resize,
  causing the day/night terminator to misalign; the terminator now also
  repeats correctly across wrapped world copies at low zoom.

### Changed

- FT8/FT4 workers load each WASM engine lazily on first use instead of
  both up front, halving idle memory per pool worker.
- Auto-CQ now respects a configurable minimum interval between unattended
  transmissions instead of firing on every eligible TX window.
- Firmware TX Timeout moved into advanced settings, queried on-demand.

## [0.3.0] - 2026-07-03

### Added

- **Retroactive audio capture**: Rec button downloads the last 30 s–5 min
  (gear-configurable) of input and TX audio as separate mono 16-bit WAVs —
  see the README's "Audio Ring Buffer (Rec)" section for details.
- Global-settings gear in the top bar (ring duration, fill state, clear).
- Perf testbed `--rec` flag: fake media audio, sparse random Rec clicks, and
  per-window browser memory tracking.

### Fixed

- Cumulative decode-Δ drift under CPU load: capture windows now re-align to
  the wall clock every cycle.
- UI freezes on new decoded messages at high contact counts: batched
  partials, cached parsing, virtualized lists, throttled contacts publish.
- Stale PD120 SSTV constants test (PD is a 4-component dual-luminance format).

### Changed

- `MAX_CONTACTS` raised from 500 to 1200.
- Dev-only `window.__ftInjectWindow` hook for performance tests.

### Known issues

- The FT8 decode CPU budget is a soft limit and can overrun by ~1 s per
  pass on slow machines (see README).

## [0.2.0] - 2026-07-02

### Added

- FT8 decoding engine switched to **ft8mon** (Robert Morris AB1HL, MIT) compiled
  to WebAssembly: full WSJT-X-style pipeline with LDPC belief propagation, OSD
  fallback, a-priori decoding, and multi-pass interference subtraction.
  Benchmark on ft8_lib's reference WAVs vs WSJT-X expected decodes: **310/353
  matched vs 257/353** for the previous engine. FT4 remains on ft8_lib, which
  also serves as automatic FT8 fallback.
- **Live message streaming**: decoded messages appear in the UI one by one as
  the decoder finds them during the window's decode pass; the contacts and
  auto-reply pipeline consumes them incrementally as well.
- **WASM status strip** in the FT8/4 panel: active engine, live decode progress
  bar (elapsed vs CPU budget; turns green when the window reaches the rolling
  average message count, amber when past budget), live decoded-message counter,
  and per-window decode time in the message list separators.
- **Runtime decoder tuning** (Tune button, applied live, persisted in
  localStorage): OSD depth, CPU budget (with data-driven suggested value marked
  on the slider — max observed last-message arrival over recent windows),
  subtraction passes, LDPC iterations, OSD threshold, decode band limits.
- **⟳ WASM reload**: respawns the decode worker and reloads both WASM modules
  without a page refresh.
- WASM telemetry in the bottom debug bar: engine(s), live heap usage
  (malloc'd bytes / reserved linear memory via `mallinfo`), last decode time,
  worker generation counter.
- Reproducible WASM build system: Docker/Emscripten Makefile that
  cross-compiles FFTW 3.3.10 (cached), plus `make test-modules` +
  `lib/wasm_build/testbuild/test_decode.mjs` regression benchmark comparing
  both engines against ft8_lib's reference WAV corpus.

### Changed

- ft8_lib wrapper candidate cap raised from 140 to 300 (matches the old
  TypeScript decoder's default).
- Vendored patched ft8mon at `lib/ft8mon` (Emscripten compatibility patches
  under `#ifdef __EMSCRIPTEN__`; see README).

### Removed

- `@e04/ft8ts` TypeScript FT8/FT4 decode path (superseded by the WASM engines
  in the previous iteration; ft8mon now replaces its decode quality as well).

## [0.1.0] - 2026-06-28

Baseline before the ft8mon engine work: browser-based decoding of RTTY, CW
(incl. dual-channel A/B), 15 SSTV modes, FT8/FT4 (ft8_lib WASM) with QSO
contact tracking / world map / ADIF export / auto-CQ + auto-reply transmit,
MFSK4–128 with FEC, WebGL spectrograms, radio CAT control (Kenwood TS-480
protocol, uSDX), PWA offline support.

[Unreleased]: https://github.com/acesso/Signal-Decoder/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/acesso/Signal-Decoder/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/acesso/Signal-Decoder/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/acesso/Signal-Decoder/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/acesso/Signal-Decoder/releases/tag/v0.1.0
