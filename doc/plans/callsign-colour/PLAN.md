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

One function, `callsignColor(call, place)`, in OKLCH:

- **Hue from longitude.**
  - The hue wheel runs round the world once, with its seam at the date line (about −170°,
    between ZL and KH6, where few stations are).
  - The muddy yellows (today's excluded band) are left out of the arc rather than skipped, so
    neighbouring longitudes never jump.
  - The mapping is **density-equalised**: a fixed table of breakpoints gives the busy
    longitudes (Europe, eastern North America, Japan) more hue than the empty Pacific. The
    table is fixed in code, never learned at run time, so a place's hue never changes.
- **Lightness from latitude.** South is darker, north lighter, inside a band that stays
  legible on the dark surfaces (about L 0.66–0.84 on `#0d1117`; the web app's light theme
  shifts the band down, as today's `light − 30` does).
- **Chroma** is fixed for known places (about 0.14) and about 0.55× that for placeholders.
- **The nudge.** Today's FNV-1a + fmix32 hash of the callsign moves the hue by up to ±6° and
  the lightness by one of three small steps (±0.03). This is enough to tell twins apart in
  one grid square, but not enough to leave their region.
- **The place used is the 4-character grid's centre**, even when a 6-character grid is known.
  A station that later sends its subsquare keeps its colour.
- **No place at all** (prefix unknown, `<...>` hashed calls): today's text-hash colour, muted.

The hue table, the lightness band and the nudge sizes get checked with the dataviz palette
validator: sampled places against both surfaces, and adjacent regions for colour-blind
separation. "Similar when close" and "legible" are measured, not eyeballed.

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

## One algorithm, two copies

The web app's TypeScript is the source. `scripts/bridge-geo.mjs` (which already generates the
bridge's `geo.js` from `prefixes.ts` and the coastlines) also generates a small
`spiffs_data/callplace.js`. It holds:

- the prefix → country table (moved out of `geo.js`, which keeps the outlines);
- the country centres and the call-area table;
- the hue breakpoints, the lightness band and the nudge sizes.

`callcolor.js` uses `callplace.js` and the grid memory. `band.html` and `ft8.html` load both
(gzipped, a few KB).

A test runs the bridge's `callcolor.js` in Node on a fixture of calls and grids. It checks the
colours are byte-identical to the TypeScript's, so the two can't drift apart.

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
- **The two copies agree** (above). The existing `callsignColor.test.ts` cases are rewritten
  for the new model.

## Phases

1. **The model in TypeScript.** `callsignColor(call, place)`, the hue table, the call-area
   table, the placeholder resolution, the tests, the palette validation. Old callers keep
   working through `callsignColor(call)` (the placeholder path).
2. **The bridge.** Generate `callplace.js`, rewrite `callcolor.js` on it, add the grid memory
   and the in-place recolouring on `/band` and `/ft8`, plus the cross-copy test.
3. **The web app's contacts.** Seed the memory from `Contact.grids`, derive the colour from the
   place, and recolour when a grid arrives.
4. **Docs.** CHANGELOG, plus the "golden rule" note: callsign colours mean place now, the same
   on every page.

## Open points

- The density table's breakpoints: hand-set first from where FT8 activity sits (Europe,
  eastern North America, Japan), then checked against the bridge's ADIF log and a day of
  decodes. The table must not change after release, since every colour would move.
- Portable and compound calls (`PU7FTW/P`, `VP2E/K1ABC`): the place follows the prefix that
  sets the country (as `geoCountry` does), and the nudge hashes the full string, as today.
