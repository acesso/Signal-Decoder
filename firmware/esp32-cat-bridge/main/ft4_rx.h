// The FT4 receiver: FT4 tracks on the S3 engine (tracks.h) sit on FT8 channels 2 and 3 of the ft8
// design (fpga_track.c gives them the channel), and every 7.5 s slot of theirs is read from the FPGA's
// DDR3 (fpga_demod_read_ch: ch_store keeps the three channels' samples) and decoded here by
// ft4_deep.c: ft8_lib's quick decode, then the deep pass (Costas sync on the samples, three bit
// metrics, BP, a-priori CQ and OSD, a second pass after subtraction). Receive only.
//
// A slot is read once it ends (the FPGA's instants found from the FT8 channel's window marks,
// fpga_ft8_iq_first) and decoded under ft8_rx_big_take: the FT8 deep pass and this one do not fit in
// the PSRAM at once, so a slot that ends during the FT8 deep pass waits for it.
//
// Its slots go into GET /ft8/decodes' "channels" with "mode":"ft4" (utc: the slot's start, a multiple
// of 7.5 s), each message's dt the start (WSJT-X's DT less 0.5 s, as FT8's) and "via" quick or deep;
// "pending" while the deep pass runs. Spots to PSK Reporter as mode FT4 (psk_report.h).
//
// The endpoints exist once the first FT4 track has a channel (ft4_rx_need).
//   GET  /ft4   {"on","deep","budget_ms","keep_iq","slots","decoded","quick","bp","osd","ap",
//                "skipped":{"no_design","no_mark","read","memory"},"waited_ms_max",
//                "last":{"ch","utc","read_ms","wait_ms","quick_ms","deep_ms","cands","tried","cut",
//                "decoded","after_s"}}
//   POST /ft4   {"on":bool} {"deep":bool} {"budget_ms":N} (saved); {"keep_iq":bool} (not saved)
//               keeps each slot's samples for GET /ft4/iq
//   GET  /ft4/iq   the last slot's samples as read (keep_iq on): the PC model's FT4Q file
//                  (firmware/fpga-bridge-v3/model/ft4_dec.c: "FT4Q", i64 the slot's UTC s, u32 n,
//                  u32 rate, then n 24-bit LE I, Q pairs)
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/** Starts the receiver (its task, memory and endpoints) the first time it is called: fpga_track.c,
 *  once an FT4 track holds a channel. Not at boot: app_main ends with next to no internal RAM. */
void ft4_rx_need(void);
bool ft4_rx_is_on(void);
bool ft4_rx_deep(void);
/** Appends the FT4 channels' slots to GET /ft8/decodes' "channels" array at b + o: objects
 *  {"ch","recent":[...]} each led by a comma unless *first (cleared by the first). Returns the new o. */
size_t ft4_rx_channels_json(char *b, size_t o, size_t cap, int *first);

/** The call is in the FT4 receiver's callsign table (ft8_rx_call_known's, for FT4). */
bool ft4_rx_call_known(const char *call);

/** UTC s of the newest slot with a message decoded (0: none yet). */
int64_t ft4_rx_last_decoded_utc_s(void);

/** A slot's messages once its decode is done (the deep pass's too), for the automation (ft8_auto.c). */
#define FT4_RX_CB_MSGS 40
typedef struct {
    int64_t start_ms;            // the slot's start (UTC, a multiple of 7.5 s)
    int ch;                      // the FPGA FT8 channel (1 or 2, 0-based), its dial below
    uint32_t dial;
    int n;
    struct { char text[36]; float dt, hz; int snr; } m[FT4_RX_CB_MSGS];
} ft4_rx_slot_t;
/** Called from the FT4 receiver's task after each slot (one callback). */
void ft4_rx_set_slot_cb(void (*cb)(const ft4_rx_slot_t *slot));
