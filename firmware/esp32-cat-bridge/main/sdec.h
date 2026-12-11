// The S3's own decoders for the band view's tracks (track_dec.c): CW, RTTY and PSK on a tracking
// slot's complex I/Q, with no page open. Each is one mode on one slot at a fixed cost (a few hundred
// operations a sample at 3 or 6 kHz: about 1 % of a core), so the S3 offers as many as it has slots.
// Plain C with no ESP-IDF calls, so the same file builds on a PC for its tests.
//
// An AFC like the page's (engines.js): 512-point spectra of the slot, averaged, and the mode's tones
// (CW one, RTTY the mark and space; PSK the squared signal's line, at twice its carrier: the data gone)
// looked for inside the track's range;
// PSK then holds its carrier itself, the AFC moving it only when they disagree by over a quarter baud.
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef enum { SDEC_CW, SDEC_RTTY, SDEC_PSK } sdec_mode_t;

typedef struct {
    int wpm;            // CW: where the speed estimate starts (it follows the sender)
    int bw_hz;          // CW: the envelope filter, 50 (narrow) 100 (medium) 200 (wide)
    float baud;         // RTTY 45.45/50/75, PSK 31.25/62.5/125
    float shift;        // RTTY: Hz between mark and space
    bool reverse;       // RTTY: mark above space (the web app's "reverse")
} sdec_opts_t;

typedef struct {
    bool lock;          // the AFC found the mode's tones (and for PSK the squelch is open)
    float hz;           // where it listens: offset from the slot's centre (CW the tone, RTTY and PSK the centre)
    float quality;      // PSK: 0..1, how phase-locked; RTTY: 0..1 how clean the keying is
    float wpm;          // CW: the speed it reads
} sdec_stat_t;

typedef struct sdec sdec_t;

/** A decoder at `rate` (samples a second); alloc and fr for its buffers (PSRAM on the S3). NULL when out of memory. */
sdec_t *sdec_new(sdec_mode_t mode, float rate, const sdec_opts_t *o, void *(*alloc)(size_t), void (*fr)(void *));
void sdec_free(sdec_t *d, void (*fr)(void *));
/** n complex samples (I Q interleaved); lo, hi: the track's range as offsets from the slot's centre (Hz).
 *  The characters read go to out (at most outmax, not terminated); returns how many. */
int sdec_push(sdec_t *d, const int16_t *iq, int n, float lo, float hi, char *out, int outmax);
void sdec_stat(const sdec_t *d, sdec_stat_t *st);
/** Parse the page's decoder options ({"wpm":"20","bw":"m"}, {"mode":"45/170","rev":"r"}, {"baud":"31"}). */
void sdec_opts_parse(sdec_mode_t mode, const char *json, sdec_opts_t *o);
