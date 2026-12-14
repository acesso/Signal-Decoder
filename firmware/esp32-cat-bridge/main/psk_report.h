// PSK Reporter uploads from the bridge's own FT8 receiver (S3): what the web
// app does (src/lib/ft/pskreporter/ipfix.ts, spotQueue.ts), with the same
// packets and the same rules, sent straight over UDP to
// report.pskreporter.info:4739 (no relay: the bridge can send UDP).
//
//   - the sender of each decoded message (not hashed calls, not my own, not
//     the bridge's own TX windows), at the dial + its audio offset, with its
//     grid when the message carries one;
//   - one packet every 5 minutes, +-30 s of jitter; a callsign at most once
//     per 5 minutes; the templates in the first 3 packets, then hourly.
//
//   - FT4 too (ft4_rx.c: FT4 tracks on channels 2 and 3), sent as mode "FT4";
//     a call once per band and mode.
//   - FT8 channels 2 and 3 too (design 0.27), at their track's dial; never a
//     deep-decoder hint match (an expected message, not decoded on its own);
//     a call once per band.
//
//   GET  /ft8/psk   {"on","call","grid","antenna","queued","packets","spots",
//                   "by_ch":[ch1,ch2,ch3],"last_sent","next_at","now","interval_s",
//                   "last_error","recent":[{"call","grid","rf_hz","snr","mode","ch","track",
//                   "utc_s","sent"}]}: the queue's newest (sent 0) then the last
//                   40 sent (sent: when), newest first.
//   POST /ft8/psk   {"antenna":"..."}: antennaInformation (40 characters, saved;
//                   empty: not sent). A change starts a new session (templates again).
//   POST /ft8/psk   {"test":true}: the queue as it is to PSK Reporter's test
//                   listener (port 14739: parsed and shown at
//                   report.pskreporter.info/cgi-bin/psk-analysis.pl, not stored).
//   POST /ft8/psk   {"on":true|false}, saved; off by default. With the web app
//                   also reporting under the same call, keep only one of them on.
#pragma once
#include <stdbool.h>
#include <stdint.h>

void psk_report_start(void);

/** A decoded message from the window starting at window_s, on FT8 channel ch
 *  (0: channel 1, the receiver's own; 1, 2: the FPGA's channels 2 and 3). */
void psk_report_offer(int ch, const char *text, float audio_hz, int snr, int64_t window_s);
/** The same, FT4 (ft4_rx.c: window_s the 7.5 s slot's start, rounded down) or FT8. */
void psk_report_offer_mode(int ch, bool ft4, const char *text, float audio_hz, int snr, int64_t window_s);
