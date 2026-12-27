# Callsign colours from the station's place

Status: planned (2026-12-27). Not built.

Today a callsign's colour is a hash of its text (`src/lib/ft/callsignColor.ts`, copied to the
bridge as `firmware/esp32-cat-bridge/spiffs_data/callcolor.js`): stable, but it says nothing.
Two stations next door can be red and blue, and two stations an ocean apart can be twins.

This plan makes the colour come from where the station is, so stations close together get
similar colours. A station whose grid isn't known yet gets a placeholder colour from what its
callsign tells: its country and, for big countries, its call area.

## Decisions

- **The colour comes from the place itself, not from the bearing from our station.** A place
  has the same colour on every page, for every user, whatever our own grid is.
- **Each colour is the place plus a small nudge from the callsign.** The place picks the colour
  family, and a hash of the callsign nudges it a little. Stations in one city look alike but
  are not identical.
- **An unknown grid gets the same colours, slightly muted.** The placeholder comes from the
  country or call area, with less chroma, so it reads as a guess. When the grid arrives, the
  colour moves to the exact place, usually a small shift.
- **Learned grids are remembered in the browser.** A call → grid memory in `localStorage`,
  shared by the bridge's pages (one origin). The web app keeps its own. There are no new
  requests to the bridge.

## The colour model

One function, `callsignColor(call, place)`, in OKLCH. The model is an **atlas**, chosen after
the samples (`samples.html`, both models side by side):

- **Anchor colours.** A fixed table of about 64 anchors, each a place with a hue and a
  lightness. They are dense where FT8 is busy:
  - Europe by country or group (UK and IE, France, Iberia, DE/NL/BE, Italy, PL/CZ/SK,
    Scandinavia, the Balkans, Ukraine, European Russia…);
  - the US and Canadian call areas, JA1–JA8, VK2–VK6;
  - Brazil's north-east, south-east and south;
  - sparse elsewhere (one per region of Africa, Asia, the Pacific).
  Neighbouring anchors get clearly different hues; far-apart anchors may share one. The table is
  fixed in code, so a place's colour never changes.
- **Blending.** A place's colour is the anchors' hues and lightnesses, blended by distance: a
  700 km Gaussian, plus a faint 3000 km one so empty places still get a colour. Hue blends as
  an angle (the mean of unit vectors). Colours change smoothly from one region to the next: no
  borders, no jumps.
- **No muddy yellows.** A blended or nudged hue that falls in the muddy yellows (OKLCH 75°–115°,
  where today's excluded band and the warning colour sit) is pushed to the nearer edge.
- **Lightness** comes from the anchors, inside a band that stays legible on the dark surfaces
  (about L 0.68–0.84 on `#0d1117`). The web app's light theme shifts the band down (about −0.26).
- **Chroma** is fixed for known places (about 0.15) and about half that for placeholders.
- **The nudge.** Today's FNV-1a + fmix32 hash of the callsign moves the hue by one of five steps
  up to ±12° and the lightness by one of three steps (±0.045). This tells neighbours in one grid
  square apart, but doesn't take them out of their region's colour.
- **The place used is the 4-character grid's centre**, even when a 6-character grid is known.
  A station that later sends its subsquare keeps its colour.
- **No place at all** (prefix unknown, `<...>` hashed calls): today's text-hash colour, muted.

The anchors, the lightness band and the nudge sizes get checked with the dataviz palette
validator: sampled places against both surfaces, and neighbouring anchors for colour-blind
separation. "Similar when close" and "legible" are measured, not eyeballed. The samples' first
cut needs this tuning: some muted country guesses come out beige (Croatia), and the empty
oceans blend to dull mixes (few stations there).

## Placeholder places (grid unknown)

From the callsign, in this order:

1. **Call area**, where a prefix pins down a region of a big country. A new small table of
   area centres covers:
   - US W/K/N/A 0–9 (KL7, KH6 and KP4 stay their own places);
   - Canada VE1–VE9, VO, VY;
   - Brazil PY1–PY9 (and PU, PP, PR, PS, PT with the same digits);
   - Japan JA1–JA0;
   - Australia VK1–VK8;
   - Russia (R/U 1–0: the European and Asiatic areas);
   - China BY1–BY0;
   - Argentina LU1–LU9, Chile CE1–CE0, New Zealand ZL1–ZL4, South Africa ZS1–ZS6.
2. **The country's centre**: the first circle of the country in `src/lib/ft/geo.ts`'s
   `REGIONS`, the table the decode gate already uses. Every DXCC prefix in `prefixes.ts`
   resolves to a country.
3. **Nothing**: the muted text-hash colour above.

The placeholder is a guess, so the colour is muted. A card or tooltip can say "placed by its
call area" or "by its country", as the globe does already ("placed by its country").

## The grid memory

- **Learned from any decode carrying a grid:** `CQ K1ABC FN42`, `PU7FTW K1ABC FN42`, our own
  station's grid, and ADIF imports in the web app.
- **Gated by the same plausibility check as the decodes:** `latLonPlausibleForCountry`, so a
  bit-error decode can't paint a "Norwegian" station Korean.
- **Stored** in `localStorage` key `callgrid`: `{ CALL: [grid4, lastSeenUtc] }`, kept 30 days,
  at most 3000 calls, oldest dropped first.
- **The bridge pages** (`/band`, `/ft8`, `/`) share it, and both the band page and the FT8 page
  learn from what they decode.
- **The web app** has its own memory, in its own origin, and seeds it from the contacts it
  already keeps (`Contact.grids`).

## When a colour changes

A call's colour can now change once: when its grid is first learned.

- **On the bridge pages**, every coloured call is a `.callk[data-call]` span from
  `callHtml`/`colorMessage`. Learning a grid fires a `callcolor` event, and the page recolours
  that call's spans in place (`style.color`), with no re-render. The globe, the flat map and
  the band waterfall read `callColor()` every frame, so they follow by themselves once its
  cache entry is dropped.
- **In the web app**, `Contact.color` is set once when the contact is created
  (`parser.ts` `getOrCreate`), and `FTDecoder.tsx` calls `callsignColor(r.call)`. The colour
  becomes derived from the contact's current place instead: computed on render, memoised by
  call and place, so a learned grid recolours that contact.

## One algorithm, one source

The web app's TypeScript is the only copy:

- `src/lib/colors/callColor.ts`: the atlas, the call areas, the placeholders, the colour;
- `src/lib/models/gridMemory.ts`: the grid memory;
- `firmware/esp32-cat-bridge/web/callcolor.ts`: the bridge's globals (`callColor`, `callHtml`,
  `colorMessage`, `callGridLearn`, `callPlace`) and the in-place recolouring.

`npm run build:bridge-callcolor` bundles them with esbuild into `spiffs_data/callcolor.js`
(about 18 KB, 9 KB gzipped, the prefix table and the country centres included), as
`build:bridge-decoders` does for the decoders. The two can't drift apart, so there is no
cross-copy test: rebuild after a change to the TypeScript.

## Tests

- **Stable:** the same call and place always give the same colour.
- **Close means similar:** over sampled pairs, colour difference (OKLab ΔE) grows with
  distance. Pairs under 300 km stay under a set ΔE, and pairs over 5000 km stay above one.
- **Twins apart:** in one grid square, near-twin calls (K1ABC/K1ABD) differ by at least the
  nudge's minimum ΔE.
- **Placeholders are close:** for calls with a known grid, the call-area placeholder sits
  within a set ΔE of the exact colour (the shift when the grid arrives stays small).
- **The memory:** the plausibility gate rejects a wrong-country grid; the memory expires after
  30 days and keeps at most 3000 calls.
- **Legible:** every colour keeps 4.5:1 contrast on the dark surfaces, and no hue lands in the
  muddy yellows.
- `src/lib/colors/__tests__/callColor.test.ts`, `src/lib/models/__tests__/gridMemory.test.ts`.
  The web app's `callsignColor.test.ts` is rewritten in phase 3.

## Phases

Phases 1 to 3 are done. In the web app `Contact.color` stays a field: the merge
(`parser.ts`) sets it from the place when the contact is made and again when its grid
changes, through `src/lib/models/callGrids.ts` (the page's grid memory). The old text hash
(`src/lib/ft/callsignColor.ts`) is gone.

1. **The model in TypeScript.** `callsignColor(call, place)`, the atlas anchors, the call-area
   table, the placeholder resolution, the tests, the palette validation. Old callers keep
   working through `callsignColor(call)` (the placeholder path).
2. **The bridge.** `callcolor.js` built from the TypeScript, the grid memory seeded from the
   decodes, the contacts, the log, the PSK spots and the station's own grid, and the in-place
   recolouring on `/band` and `/ft8`.
3. **The web app's contacts.** Seed the memory from `Contact.grids`, derive the colour from the
   place, and recolour when a grid arrives.
4. **Docs.** CHANGELOG, plus the "golden rule" note: callsign colours mean place now, the same
   on every page.

## Open points

- The anchors: the samples' first cut, tuned against the bridge's ADIF log and a day of decodes
  (busy places that share a colour with a neighbour get an anchor of their own). The table
  must not change after release, since the colours would move.
- Portable and compound calls (`PU7FTW/P`, `VP2E/K1ABC`): the place follows the prefix that
  sets the country (as `geoCountry` does), and the nudge hashes the full string, as today.
