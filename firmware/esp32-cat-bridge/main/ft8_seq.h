// The FT8 and FT4 QSO sequencer: phase 3 of doc/plans/standalone-ft8/PLAN.md.
// Pure logic, no ESP-IDF: given each received slot's decodes, it decides
// what to send in a later slot, and reports QSOs as they complete. Tested
// on the host (test/ft8_seq_test.c). One per mode: FT8's 15 s slots answered
// in the next one (lead 1), FT4's 7.5 s slots in the third on (lead 3: its
// decode comes ~3 s after a slot ends, past the next one's start); either way
// the other half from the station answered. Times are UTC milliseconds.
//
// One QSO at a time, in standard messages; a long call (PI26SANTA) works the
// same, its messages carrying one of the two calls hashed (decoded as <CALL>,
// read as CALL), its first call to me with no grid (ME THEM):
//   run (my CQ):    CQ ME GRID  <- ME THEM GRID   -> THEM ME -05
//                               <- ME THEM R-12   -> THEM ME RR73   (logged)
//   pounce (a CQ):  CQ THEM GRID -> THEM ME GRID  <- ME THEM -12
//                               -> THEM ME R-05   <- ME THEM RR73   (logged)
//                               -> THEM ME 73
//   alternate:      pounce while there are CQs not worked, otherwise run.
// A step is sent at most `repeats` times without the expected answer, then
// the QSO is dropped. CQs that bring no answer in `cq_pause_after` windows
// pause CQing for `cq_pause_s` (not with `cq_every_s`). With `cq_every_s`, run calls CQ once per that
// interval and listens between; an answer to it, even minutes later, is
// still taken up while nothing else has been sent since. Plain CQs only ("CQ DX", "CQ POTA" skipped);
// nobody worked on this band in the last `rework_s` is answered or logged again.
#pragma once
#include <stdbool.h>
#include <stdint.h>

typedef enum { SEQ_RUN, SEQ_POUNCE, SEQ_ALTERNATE } seq_mode_t;

typedef enum {
    STEP_IDLE,         // nothing in progress (pounce: waiting for a CQ)
    STEP_CQ,           // run: calling CQ
    STEP_REPORT,       // run: sent THEM ME rpt, waiting for R+rpt
    STEP_RR73,         // run: sent RR73 (logged), answering a repeat
    STEP_CALLING,      // pounce: sent THEM ME GRID, waiting for a report
    STEP_R_REPORT,     // pounce: sent THEM ME R+rpt, waiting for RR73
    STEP_73,           // pounce: sent 73 (logged)
} seq_step_t;

typedef struct {
    char text[36];
    float dt, hz;
    int snr;
} seq_msg_t;

typedef struct {
    char call[12], grid[5];  // the station; grid 4 characters
    seq_mode_t mode;
    bool cq_even;            // run: CQ in even slots (FT8 :00 and :30)
    int repeats;             // sends of one step without an answer (6)
    int rework_s;            // a call worked on the band is skipped this long (1800)
    int cq_pause_after;      // unanswered CQs before a pause (12)
    int cq_pause_s;          // the pause (300)
    int cq_every_s;          // run: a CQ at most this often, listening between (0: every window of my half)
    int slot_ms;             // 15000 (FT8, 0 too) or 7500 (FT4)
    int lead;                // slots from a decoded slot to the one answering it: 1 (FT8, 0 too) or 3 (FT4)
    bool no_cq;              // run: no CQ for now (the other mode's turn); callers are still answered
} seq_cfg_t;

typedef struct {
    char call[12], grid[5];
    int rst_sent, rst_rcvd;
    int64_t start_ms, end_ms;  // UTC: the QSO's first slot and the slot logging it
} seq_qso_t;

#define SEQ_WORKED_MAX 64
#define SEQ_GRIDS_MAX 96

typedef struct {
    seq_cfg_t cfg;
    seq_step_t step;
    char them[12], their_grid[5];
    int rpt_sent, rpt_rcvd;
    bool have_rcvd;
    int tries;               // sends of the current step
    int64_t start_ms;
    bool tx_even;            // the parity we send in during this QSO
    int cq_unanswered;
    int64_t last_cq_ms;      // the slot of the last CQ sent
    int64_t pause_until_ms;
    struct { char call[12]; int64_t at_ms; } worked[SEQ_WORKED_MAX];
    struct { char call[12], grid[5]; int64_t at_ms; } grids[SEQ_GRIDS_MAX];  // heard in CQs and grid messages
    char last_tx[36];
    char why[48];            // the last decision, for the status page
} seq_t;

void seq_init(seq_t *s, const seq_cfg_t *cfg);

// One received slot starting at slot_ms (its decodes in m); the answer goes in
// the slot starting at slot_ms + lead * slot length (seq_tx_slot_ms). Fills tx
// (36 bytes) and returns true when something is to be sent in it; fills *qso
// and sets *logged when a QSO completed with this decision.
bool seq_on_window(seq_t *s, int64_t slot_ms, const seq_msg_t *m, int n, char *tx, seq_qso_t *qso, bool *logged);

// The slot a decision on the slot starting at slot_ms is sent in.
int64_t seq_tx_slot_ms(const seq_t *s, int64_t slot_ms);

// A QSO is in progress and not logged yet: another mode's sequencer keeps quiet meanwhile.
bool seq_busy(const seq_t *s);

// The operator's pick: answer the CQ `them` sent (grid may be ""), our call
// going out in the slot starting at tx_slot_ms (the other half from theirs);
// the QSO then runs as a pounce, logged at their RR73.
// Fills tx; false while a QSO is in progress (nothing changes).
/** A callsign a standard message carries (prefix, area digit, up to 3 letters, /P or /R). */
bool seq_is_call(const char *c);

/** A longer or other callsign's shape (PI26SANTA, PJ4/K1ABC: up to 11 of A-Z 0-9 /); a free
 *  text's word has it too. */
bool seq_is_long_call(const char *c);

/** The receivers' check of a long call: true when they decoded it as a callsign (seen in their
 *  callsign tables). Unset, only standard calls are worked. */
void seq_set_known(bool (*known)(const char *call));

/** A callsign the sequencer works: standard, or long and known (seq_set_known). */
bool seq_is_any_call(const char *c);

bool seq_answer(seq_t *s, const char *them, const char *grid, int snr, int64_t tx_slot_ms, char *tx);

// Drops the QSO in progress and goes back to idle (or CQ in run mode).
void seq_reset(seq_t *s);

const char *seq_step_name(seq_step_t st);
