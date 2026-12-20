// FT8 and FT4 transmitter on the bridge (S3): phase 2 of doc/plans/standalone-ft8/PLAN.md,
// one message by hand. The bridge encodes it (ft8_lib) into one of the four TX
// audio slots (its GFSK samples made at 16 kHz as it plays; ft8_tx_prepare puts
// a message there ahead), keys the radio over CAT at the slot boundary
// (FT8 15 s, FT4 7.5 s), plays the audio from 0.5 s in, and un-keys; for FT8 the
// receiver decodes the TX loop meanwhile, so each transmission is checked by
// its own decode.
//
//   GET  /ft8/station          {"call":"..","grid":".."}
//   POST /ft8/station          the same, saved: TX refuses without a call
//   GET  /ft8/radio            {"vfo_hz":N,"mode":N,"usb":bool,"keyed":bool,"diag":N,
//                               "rx_dial_hz":N,"tx_dial_hz":N} (tx 0: TX refused)
//   POST /ft8/radio            {"band":"40m"|"15m"} (the FT8 dials), or
//                              {"hz":21074000}, and/or {"mode":"USB"}; refused
//                              while transmitting; confirmed by the radio's
//                              read-back.
//   GET  /ft8/tx               state, the job, its result (PTT confirmed, the
//                              radio's TX audio report, the bridge's own
//                              decode of it with DT and Hz) and the checks
//   POST /ft8/tx               {"msg":"CQ PU7FTW HI22","hz":1500,"mode":"FT8"|"FT4",
//                               "parity":"next"|"even"|"odd","dry":true}
//                              dry: the radio's diagnostic mode, no RF.
//   POST /ft8/tx               {"stop":true}: un-key now.
//
// Safety (refused with the reason, before anything keys):
//   - the station call is set and the message is from it (its sender);
//   - NTP synced within the hour, the band's median DT within ±0.5 s (once
//     10 messages are in: one station's bad clock does not count);
//   - the radio in USB, the audio at 200-2900 Hz, any dial: the receive dial,
//     or split: the FPGA channel the mode decodes on (FT8 channel 1, FT4 an FT4
//     track's channel 2 or 3), the radio's dial up to 48 kHz off it (the FPGA's
//     receive dial). The dial then hops to the channel's dial
//     before keying (read back from the radio, or nothing keys) and back after
//     key-up; the receive side keeps the receive dial meanwhile;
//   - nothing else transmitting (a web app slot, the radio already keyed);
//   - on air: the newest TX audio report (TA) did not say "no audio" (a dry
//     run that shows audio lifts this).
// Never RF in two consecutive slots: a key-down at least 7 s after the last RF
// key-up (FT8, FT4, manual, voice or TUNE; dry runs do not count).
// While sending: PTT is confirmed by the radio (TX0) or the TX is dropped;
// a timer un-keys at 13.3 s (FT4 5.9 s) whatever happens; un-keying retries
// until the radio confirms RX0.
#pragma once

/** The least quiet between an RF key-up and the next key-down (ms). */
#define FT8_TX_RF_QUIET_MS 7000

/** The modes (ft8_tx_send). */
enum { FT8_TX_FT8 = 0, FT8_TX_FT4 = 1 };

#include <stdbool.h>
#include <stdint.h>

void ft8_tx_start(void);

/** Queues msg (audio at hz) in mode (FT8_TX_FT8 or FT8_TX_FT4) for the slot
 *  starting at window_ms (UTC ms; 0: the next one far enough ahead; up to 1.5 s
 *  past, FT4 0.7 s: a late start). The same checks as POST /ft8/tx. dry:
 *  diagnostic mode, no RF; manage_diag: the job switches it on and off itself
 *  (false when the caller holds it, see ft8_tx_set_diag). NULL when queued, or
 *  why not. */
const char *ft8_tx_send(int mode, const char *msg, int hz, int64_t window_ms, bool dry, bool manage_diag);
/** msg encoded into a TX audio slot ahead of its transmission (the answer queue's replies), which
 *  then plays it from there: its slot, or -1 (no slot free but sent or empty ones: it is encoded
 *  when it goes; or not a message). Already there at that hz: nothing done. */
int ft8_tx_prepare(int mode, const char *msg, int hz);
bool ft8_tx_busy(void);
/** A refusal from ft8_tx_send() that is a passing condition (the band's DT,
 *  nothing decoded lately, something else transmitting, too late): skip that
 *  transmission and carry on. Anything else is a fault. */
bool ft8_tx_refusal_passing(const char *why);
/** An RF key-down at keydown_ms (UTC) keeps the rule: 7 s of quiet after the
 *  last RF key-up (while keyed, its latest end). */
bool ft8_tx_rf_ok_at(int64_t keydown_ms);
void ft8_tx_stop(void);
/** The automation's CQ waiting for its window (not keyed, not by hand) dropped, for an answer in its
 *  place: true once the transmitter is free. */
bool ft8_tx_cancel_cq(void);
/** The transmission waiting for its window at another audio hz and/or dry (-1: as it is), up to 3 s
 *  before it (POST /ft8/tx {"hz"} {"dry"}; the automation's own settings): NULL, or why not. */
const char *ft8_tx_update(int hz, int dry);

/** The web app's TUNE on the bridge: CW, the tune flag (TU1), keyed for ms
 *  (an unmodulated carrier, on air), un-keyed, TU0, back to USB; each step
 *  confirmed by the radio. NULL, or what failed (the radio left in USB, RX). */
const char *ft8_tx_tune(int ms);

/** The TX level (the DAC level) calibration of txLevelAuto.ts: dry keyed
 *  windows with the test tone at hz in diagnostic mode (manage_diag: switched
 *  on and off here), the envelope 6 dB above full power for the radio's drive
 *  and the mic under 60%, -40..-6 dB. NULL, or what failed. */
const char *ft8_tx_calibrate(int hz, bool manage_diag, int *from_db, int *to_db);

/** Diagnostic mode on/off, confirmed by the radio. */
bool ft8_tx_set_diag(bool on);
/** The radio keyed (TX0 seen, RX0 not since), whoever keyed it. */
bool ft8_tx_radio_keyed(void);
/** The radio's mode as it last said (MD digit, 2 = USB), -1 unknown. */
int ft8_tx_radio_mode(void);
/** The station (POST /ft8/station): call 12 bytes, grid 5 (its first 4 characters, as on air). */
void ft8_tx_station(char *call, char *grid);
/** The station's locator as saved, 4 or 6 characters (grid 7 bytes): PSK Reporter's receiver record. */
void ft8_tx_locator(char *grid);
/** Moves the radio's dial to hz (1-30 MHz) over CAT, without waiting for the
 *  read-back: NULL, or why not (transmitting). */
const char *ft8_tx_set_dial(long hz);
/** The receive dial: the radio's dial, or while a split transmission has it
 *  hopped to the FT8 dial, the dial it returns to. */
uint32_t ft8_tx_rx_dial(void);
/** The dial a transmission keys on, 0: none (no receive dial known yet). Any frequency: the
 *  receive dial, or with the FPGA as the receiver the FPGA FT8 channel's dial within 48 kHz of
 *  the receive dial: a split transmission (the dial hops there and back). */
uint32_t ft8_tx_dial_for_tx(void);
/** The same for a mode: FT4 on an FT4 track's channel (FPGA FT8 channel 2 or 3), split. With a TX
 *  track chosen for the mode: its FT8 channel's dial only (0 while it has none or is out of reach). */
uint32_t ft8_tx_dial_for(int mode);
/** Why ft8_tx_dial_for(mode) is 0 (NULL when it is not). */
const char *ft8_tx_dial_err(int mode);
/** The TX track of a mode (tracks.h id; 0: none chosen, the channels decide), saved: POST /ft8/tx
 *  {"track_ft8":N} / {"track_ft4":N}. The FT8 one takes FT8 channel 1 (the automation's decodes),
 *  the FT4 one channel 2 (fpga_track.c). NULL, or why not (no such track, the wrong type). */
uint16_t ft8_tx_track(int mode);
const char *ft8_tx_set_track(int mode, uint16_t id);
/** A QSO's own track (ft8_auto.c: the track its CQ was heard on; 0: none), not saved: while set,
 *  ft8_tx_track() returns it (so it takes the mode's channel, and the QSO keys on its dial).
 *  GET /ft8/tx: "qso_track". */
void ft8_tx_set_qso_track(int mode, uint16_t id);
uint16_t ft8_tx_qso_track(int mode);
