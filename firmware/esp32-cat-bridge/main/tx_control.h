// Who may transmit (S3): the bridge's own FT8 station, or a client of the
// bridge (the web app), never both. Set by hand, saved; every RF path is
// held to it, since all of them go through the bridge:
//
//   owner "bridge":  a client's CAT TX commands are dropped before the radio
//                    (the client gets "?;" so its confirmation fails at once),
//                    POST /tx-play is refused; RX; always passes.
//   owner "client":  the bridge's transmitter refuses (ft8_tx.c), automatic
//                    QSOs cannot start.
//
//   GET  /tx-control   {"owner":"bridge"|"client","keyed":bool}
//   POST /tx-control   {"owner":"bridge"|"client"}; refused while anything is
//                      keyed or a transmission is queued, and (to "client")
//                      while the bridge's automation runs.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef enum { TX_OWNER_BRIDGE = 0, TX_OWNER_CLIENT = 1 } tx_owner_t;

void tx_control_start(void);
tx_owner_t tx_control_owner(void);

/** A client's CAT bytes with its TX commands removed when the bridge holds
 *  TX control (written to out, which holds len bytes). Returns the bytes
 *  kept; *dropped is set when a TX command was removed. */
size_t tx_control_filter_client(const uint8_t *data, size_t len, uint8_t *out, bool *dropped);
