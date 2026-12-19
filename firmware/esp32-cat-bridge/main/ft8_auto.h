// Automatic FT8 and FT4 QSOs on the bridge (S3): phase 3 of doc/plans/standalone-ft8/PLAN.md.
// Each window the receiver decodes goes through the sequencer (ft8_seq.h);
// its answer is queued with the transmitter (ft8_tx.h) for the next window,
// and completed QSOs go to the log (qso_log.h). The receiver decodes early
// (at 14 s) while this runs, so a reply starts on time. FT4 has its own
// sequencer, fed by the FT4 receiver's slots (ft4_rx.h) and answering three
// slots on; one QSO at a time across both modes.
//
//   GET  /ft8/auto   {"on","dry","mode","tx_hz","cq_even","cq_every_min","next_cq",
//                     "step","them","tries",
//                     "last_tx","why","stopped_because","qsos","log_count",
//                     "dial_hz","ft8_on","ft4_on","cq_mode",
//                     "ft4":{"step","them","tries","repeats","last_tx","why","next_cq","dial_hz"}}
//   POST /ft8/auto   {"on":true,"dry":true,"tx_hz":1500,"cq":"even"|"odd"}   start
//                    "ft8":true,"ft4":false,"cq_mode":"ft8"|"ft4"|"both"   the modes (live too)
//                    {"answer":"ZS6ABC","grid":"KG33","window":N,"snr":-12}
//                    (FT4: "mode":"FT4","window_ms":N, the slot start in UTC ms)
//                                                       a CQ picked by hand (window: its UTC
//                                                       start): our call in the next window of
//                                                       the other half, the QSO carried through
//                    {"cq_every_min":10}                a CQ every N minutes, 0-60
//                                                       (0: every window of my half), saved
// Run only: the bridge calls CQ and works the stations that answer it; it
// never answers a CQ by itself (decided 2026-11-04). The sequencer keeps
// pounce and alternate, unused.
//                    {"on":false}                       stop
//
// Safety, on top of the transmitter's checks: off at every boot; runs until
// stopped (no presence timer, by the operator's decision 2026-11-04); the dial
// changed at the radio stops it; any refused transmission stops it, with the
// reason; dry runs hold the radio's diagnostic mode for the whole session and
// never log.
#pragma once
#include <stdbool.h>
#include <stddef.h>

void ft8_auto_start(void);
bool ft8_auto_is_on(void);

/** A short line for the LCD ("RUN CQ 3", "EA1SS R 2/6"), false when off. */
bool ft8_auto_line(char *out, size_t cap);

/** The audio frequency it transmits on (Hz above the dial), set or not running. */
int ft8_auto_tx_hz(void);
