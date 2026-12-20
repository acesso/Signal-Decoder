// Tracks: the signals and sub-bands the user owns on the band view (doc/plans/bridge-v3/TRACKS.md).
// Each is drawn on the waterfall by hand ("manual") or promoted from the band map ("detected"), and
// kept here by RF so it outlives a retune and a reboot (NVS "tracks"). The tracking slots go to the
// tracks first (fpga_track.c), then to the page's zoom, then to auto tracking, which leaves the
// "skip auto" ranges alone.
//
// A track holds a slot while it is active, records, or decodes (in the browser or on the S3). Its
// decoder runs on one engine: "browser" (the page, on the slot's I/Q; it stops with the page and starts
// again when a page connects), "s3" (FT8: ft8_rx on the FPGA's FT8 channel, moved to the track's dial,
// one FT8 track at a time; FT4: ft4_rx.c on FT8 channel 2 or 3 of the ft8 design; CW, RTTY and PSK:
// track_dec.c on the track's slot, TRACK_DEC_MAX of them)
// or "fpga" (FT8 with the FPGA's LDPC/OSD engines: the ft8 design). Every S3 and FPGA decoder is one
// mode at a fixed cost, so "capacity" says what each engine has and has free. The decoder's options
// ("opts", a JSON object of at most 63 characters): CW speed and filter, the RTTY and MFSK modes and
// RTTY's reverse, PSK's rate, the SSTV mode (engines.js; the S3's decoders read the CW, RTTY and PSK ones).
//
//   GET  /tracks   {"tracks":[{"id","title","origin","type","lo","hi","active","follow","skip",
//                   "decoder":{"on","engine","opts":{}},"record","listen","slot","state","out"}],
//                   "engines":{"s3":bool,"fpga":bool},   (the FT8 channel; with LDPC)
//                   "capacity":{"slots":{"used","max"},"s3":{"used","max","types"},
//                               "ft8":{"used","max","track"},"fpga":{"used","max","types"}},
//                   "load":"3 of 3 loaded"}   (how the stored tracks loaded at boot)
//                  lo, hi: RF Hz; slot -1 for none; listen: usb, lsb or cw (only when set). GET /tracks/text: an S3 decoder's text (track_dec.h)
//   POST /tracks   a track's fields, by "id"; without one (or 0) a new track ("lo" and "hi" needed);
//                  {"id":N,"delete":true} removes it. Answers as GET. Refused (400) when the
//                  tracks would not fit their NVS string (3900 characters).
// Types: ft8 ft4 js8 wspr ssb cw rtty mfsk psk sstv data unknown.
#pragma once

#include <stdbool.h>
#include <stdint.h>

#define TRACKS_MAX 12

enum { TRACK_ENG_BROWSER, TRACK_ENG_S3, TRACK_ENG_FPGA };

typedef struct {
    uint16_t id;
    char title[32];
    bool detected;                 // promoted from the band map, else drawn by hand
    char type[8];                  // ft8 ft4 js8 wspr ssb cw rtty mfsk psk sstv data unknown
    uint32_t lo, hi;               // RF, Hz
    bool active, follow, skip, dec, rec;
    uint8_t engine;
    char opts[64];                 // the decoder's options: a JSON object, the page's (or empty)
    char listen[4];                // how the page hears it: usb, lsb, cw (empty: by its type)
} track_t;

void tracks_start(void);
/** The tracks, in the user's order. */
int tracks_copy(track_t *out, int max);
/** One track by id into *out; false when there is none. */
bool tracks_find(uint16_t id, track_t *out);
/** What the slots' scheduler made of a track: its slot (-1 none), a line for the page, and whether
 *  the I/Q span leaves it out (the VFO moved away: no slot, no decoder; GET "out":true). */
void tracks_set_runtime(uint16_t id, int slot, const char *state, bool out);
/** An FT8-family type (a 3 kHz sub-band above a dial). */
bool tracks_type_ft(const char *type);
