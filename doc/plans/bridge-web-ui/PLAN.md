# Plan: a modern look for the bridge's web pages

Status: built. Phases 0–4 and 6–8 ran as extra views beside the old pages
(`/v2`, `/v2/band`, `/v2/ft8`) on 2026-12-26; the same day they replaced
`/`, `/band` and `/ft8` (phase 5), and `/v2…` now redirects to them. See "As
built" at the end for where the build differs from the steps below.

## Goal

The band monitor (`/band`) becomes a high-contrast dark SDR workstation: a slim
header and toolbar, a sidebar of track cards, a frequency ruler over a live
spectrum and the waterfall, mode-coloured passband curtains, a crosshair readout,
and a bottom drawer for decodes and spots. Then the bridge page (`/`) and `/ft8`
take the same look. Everything that works today keeps working: the WebSockets,
the DSP, the FPGA and S3 telemetry, the decoders and their controls, TX.

## Decisions (2026-12-26)

- **Colours: a hue per mode, a shade per track.** Each mode has one hue (the
  palette below); each track is a shade of its mode's hue, in track order, so
  two FT8 tracks are both violet but tell apart. This replaces `/ft8`'s per-track
  palette (`colors.js` `TRACK_PALETTE`) on every page, `/ft8` included.
- **Fonts: Inter and JetBrains Mono, served by the bridge.** Pages get served
  gzip-compressed first (713 KB of pages become 228 KB), which leaves room for
  the fonts. No dependency on the internet.
- **Scope: `/band` first, then the same look on `/` and `/ft8`** (shared style
  and components, no layout overhaul there).
- **Rollout: a new page beside the old.** The new views live under `/v2`
  (`/v2`, `/v2/band`, `/v2/ft8`) until they do everything the old ones do,
  then take over; the old ones go.
- **A 3D terrain view, toggled `[ 2D | 3D ]`** (added the same day): drawn with
  the page's own WebGL2 code, in the same context as the 2D waterfall and from
  the same history and palette textures. Not Three.js: that would need its own
  context, so a second copy of the history and 180 KB more on the bridge, and
  its raycaster can't pick a shader-displaced surface anyway.
- **`/ft8` gets a globe** (added the same day), modelled on Stratolink's
  dashboard (stratolink.org/dashboard): the globe is the default, with a
  `[ Globe | Map ]` toggle that keeps today's flat map. Its centre is QSO
  lines: a straight line from station to station for every QSO heard (other
  stations' too), shown for the QSOs the operator selects, glowing, with a
  light moving inside it for each message.

## What exists

| Page | Files | Size (gzip) |
|---|---|---|
| `/` bridge page | `index.html`, `app.js`, `style.css`, `panels.js` | 248 KB (69 KB) |
| `/ft8` | `ft8.html` (inline styles), `ft8.js`, `ftmap.js`, `geo.js`, `callcolor.js`, `colors.js` | 155 KB (52 KB) |
| `/band` | `band.html` (inline styles), `band.js`, `tracks.js`, `engines.js`, `decoders.js`, `ft8lib.*`, `ftworker.js` | 296 KB (101 KB) |
| `/mode` | `tang.js` | 8 KB (3 KB) |

Page storage: 956 KB, 725 KB used. Three separate style systems today.

`/band` already has most of the prompt's parts, just plainer:
- **Header:** state, UTC clock, VFO with Set, TUNE, Reset layout.
- **Toolbar:** Span, Contrast, Speed, Images, Auto tracking, Clean radio noise, Pause.
- **Mode chips:** `KINDS` in `band.js`: FT8, FT4, JS8, WSPR, SSB, CW, Data, Carrier, Spot.
- **Panels:** Tracks and Detected in a side panel, a Signals list.
- **Viewport:** a spectrum, a WebGL waterfall with an inferno-like palette, overlays, a tooltip.

Its data:
- **WebSockets:** `/iq-spectrum`, `/iq-passband`, `/audio`.
- **Polls:** `/fpga-monitor/rows` and `/fpga-track/zoom` (150 ms), the tracks' slots (1 s), `/ft8/radio` (5 s), the FT8 decodes (7.5 s), `/tracks` (2 s), `/ft8/psk` (30 s).
- **On demand:** `/tune`, `/voice-tx`, `/fpga-track/spectrum` and `/fpga-track/iq`.

## Constraints

- **Internal RAM on the S3 is tight** (7 KB free at the time of writing). Every
  open socket costs some, and many polling sockets made OTA uploads fail before.
  The new pages add no polls and no sockets; they reuse the old ones, or merge them.
- **The browser decodes too:** `/band` runs ft8_lib (WASM) in a worker for its
  tracks. The 3D view must not starve it: no drawing while hidden, a frame cap,
  and a smaller mesh when frames run late.
- **No internet assumed:** fonts and everything else come from the bridge.
- **`lcd_icons.txt` is read by the firmware** (the status LCD): it stays
  uncompressed.
- **The A1S** (256 KB page storage) is not maintained; nothing here targets it.
- **Levels are relative:** the waterfall rows are relative to the noise floor
  (0.75 dB steps, floor at 32), not dBFS. Readouts say "dB over the floor"
  unless a calibration is added (see Open items).
- **Hardware first:** each phase is checked on the bridge in a browser, not just
  in a build.

## Design system (shared by every page)

One stylesheet `ui.css` (tokens and components) and one `ui.js` (small helpers),
loaded by every page.

**Surfaces:**
- waterfall canvas `#07090f`
- header and drawer bars `#0d111a`
- cards `#111622`
- borders 1 px `rgba(255,255,255,0.08)`

Text uses text tokens: primary, secondary and muted. It never takes a mode colour;
a coloured mark next to the text carries the identity.

**Type:**
- Inter for labels.
- JetBrains Mono with `font-variant-numeric: tabular-nums` for frequencies,
  clocks, levels and callsigns, so live numbers don't jitter.
- Self-hosted woff2, Latin subset, weights 400 and 600 of each (about 4 × 20–25 KB),
  with their OFL licence files.

**Mode hues** (chips, badges, curtains, card borders):

| Mode | Hue | Also used for |
|---|---|---|
| FT8 | `#a855f7` violet | |
| FT4 | `#06b6d4` cyan | |
| SSB | `#f59e0b` amber | AM (voice) |
| JS8 | `#f97316` orange | |
| WSPR | `#f43f5e` rose | |
| CW | `#10b981` emerald | |
| Data | `#6366f1` indigo | RTTY, PSK, MFSK, SSTV |
| Carrier, unknown | neutral slate | |
| Spot | white outline | |

**Track shades:**
- A track's colour is its mode hue at a lightness step, in OKLCH, by its place among that mode's tracks: base, lighter, darker, lighter still, and so on.
- `colors.js` computes it (`trackColor(id, tracks)` keeps its signature), so `/ft8`, `/` and `/band` agree.
- The shades are checked with the dataviz palette validator against both surfaces (`#07090f`, `#111622`): adjacent shades must stay apart, and each must be readable on the background.
- If a mode needs more shades than pass, they cycle with a stripe or dash as a second cue.

**Status colours stay reserved:** live green, warning, error, each always with a word or an icon. A mode hue is never used for a status.

**Components:**
- header bar
- toolbar with compact selects and toggles
- pill chips with a dot and an active glow
- cards with a 3 px left border
- badges
- accordions
- bottom drawer with tabs
- popover
- glass tooltip (`backdrop-filter: blur(12px)`)

## Phases

### 0. Groundwork (firmware and shared files)

1. **Gzip at build time.**
   - A CMake step copies `spiffs_data` into the build directory, gzips every text and wasm file (`-9`, keeping the name plus `.gz`) except `lcd_icons.txt`, and builds `storage.bin` from that copy.
   - The static handler in `control_page.c` sends `<file>.gz` with `Content-Encoding: gzip` when it exists, otherwise the plain file. That covers every page, including the ones with their own handlers (`/`, `/ft8`, `/band`, `/mode`).
2. **Fonts:** the subset woff2 files and the licences in `spiffs_data/fonts/`, served with a long `Cache-Control` (they never change).
3. **`ui.css` and `ui.js`** with the tokens and components above. **`colors.js`** gets the mode hues and track shades, replacing `TRACK_PALETTE`. The track colours on `/ft8` and `/` change at this point; that's the agreed rule.
4. **Check:**
   - The pages load gzip-compressed (curl `-H 'Accept-Encoding: gzip'`, sizes).
   - `/ft8` and `/` look the same as before apart from the new track shades.
   - An OTA upload with a page open still works.

### 1. `/v2/band` shell

1. **Share the logic.** Split `band.js` into a core (the rings, the WebGL waterfall, the polls and WebSockets, the tracks, TX and listen) and a view. `/band` and `/v2/band` load the same core, so two copies of the logic never drift.
2. **Primary bar** (44 px):
   - Left: the title, a "Live · S3" pill that pulses green while rows arrive (honest: driven by data age, grey when stale), the UTC clock, a large VFO readout in `7.050.000` form with step up/down (CAT, as Set today) and TUNE.
   - Right: a Settings popover and Reset layout.
3. **Secondary bar** (36 px):
   - Left: Span, Contrast, Speed, Pause and Clean noise.
   - Right: the mode chips (FT8, FT4, JS8, WSPR, SSB, CW, Data).
   - Images and Auto tracking move into the Settings popover.
4. **Layout:** a grid with the sidebar (260 px), the viewport and the drawer. The panel layout keeps being saved as today (`panels.js`).

### 2. Sidebar

1. **Track cards:**
   - A 3 px left border in the track's shade.
   - Title and frequency in mono (`FT8 40m — 7.074.000 USB`), the width (`3.0 kHz`), the mode badge, and a decoder badge (`DEC FPGA`, `DEC S3` or `MANUAL`, from the track's engine and slot).
   - A small activity mark (decodes in the last minutes) and × to remove.
   - Everything today's cards do stays: follow, skip, decode, record, listen and the engine options.
2. **PSK Reporter card:** spots sent (`/ft8/psk`, the count the firmware keeps), the last upload, errors.
3. **Accordions** for Tracking slots and Detected.
4. **Telemetry footer pill:** the FPGA design and version (`/fpga-mode`), the decoder, the span.

### 3. Viewport

1. **Frequency ruler:** major and minor ticks with mono MHz labels, following span, pan and zoom.
2. **Spectrum** (top 22 %):
   - dB grid lines in "dB over the floor".
   - The live trace in `#e0f2fe` over a vertical gradient fill (`rgba(56,189,248,0.35)` to transparent).
   - A faint peak-hold trace that decays slowly, to show bursts.
   - All from the rows already received, no new data.
3. **Waterfall** (the rest):
   - Today's WebGL path, the inferno palette from `#07090f` up through violet and magenta to gold and white.
   - Turbo as an option in Settings.
4. **Curtains:**
   - Each track's passband as a full-height band in its shade at 10–12 % opacity, with a pill badge on top (`FT8 40m`, `SSB 7.085 LSB`).
   - Draggable edges that save the track's `lo` and `hi` (`POST /tracks`). Spots get curtains too.
5. **Crosshair readout:**
   - A glass tooltip following the cursor: the frequency (`7.074.420`), the level (dB over the floor), and `+ Track`, which starts a track at that frequency with the usual width for the mode under the cursor.
   - It replaces today's `#tip` for the waterfall.

### 4. Bottom drawer (Signals and decodes)

1. **Tabs:**
   - **Decodes:** the FT8 and FT4 decodes the page already polls, in mono rows: UTC, mode, frequency, SNR, DT, message. Callsigns open the `/ft8` card.
   - **Spots:** today's Signals list.
   - **Waterfall settings:** the palette, black level, range, speed.
2. **Collapsible;** its height is saved with the layout.
3. **Status bar:** the spectra count, rows/s, the noise floor (relative), and hardware status (FPGA link, S3 decoder, Wi-Fi RSSI from `/system-stats` at the pace it is already read, or not at all).

### 5. Swap

1. A parity checklist made from `band.html` and `band.js` at the start of phase 1 (every control, panel, WebSocket and action). When it's all ticked, `/v2/band` becomes `/band`, the old view and its view code go, and the storage it used is freed.
2. **Check:** a full operating evening on the new view (listen, TUNE, voice TX on a 40 m spot, tracks added and moved), no page errors, the same socket count as before, an OTA upload with the page open.

### 6. 3D terrain view (`[ 2D | 3D ]`)

1. **Toggle and data:**
   - A segmented `[ 2D | 3D ]` pill in the header, next to Settings.
   - Switching keeps the history and never touches the polls, WebSockets or decoding. Both views read the one ring (`ring`, `Uint8Array(ROWS × NB)`, 1200 × 4096) through its one R8UI texture, uploaded row by row as today.
   - The mode is saved with the layout.
2. **Terrain:**
   - A grid mesh made once (about 1024 × 300 vertices; smaller when frames run late), drawn in the 2D waterfall's WebGL2 context.
   - **Vertex shader:** reads the ring texture at the row offset of the newest row, so the terrain scrolls by a uniform, not by rebuilding the mesh. It takes the highest of the bins each vertex covers (as the 2D view does per pixel), applies the floor clip and contrast, and lifts the vertex by the elevation scale.
   - **Fragment shader:** colours through the same 256-entry palette texture as 2D (inferno, turbo), with a fine frequency and time grid and slope shading, so weak signals stand out from the `#07090f` floor.
   - **Render styles:** Surface; Ridges (one line per row slice, stacked); Hybrid (surface plus a wireframe).
   - Span, pan and zoom follow the 2D view's.
3. **Camera:**
   - Orbit with left-drag, pan with right-drag, zoom with the wheel, all damped.
   - Presets: Isometric, Top-down, Low-angle ridge, Side profile, each eased over about 0.5 s.
4. **3D control panel:**
   - Glass, top right of the canvas (`rgba(15,20,30,0.72)`, blur 12 px).
   - Holds the presets and sliders for Elevation, Floor clip and Render style.
5. **Tracks in 3D:**
   - Each track and spot is a translucent vertical ribbon over its passband, in its shade at 12 %.
   - A pill label on top, as DOM elements placed by projecting their 3D anchor each frame (no CSS2DRenderer needed).
6. **Picking:**
   - The pointer's ray is walked over the height field on the CPU, from the same ring data, to find the frequency and row it hits.
   - The glass readout shows the frequency, the level (dB over the floor), the row's UTC time (from the row sequence and rows/s) and `+ Track`, as in 2D.
7. **Cross-section (optional, off by default):** hovering or clicking a point shows that row's spectrum, and the history of that frequency over time, in a small panel in the bottom drawer.
8. **Budget:**
   - No drawing while the tab or the 3D view is hidden; a 60 fps cap, with 30 fps as an option.
   - The mesh shrinks when frame times grow, so the page's own decoders keep their pace.
9. **Check:**
   - Switching 2D, 3D, 2D keeps the history.
   - The browser's decodes per window stay the same with 3D on as with it off (counted over 10 minutes each).
   - Frame times stay within budget on the operator's machine.
   - No page errors.

### 7. `/` and `/ft8` restyle

1. Both pages load `ui.css` and `ui.js`, and take the header bar pattern, surfaces, cards, chips, type and mode and track colours.
2. Their inline styles move into the shared file where they're the same.
3. No layout changes beyond that (a separate plan if wanted later).
4. **Check:** screenshots before and after, nothing missing, no page errors.

### 8. `/ft8` globe (`[ Globe | Map ]`)

**The model:**
- Stratolink's dashboard is a Mapbox GL globe:
  - A muted basemap with ocean-depth shading.
  - Coverage rings, and lines from a balloon to the stations that heard it.
  - A shaded day/night line, and a key card top right.
  - Cards beside the globe, and a replay timeline that scrubs the history.
- Mapbox itself is out: it needs an account token and internet map tiles, and it would send the station's position to an outside service.
- The bridge's globe is drawn by the page itself, offline, from the map data it already serves (`geo.js`: Natural Earth 1:110m coastlines and the callsign prefixes, 31 KB).

**Steps:**
1. **Globe:**
   - WebGL: a sphere textured with an equirectangular image of the land, drawn once into an offscreen canvas by today's map code. The texture is redrawn only when the theme changes, so the globe needs no polygon clipping.
   - Land and ocean in the dark tokens (land slate, ocean `#07090f` with a faint rim lighting), a fine graticule, and a thin atmosphere glow at the edge.
   - Day and night: the shader shades the night side from the sun position `ftmap.js` already computes, with a soft twilight band (the grey line FT8 operators watch).
2. **On the globe:**
   - Home (the station's grid) as a marker.
   - Every contact as a dot in its track's shade (the mode hue and track shade rule). Stations that heard us (PSK Reporter) are outlined.
   - The QSO lines: see step 3. No route or history paths, only straight lines between the two stations.
   - Distance rings around home (1,000, 5,000 and 10,000 km), as Stratolink's coverage rings.
   - Callsign labels, thinned out where they crowd. Lines and dots on the far side are hidden.
3. **QSO lines, the centre of the view:**
   - **What gets a line:** every QSO the page hears, ours and those between other stations. A QSO is a pair of calls exchanging messages (`K1ABC W4PSK -12`, `W4PSK K1ABC R-08`, `RR73`, `73`), built in the page from the decodes it already polls. Each QSO has its mode, track and step (calling, reports, RR73), and its start and last times.
   - **Station positions:** from a grid heard from that station (in its CQ or a message), otherwise its callsign prefix's country. The line ends in a solid dot for a grid and a hollow dot for a country guess.
   - **The line:**
     - Straight from station to station: the great circle, the straight line on a sphere, lifted a little off the surface by its length so it reads as one stroke crossing the globe.
     - In its track's shade, drawn as a glowing ribbon: a bright core with a soft falloff, added onto the dark globe.
   - **The moving light:**
     - Each decoded message sends a bright pulse with a short tail along the line, from its sender to the station it calls, so the exchange plays out: their call, our report, their R-report, RR73.
     - Between messages, a dimmer light drifts along the line while the QSO is live.
     - A finished QSO (RR73 or 73) keeps a steady thin line for some minutes, then fades.
   - **Selecting:**
     - A QSO list beside the globe (calls, mode, step, age). Clicking a row toggles its line, and clicking a station shows all its QSOs.
     - Quick toggles: "ours", "all live", "none". Our own QSOs are always on unless turned off.
     - Selecting a QSO eases the globe round to bring the whole line into view.
   - **How it's drawn:**
     - Each line is a triangle-strip ribbon facing the camera, from the great circle sampled about every 2°.
     - The fragment shader draws the glow across the ribbon, and the pulses along it (their positions and ages passed as uniforms).
     - Additive blending on the dark globe gives the glow without a post-processing pass.
     - A light bloom pass is an option if it's cheap enough on the operator's machine.
     - A few dozen live lines at once stay well within budget.
4. **Interaction:**
   - Drag to rotate (with inertia), wheel or pinch to zoom.
   - Click a dot to open its contact card, as on the map today. Opening a card anywhere (the decode list, the log) eases the globe round to that station.
   - The camera is kept when cards open and close. No spin by default; a slow idle spin is an option.
5. **Around it:**
   - A key card top right, collapsible: the dot types (grid or country guess), QSO lines and their pulses, rings and day/night.
   - A layers menu: QSO lines, Rings, Day/night, Labels, Heard-by (PSK Reporter).
   - The contact cards stay beside it, as today.
6. **Replay (later, optional):** a timeline under the globe that scrubs the last hours of contacts the page holds, moving the day/night line with it.
7. **Size:** about 25–35 KB of code; `geo.js` unchanged; no new data from the bridge.
8. **Check:**
   - Globe and Map show the same contacts.
   - A live QSO between two other stations gets its line, and each decoded message sends a pulse the right way.
   - Our own QSO's line plays its steps as they happen on air.
   - A card opened from the decode list eases the globe there.
   - Frame time and the page's own decoding are unchanged with the globe idle.
   - No page errors.

This phase needs only phase 0 (the tokens and `colors.js`), so it can come before the `/band` work if wanted.

## Checks for every phase

- **Headless Firefox** (playwright-core, own processes, never port 3000): screenshots of old and new side by side, and page errors.
- **On the bridge:**
  - `ss -tn` with the page open (no more sockets than before).
  - `/system-stats` internal RAM before and after.
  - One app OTA upload with the page open.
- **On air:** checked by the operator.

## Where this differs from the prompt

- **Levels:** "dB over the floor" instead of "dBFS" until calibrated.
- **Track colours:** shades of the mode hue rather than one colour per mode.
- **Telemetry:** the footer's FPGA, decoder and span values come from the live APIs (for example `ft8 0.32`, the current span); nothing is hard-coded.
- **Mode chips:** JS8, WSPR, CW and Data are what the band map already classifies. AM folds into SSB's hue, and RTTY, PSK, MFSK and SSTV into Data's.
- **The 3D view's code:** the page's own WebGL2 rather than Three.js, its OrbitControls and CSS2DRenderer (see Decisions). It still has the same features: orbit camera, presets, labels, picking.
- **The 3D view's levels:** in "dB over the floor", like 2D.
- **The `/ft8` globe:**
  - Drawn by the page from the bridge's own map data rather than Mapbox (no token, internet or tiles).
  - Ocean depth and city lights only online (NASA GIBS, see As built); the offline globe has the outlines only.

## Open items

- **Absolute levels:** dBFS or dBm would need a calibration point (the FPGA monitor's gain chain to the ADC's full scale). Not in this plan.
- **Fewer polls:** merging the band page's polls into one WebSocket would also help the S3's internal RAM. Worth doing during phase 1 if the core split makes it easy; otherwise a follow-up.

## As built (2026-12-26)

- **URLs:** `/`, `/band` and `/ft8`, in the new look. The old band page
  (`band.html`'s light view) is gone; `band.html` is the new one.
  `/v2`, `/v2/band` and `/v2/ft8`, where the views ran first, redirect.
- **No core split.** `band.html` loads `band.js`, `tracks.js`,
  `decoders.js` and `engines.js` and keeps every element ID they use;
  `ui/bandv.js` then replaces their drawing functions (classic scripts share
  one global scope, so a later script can reassign a top-level function).
  `index.html` and `ft8.html` load `ui.css`, `skin.css`, `ui.js` and
  `skin.js` (and on `/ft8` `globe.js`). One copy of the logic, no new polls
  or sockets.
- **Files:** fonts and the new code in `spiffs_data/ui/` (`ui.css`, `ui.js`,
  `skin.css`, `skin.js`, `band.css`, `bandv.js`, `terrain.js`,
  `globe.js`, the four woff2 files and their OFL licences). `GET /ui/*`
  serves them on every board; woff2 are cached for a year.
- **Gzip:** `main/gzip_pages.cmake` builds the storage image from a gzipped
  copy (`NAME.gz` only, level 9, `lcd_icons.txt` and binary files left
  plain); the page server sends `NAME.gz` with `Content-Encoding: gzip`.
  The whole image is about 330 KB, fonts included, of the 956 KB partition.
  Flash the app before the storage image: older firmware can't serve a
  `.gz`-only file.
- **Track shades:** three validated shades per mode hue (`MODE_SHADES` in
  `colors.js`); the fourth track of a mode and on reuse them with a dashed,
  then dotted, curtain (`trackPattern`).
- **Time ruler** (added at the operator's request): both waterfalls have a
  rolling UTC ruler in gutters beside the waterfall, marks every second,
  larger at 5, 10 and 30 s, labelled at the spacing that fits. It follows
  the row rate of the span and of a zoomed track.
- **3D:** the newest row is at the far (top) edge and the history falls
  toward the viewer, as the 2D waterfall falls down. Time labels on both
  sides roll with it. The cross-section panel (step 6.7) is not built.
- **Drawer decodes** colour their callsigns with the shared `callcolor.js`
  (`colorMessage`); a callsign opens `/ft8#call=…`, which opens its card.
- **Globe:** QSOs are built from the decodes the page already has (and our
  own TX); "Ours", "All live" and "None" select them. Lines are thin (a
  4 px ribbon, 2.6 px once finished). A QSO that starts while the page is
  open draws its line from the caller to the station it calls, the far end
  flashing as it lands. Opening a contact's card centres the globe and the
  distance rings on that station and shows all its QSOs of the last hour at
  once, finished ones included, zoomed out to fit them.
- **Globe map: Satellite | Terrain | Streets | Outline** (added at the operator's
  request, "as Stratolink's"): Outline is the bridge's outlines, offline, as
  planned. The other three are online; the browser loads, without key or
  account, raster tiles only, so every name, border and road is painted on
  the ground (the operator's call: only the stations' callsigns float):
  - Satellite: NASA GIBS Blue Marble shaded relief and bathymetry (EPSG:4326,
    level 3) for the whole globe, Esri World Imagery (Web Mercator, to
    level 16) for the part in view. Terrain: GIBS ASTER GDEM colour shaded
    relief for both (to level 11, 31 m). Streets: the flat map's own
    OpenStreetMap tiles (level 2 whole, to 18 in view, at the level Leaflet
    would pick), darkened in the shader by the flat map's CSS filter, so the
    detail comes as on the flat map (the operator's ask); it has its names and
    roads.
  - Over them, a patch of up to 8 × 8 Mercator tiles at the zoom's level:
    Esri World Boundaries and Places (names, borders) and World
    Transportation (roads). The overlay's level follows CSS pixels, so its
    lettering keeps its size on a high-DPI screen.
  - VIIRS Black Marble (level 2) for the city lights on the night side; they
    fade, and the night lightens, as the view zooms in to a region.
  - The shader maps each pixel to lat/lon or Web Mercator from its sphere
    position (mip level from the mesh's uv); the mesh is 128 × 256, the dots,
    rings and line ends sit 2 km up, so the view zooms to a few km.
  - CARTO's keyless basemaps now answer "API key required"; Natural Earth's
    vector names were dropped with the floating labels. Layers: QSO lines,
  Rings, Day/night, Labels, Grid (and online: Names, Roads).
- **Grid:** the Maidenhead grid, drawn by the page on a Mercator canvas for the
  part in view (offline too): fields, squares, subsquares, each level's lines
  from 30 px a cell, names at the finest level that fits, a steady size on
  screen.
- **Flat map QSOs:** the QSO list and lines on the flat map too, on a canvas
  over Leaflet or the offline outline (the same QSOs, selection, glow, lights
  and grow animation as the globe); a row fits the map to its line.
Not built: Heard-by (the bridge doesn't fetch
  PSK Reporter's reports of us), idle spin, replay.
