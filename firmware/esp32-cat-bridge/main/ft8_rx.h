// FT8 receiver on the bridge (S3): phase 1 of doc/plans/standalone-ft8/PLAN.md.
// Decodes every 15 s window of the /audio source (/audio-source: PCM1808 or
// WM8782) with ft8_lib, aligned to the NTP clock: the spectrogram is built as
// the audio arrives, then the best candidates are decoded on both cores
// (core 1, and a helper on core 0). Runs below the audio tasks.
//
//   GET  /ft8/decodes          the receiver: state, the last windows (newest
//                              first) with their messages and timings, stations
//                              heard in 10 minutes, mean DT.
//   POST /ft8/rx               {"on":true|false}, saved (on by default).
//
// The phase 0 benchmark shares the decoder; a run pauses the receiver, which
// resumes after it:
//   POST /ft8-bench            body: a WAV (12000 Hz, mono, 16-bit, up to 15 s)
//                              decoded once, as the web app would decode it.
//   POST /ft8-bench?live=N     decode N (1-40) consecutive live windows.
//        &end_s=S              feed the decoder only the first S seconds of each
//                              window (12.5-15, default 15): an early decode.
//        &cands=N &iters=N &cores=1|2   decoder settings (they stay, for the
//                              receiver too): the best N candidates (default
//                              60), LDPC iterations (25), workers (2).
//   POST /ft8-bench?stop=1     stop a live run after the current window.
//   GET  /ft8-bench/wav        the last complete live window (benchmark or
//                              receiver) as a WAV, to replay or decode elsewhere.
//   GET  /ft8-bench            the run's state and results: per window the
//                              timings, memory, and the newest window's messages.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef enum {
    FT8_RX_OFF,         // turned off (POST /ft8/rx)
    FT8_RX_WAIT_CLOCK,  // waiting for NTP
    FT8_RX_LISTENING,   // capturing a window
    FT8_RX_DECODING,    // decoding the window that just ended
    FT8_RX_NO_AUDIO,    // the /audio source sends nothing
    FT8_RX_BENCH,       // paused for a benchmark run
} ft8_rx_state_t;

#define FT8_RX_HIST      80  // windows of history
#define FT8_RX_SNAP_MSGS 8

// What the LCD view draws, copied under the receiver's lock.
typedef struct {
    ft8_rx_state_t state;
    int64_t window_ms;      // UTC start of the window being captured, 0 when none
    uint32_t windows;       // decoded since the receiver started
    int last_decoded, last_candidates, last_used;
    float last_after_s;     // the newest decode finished this long after its window's end
    int stations;           // distinct senders heard in the last 10 minutes
    bool dt_ok;             // mean_dt has data
    float mean_dt;          // mean DT of the last 8 windows' decodes, minus the nominal 0.5 s
    int hist_n;
    uint8_t hist_decoded[FT8_RX_HIST];  // decodes per window, oldest first
    int n_msgs;             // the newest window's messages, best first
    char msgs[FT8_RX_SNAP_MSGS][24];
} ft8_rx_snap_t;

void ft8_rx_start(void);
void ft8_rx_snapshot(ft8_rx_snap_t *out);

/** While on, the receiver decodes the TX loop (the PCM1808's right channel)
 *  instead of the /audio source: set by the transmitter for its own windows.
 *  The window is marked "loop" and its senders are not counted as heard. */
void ft8_rx_listen_loop(bool on);
/** The window (UTC start, s) the bridge transmits in, or -1: only it is tagged as the loop. */
void ft8_rx_loop_window(int64_t window_utc_s);

/** A message decoded in the window starting at window_utc_s (one of the last
 *  4): its DT (less the nominal 0.5 s) and audio frequency, and whether that
 *  window came from the TX loop. */
bool ft8_rx_find(int64_t window_utc_s, const char *text, float *dt, float *hz, bool *loop);
/** The decodes come from the FPGA's FT8 channel (their audio 0 Hz is fpga_ft8_dial_rf_hz()),
 *  not the radio's audio (whose 0 Hz is the VFO). */
bool ft8_rx_source_fpga(void);
/** The receiver is on (POST /ft8/rx {"on"}). */
bool ft8_rx_is_on(void);
/** On, from the FPGA's FT8 channel; saved (a track's FT8 decoder on the S3 or the FPGA, tracks.h). */
void ft8_rx_use_fpga(void);
/** The deep passes' PSRAM: held by the FT8 deep pass while it runs, and by the FT4 receiver
 *  (ft4_rx.c) for a slot's decode: the two do not fit at once. */
void ft8_rx_big_take(void);
void ft8_rx_big_give(void);
/** The two buffers that go with it (ft8_rx_big_buf_bytes each, PSRAM, taken at boot; NULL without
 *  them): the FT8 deep pass's window and the FT4 decoder's slot, only while ft8_rx_big_take is held. */
void *ft8_rx_big_buf(int i);
size_t ft8_rx_big_buf_bytes(void);

/** Where the receiver decodes each window, 12.5-15 s in: 15 by default; the
 *  automation sets 14 so a reply can start in the next window. */
void ft8_rx_set_end_s(float end_s);

/** A decoded window, as handed to the automation right after its decode. */
#define FT8_RX_CB_MSGS 50
typedef struct {
    int64_t utc_s;          // the window's start
    bool loop;              // decoded from the TX loop: the bridge's own TX
    bool late;              // the deep decoder's additions (about 25 s into the cycle), after the window went once:
                            // too late for the slot that began, only for spots and the next window's decision
    int n;
    struct { char text[36]; float dt, hz; int snr; bool hint; } msgs[FT8_RX_CB_MSGS];  // best first; dt less 0.5 s;
                                                                                // hint: the deep decoder matched an expected message
} ft8_rx_window_t;
typedef void (*ft8_rx_window_cb_t)(const ft8_rx_window_t *w);

/** Each is called from the decoder task after each receiver window's decode (not
 *  benchmark runs); keep it short or the next window's audio buffers. With
 *  the deep decoder, a window goes twice: ft8_lib's decode, then (late) the
 *  messages only the deep decoder found. */
void ft8_rx_add_window_cb(ft8_rx_window_cb_t cb);   // up to 3, before the receiver starts

/** The other FT8 channels' quick decodes (past the first: a track's dial each), as each is decoded,
 *  after the first channel's: ch 0-based (1, 2...), its track (tracks.h id, 0: none) and dial. */
typedef struct {
    int64_t utc_s;
    int ch;
    uint16_t track;
    uint32_t dial;
    int n;
    struct { char text[36]; float hz; int snr; } msgs[FT8_RX_CB_MSGS];
} ft8_rx_extra_t;
void ft8_rx_set_extra_cb(void (*cb)(const ft8_rx_extra_t *x));   // one, from the decoder task

/** Calls kept in the FT8 and FT4 receivers' callsign tables (never aged out): slot 0 my call, 1 the
 *  FT8 QSO's partner, 2 the FT4 one's ("" or NULL: none). A message carrying one of them hashed
 *  (a long call's QSO: <PU7FTW> PI26SANTA RR73) then decodes by name. */
#define FT8_RX_KEEP 3
void ft8_rx_keep_call(int slot, const char *call);
/** The kept calls (out: FT8_RX_KEEP); how many. */
int ft8_rx_kept_calls(char out[][12]);
/** The call is in the FT8 receiver's callsign table: decoded as a callsign lately (a long call's CQ
 *  puts it there, a free text's word never). */
bool ft8_rx_call_known(const char *call);

/** UTC start of the newest window with any decode, 0 when none of the last 80. */
int64_t ft8_rx_last_decoded_utc_s(void);

/** The median DT (less 0.5 s) of the messages in the last 4 windows (not the
 *  loop's); *count of them. One station with a bad clock does not move it. */
float ft8_rx_median_dt(int *count);

/** The mean DT of the last 8 windows (as in the snapshot); *ok false without data. */
float ft8_rx_mean_dt(bool *ok);
