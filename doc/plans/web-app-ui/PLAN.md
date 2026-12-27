# The web app on the bridge's look, views and models

Status: phase 1 done (2026-12-27): tokens, fonts, shell, mode hues, controls, panels. Phase 2
done (2026-12-27): the models, the atlas colours, the globe and the flat map's QSO lines, the
contact cards (`lib/views/cards.ts`: the bridge's lines, edges by country) and the decode table's
CQ mark and ↩ answer; the bridge's `/ft8` globe runs on the bundle (`spiffs_data/ui/views.js`).
Phase 3 done (2026-12-27) as described in its "As built" note: the ruler, the labels and the marker
shades are shared; the two GL engines stay apart.

The bridge's pages (`/`, `/band`, `/ft8`; `doc/plans/bridge-web-ui/PLAN.md`) now have:

- a dark SDR look;
- a 2D and 3D waterfall with a rolling time ruler;
- a QSO globe and a flat map with glowing QSO lines and the Maidenhead grid;
- coloured decodes and contact cards;
- movable panels.

The web app (Solid + TypeScript + Tailwind; five modes: FT8/FT4, RTTY, CW, SSTV, MFSK) still
has its GitHub-dark look and fixed columns. This plan brings the bridge's look, views and
models to every mode of the web app. The drawing code lives once, in TypeScript, and the
bridge's pages use the same code.

## Decisions

- **One shared TypeScript core.** Each view's drawing code and its models move into
  framework-free TypeScript in `src/lib`:
  - the drawing code: canvas and WebGL, with no Solid in it;
  - the models: QSOs, colours, the grid memory.
  The web app wraps them in thin Solid components. The bridge gets an esbuild bundle of the
  same code, as `decoders.js` already is (`npm run build:bridge-decoders`). The bridge pages
  move onto the bundle view by view.
- **Order: the look first, then the FT views, then the shared waterfall.**
  - The look: the bridge's styling in all five modes, so they read as one product.
  - The FT views: the globe, the flat map with lines and grid, the cards, the atlas colours.
  - The waterfall: the 2D/3D view with the time ruler and mode-hue markers, in every mode.
- **Replaced in place.** Each phase changes the live UI directly, release by release. There is
  no switch or second UI, so each phase must leave every mode working.
- **The bridge's movable panels.** Every mode's panels can be dragged to reorder (⠿), widened
  to a full row (⇔) and collapsed (▾), saved per mode in the browser.

## What moves where

| The bridge has (`spiffs_data/`) | Shared core (`src/lib/…`) | The web app shows it in |
|---|---|---|
| `ui/ui.css` tokens, fonts (Inter, JetBrains Mono), `ui.js` (segmented controls, glass boxes, tabs) | `src/styles/ui.css`, the token set as Tailwind theme values | every mode |
| `colors.js` (a hue per mode, a shade per track, patterns past three tracks) | `lib/colors/tracks.ts` | mode tabs, markers, badges, session chips |
| `callcolor.js` (callsign colours) | `lib/colors/callColor.ts`: the atlas (`doc/plans/callsign-colour/PLAN.md`) | every decode, card, list, map |
| — (planned) the call → grid memory | `lib/models/gridMemory.ts` | FT; the colours everywhere |
| `ui/globe.js` QSO model (`addMsg`, steps, pulses, selection) | `lib/models/qsos.ts` | FT |
| `ui/globe.js` drawing (WebGL globe, tiles, grid, lines, labels) | `lib/views/globe/` | FT map panel |
| `ui/globe.js` flat-map overlay (lines, lights, grid) and `ftmap.js` | `lib/views/flatmap/` (on Leaflet, which the web app has) | FT map panel |
| `ui/bandv.js` time ruler, decode rows | `lib/views/waterfall/ruler.ts` | every mode's waterfall |
| `ui/terrain.js` 3D waterfall | merged with the web app's own `GLSpectrogram` terrain view (see below) | every mode |
| `ftmap.js` contact cards, tooltips | `lib/views/cards.ts` (markup and data, Solid renders it) | FT contacts |
| `panels.js` movable panels | `lib/ui/panels.ts`, with a `<Panel>` component | every mode |

The web app's `GLSpectrogram.tsx` already has a 2D waterfall and a 3D "terrain" view. The
bridge's `terrain.js` is a later, independent take: it falls toward the viewer, has the time
axis and draws decodes on the ground. **The two merge into one** in `lib/views/waterfall/`: a
WebGL2 renderer fed rows of power, with a 2D/3D switch, the time ruler, the colour maps and
mode-hue markers. Both the web app and the bridge's `/band` use it.

## Phase 1: the look (all modes)

- **Tokens.** The bridge's `--ui-*` palette (page, card, glass, lines, three text inks,
  accent, good, warn, bad) and its type: Inter for text, JetBrains Mono for numbers,
  frequencies and messages, self-hosted from `public/fonts`. They become Tailwind theme values,
  so the components' hard-coded `#0d1117`/`#30363d`/`#8b949e` classes become token classes. A
  codemod does the bulk; the odd cases are fixed by hand.
- **Controls.** Segmented controls, toggles, number fields, buttons and chips get the bridge's
  shapes (`ui.css`), in shared Solid components (`NumberField`, `TextField`… exist already and
  get restyled).
- **Panels.** A `<Panel id title>` component with the bridge's header (⠿ ⇔ ▾) and
  `lib/ui/panels.ts`. Each mode's columns become a panel layout with a default arrangement,
  saved per mode.
- **The shell.** The header (title, mode tabs in mode hues), the Start/Reset/Rec bar, the
  Radio CAT strip and the footer stats are restyled. They keep their behaviour.
- **Mode hues.** The tabs, the Start button and the markers take each mode's hue from
  `colors.ts`. The bridge gives RTTY, PSK, MFSK and SSTV one shared "data" hue. The web app
  has a tab for each, so they get their own hues there, chosen with the palette validator
  against the existing set (FT8 violet, FT4 cyan, CW green…). The bridge keeps "data" for its
  tracks.
- **As built:** `src/index.css` (`@theme` tokens, `.ui-*` controls), `src/lib/colors/tracks.ts`
  (mode hues; RTTY #818cf8, SSTV #f472b6, MFSK #ea580c), `src/lib/ui/panels.ts` and
  `src/components/PanelRow.tsx` (layout `layout:<mode>` in localStorage).
- **Done when** all five modes and Settings, the calibration wizard and the PWA prompts use
  only tokens. A screenshot test of each mode in headless Firefox (no Chromium) shows no
  leftover GitHub greys.

## Phase 2: the FT views

- **The models.**
  - `qsos.ts`: QSOs from messages (pairs, steps, done, pulses, new-QSO birth, ours/live/
    selected).
  - `callColor.ts`: the atlas, with its tests.
  - `gridMemory.ts`: call → grid, gated by `latLonPlausibleForCountry`, 30 days.
  They take over `FTContactsPanel`'s and `parser.ts`'s own colour and grid code.
  `Contact.color` stops being stored and is derived.
- **The map panel.** `[ Globe | Map ]` as on the bridge:
  - The globe: Satellite, Terrain, Streets, Outline; names, borders and roads painted on the
    ground; the Maidenhead grid; QSO lines with lights and the grow animation; rings round the
    selected station; zoom on the cursor.
  - The flat map: the web app's Leaflet map (`FTLeafletMap`) gets the QSO lines, lights and
    grid overlay.
  - The QSO list (Ours, All live, None) sits beside both.
  - The offline outline comes from the web app's own `coastlines.ts`, which already generates
    the bridge's `geo.js`.
- **Decodes and cards.** The decode table gets the bridge's columns and the CQ and answer
  marks. The contact cards come from `cards.ts`. Callsigns everywhere use the atlas colours,
  and opening a card centres the globe on the station.
- **As built so far:** `lib/views/globe/` (`GlobeView.ts` behind a `GlobeHost`: the book, the
  places, the stations, the colours and labels come from the host; `geom.ts`, `maidenhead.ts`,
  `styles.ts`, `shaders.ts`, `land.ts` with the coastline rings), `lib/views/flatmap/QsoOverlay.ts`
  (a canvas over Leaflet, under its markers) and `src/components/FTQsoMap.tsx` (the toggle, the
  controls and the QSO list, fed from the contacts' messages).
- **Cards and decodes as built:** `lib/views/cards.ts` holds the edge colour modes (country, the
  default; callsign, SNR, age, worked, distance: the card edge and its map pin alike), the bridge's
  SNR steps and the card formats. A collapsed card has the bridge's three lines: the call, flag,
  marks and age; country, locator, distance, bearing, SNR (best) and the tx/rx/worked counts; its
  last message. The decode table marks a CQ and puts ↩ after it while the Transmit panel can
  operate (`lib/ft/answerChannel.ts`): it queues that station's next step, as the panel's own
  suggestion would. Its columns stay the web app's (no track column: the web app has one source).
  Every callsign in a message has its atlas colour, contact or not (`FTMsgText.tsx`).
- **The bridge follows.** `/ft8` switches from `globe.js`/`ftmap.js` to the bundle
  (`spiffs_data/views.js`, gzipped). It has to fit the storage partition (today ~380 KB of
  956 KB) and keep the S3's limits: no new polls or sockets.

## Phase 3: the waterfall in every mode

- **One renderer** (`lib/views/waterfall/`): 2D and 3D, the rolling UTC ruler (5, 10, 30 s
  marks, outside the plot, kept on zoom), falling down in 2D and toward the viewer in 3D, the
  colour maps the web app has (Turbo…), and markers in the mode's hue and the session's shade.
- **Per mode:**
  - FT: decodes on the waterfall in callsign colours.
  - RTTY: the mark and space pair per session, in its shade.
  - CW: the A/B channels.
  - MFSK: the tones.
  - SSTV: the sync and image band.
  `SignalAnalysisPanel` keeps its spectrum and controls around the new renderer.
- **The bridge's `/band`** moves its 2D and 3D views onto the same renderer. Its track model
  (`GET /tracks`) feeds the markers.
- **As built:** `lib/views/waterfall/` holds the rolling UTC ruler (`timeRuler.ts`: the marks,
  the painter, `RowClock` for the rows' real pace) and the labels (`labels.ts`: placed at a
  frequency and a time, stacked up to four lines, the 3D variant over a projection, `senderOf`).
  - The web app: every mode's 2D waterfall has the ruler beside it and its time lines roll; 3D
    has the newest row at the far edge, the history falling toward the viewer, 128 rows, UTC
    marks along the side. FT puts its decodes' senders on both, where each transmission ended,
    and keeps its own slow default speeds. Markers use `appMarkerShade` (the mode's hue lifted
    toward white: RTTY's mark and space per session, CW's tones, MFSK's default, SSTV's sync and
    image band).
  - The bridge's `/band` draws its ruler with the same code and the FT labels on its 2D
    waterfall (`ui/wf.js`, `npm run build:bridge-wf`).
  - Not shared: the GL engines. `/band`'s (WebGL2, `band.js` rings and zoom ring, `terrain.js`
    with styles, presets and picking) and the web app's (`GLSpectrogram.tsx`, WebGL1 with its
    CPU fallback) stay apart: one would have to be rewritten into the other, for the same
    picture. Its 3D time labels stay `terrain.js`'s own.

## Tests and checks

- **Unit tests** (Jest) for the models: QSO steps, colour atlas, grid memory, track shades.
- **The same colours on both sides:** the bundle's output compared with the web app's.
- **Each phase:** every mode loads and decodes its test recording (the existing `test:fast`
  fixtures) and shows no page errors in headless Firefox. The bridge's pages are checked on the
  S3 before each upload, as now.
- **Palette checks** with the dataviz validator for the new mode hues and the atlas.

## Open points

- **The web app's light mode.** The callsign colours have a light variant today, but the app
  itself is dark only. This plan keeps it dark only.
- **Mobile.** The bridge's panels work at phone widths only roughly. The web app needs a
  single-column fallback below about 900 px.
- **The LCD views** (`src/lib/lcd`, `lcd-client-views` plan) stay as they are, but read the
  shared colours.
