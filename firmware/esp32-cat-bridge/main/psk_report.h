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
//   GET  /ft8/psk   {"on","queued","packets","spots","last_sent","last_error"}
//   POST /ft8/psk   {"test":true}: the queue as it is to PSK Reporter's test
//                   listener (port 14739: parsed and shown at
//                   report.pskreporter.info/cgi-bin/psk-analysis.pl, not stored).
//   POST /ft8/psk   {"on":true|false}, saved; off by default. With the web app
//                   also reporting under the same call, keep only one of them on.
#pragma once
#include <stdbool.h>
#include <stdint.h>

void psk_report_start(void);

/** A decoded message from the receiver's window starting at window_s. */
void psk_report_offer(const char *text, float audio_hz, int snr, int64_t window_s, bool loop);
