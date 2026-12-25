#include "ft8_seq.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static const char *const STEP_NAMES[] = { "idle", "cq", "report", "rr73", "calling", "r_report", "73" };

const char *seq_step_name(seq_step_t st) { return STEP_NAMES[st]; }

// ── Parsing ────────────────────────────────────────────────────────────────

typedef struct { char w[4][14]; int n; } words_t;

static void split(const char *text, words_t *o) {
    o->n = 0;
    for (const char *p = text; *p && o->n < 4;) {
        while (*p == ' ') p++;
        int k = 0;
        while (*p && *p != ' ') { if (k < 13) o->w[o->n][k++] = *p; p++; }
        if (k) {
            char *w = o->w[o->n++];
            w[k] = '\0';
            if (k > 2 && w[0] == '<' && w[k - 1] == '>') {   // a hashed call shown by name: <PI26SANTA> as PI26SANTA
                memmove(w, w + 1, (size_t)k - 2);
                w[k - 2] = '\0';
            }
        }
    }
}

static bool is_grid(const char *g) {
    return strlen(g) == 4 && g[0] >= 'A' && g[0] <= 'R' && g[1] >= 'A' && g[1] <= 'R' && g[2] >= '0' && g[2] <= '9' &&
           g[3] >= '0' && g[3] <= '9' && strcmp(g, "RR73") != 0;
}

// A callsign a standard message carries (the 28-bit form): a prefix of one or two characters, the
// area digit, up to three letters, /P or /R allowed; "EN35UARL" (a free text's word) is not one.
static bool is_call(const char *c) {
    size_t n = strlen(c);
    if (n >= 2 && c[n - 2] == '/' && (c[n - 1] == 'P' || c[n - 1] == 'R')) n -= 2;
    if (n < 3 || n > 6) return false;
    size_t d = n;                       // the area digit: the last digit
    for (size_t i = 0; i < n; i++) {
        bool dig = c[i] >= '0' && c[i] <= '9', let = c[i] >= 'A' && c[i] <= 'Z';
        if (!dig && !let) return false;
        if (dig) d = i;
    }
    if (d != 1 && d != 2) return false;
    if (n - d - 1 > 3) return false;
    bool letter = n - d - 1 > 0;        // a letter after the digit, or in the prefix
    for (size_t i = 0; i < d; i++) if (c[i] >= 'A' && c[i] <= 'Z') letter = true;
    return letter;
}

bool seq_is_call(const char *c) { return is_call(c); }

static bool is_signoff(const char *s);

// A callsign longer or other than a standard one (PI26SANTA, PJ4/K1ABC): up to 11 of A-Z 0-9 /, a
// digit and a letter, and none of the words a message carries otherwise. Its shape only: a free
// text's word (EN35UARL) has the same, so the sequencer takes one only if the receivers decoded it
// as a callsign (the known hook: their callsign tables).
bool seq_is_long_call(const char *c) {
    size_t n = strlen(c);
    if (n < 3 || n > 11 || is_call(c) || is_grid(c) || is_signoff(c)) return false;
    bool dig = false, let = false;
    for (size_t i = 0; i < n; i++) {
        if (c[i] >= '0' && c[i] <= '9') dig = true;
        else if (c[i] >= 'A' && c[i] <= 'Z') let = true;
        else if (c[i] != '/') return false;
    }
    if (c[0] == '/' || c[n - 1] == '/') return false;
    return dig && let;
}

static bool (*s_known)(const char *call);
void seq_set_known(bool (*known)(const char *call)) { s_known = known; }

// A callsign the sequencer works: a standard one, or a long one the receivers decoded as a callsign.
static bool is_any_call(const char *c) { return is_call(c) || (seq_is_long_call(c) && s_known && s_known(c)); }
bool seq_is_any_call(const char *c) { return is_any_call(c); }

// "-05" / "+03": a report; "R-05": an R report.
static bool parse_report(const char *s, int *rpt, bool *r) {
    *r = s[0] == 'R' && (s[1] == '-' || s[1] == '+');
    const char *v = *r ? s + 1 : s;
    if ((v[0] != '-' && v[0] != '+') || v[1] < '0' || v[1] > '9') return false;
    *rpt = atoi(v);
    return *rpt >= -30 && *rpt <= 49;
}

static bool is_signoff(const char *s) { return !strcmp(s, "RR73") || !strcmp(s, "RRR") || !strcmp(s, "73"); }

static void fmt_report(char *out, size_t cap, bool r, int rpt) {
    snprintf(out, cap, "%s%c%02d", r ? "R" : "", rpt < 0 ? '-' : '+', abs(rpt));
}

static int clamp_report(int snr) { return snr < -24 ? -24 : snr > 20 ? 20 : snr; }

// ── Worked before ──────────────────────────────────────────────────────────

static bool worked_recently(const seq_t *s, const char *call, int64_t now_ms) {
    for (int i = 0; i < SEQ_WORKED_MAX; i++)
        if (s->worked[i].call[0] && !strcmp(s->worked[i].call, call) && now_ms - s->worked[i].at_ms < (int64_t)s->cfg.rework_s * 1000)
            return true;
    return false;
}

static void mark_worked(seq_t *s, const char *call, int64_t now_ms) {
    int oldest = 0;
    for (int i = 0; i < SEQ_WORKED_MAX; i++) {
        if (!strcmp(s->worked[i].call, call)) { s->worked[i].at_ms = now_ms; return; }
        if (s->worked[i].at_ms < s->worked[oldest].at_ms) oldest = i;
    }
    strcpy(s->worked[oldest].call, call);
    s->worked[oldest].at_ms = now_ms;
}

// ── Grids heard ────────────────────────────────────────────────────────────
// A QSO started from a report (the station answered my call with it) never
// carries the grid: the one it sent in its CQ, or to someone else, is kept here.

static void grid_heard(seq_t *s, const char *call, const char *grid, int64_t now_ms) {
    int slot = 0;
    for (int i = 0; i < SEQ_GRIDS_MAX; i++) {
        if (!strcmp(s->grids[i].call, call)) { slot = i; break; }
        if (s->grids[i].at_ms < s->grids[slot].at_ms) slot = i;
    }
    strcpy(s->grids[slot].call, call);
    strcpy(s->grids[slot].grid, grid);
    s->grids[slot].at_ms = now_ms;
}

static const char *grid_of(const seq_t *s, const char *call) {
    for (int i = 0; i < SEQ_GRIDS_MAX; i++) if (s->grids[i].call[0] && !strcmp(s->grids[i].call, call)) return s->grids[i].grid;
    return "";
}

// ── The sequencer ──────────────────────────────────────────────────────────

void seq_init(seq_t *s, const seq_cfg_t *cfg) {
    memset(s, 0, sizeof(*s));
    s->cfg = *cfg;
    seq_reset(s);
}

void seq_reset(seq_t *s) {
    s->step = s->cfg.mode == SEQ_POUNCE ? STEP_IDLE : STEP_CQ;
    s->them[0] = s->their_grid[0] = '\0';
    s->have_rcvd = false;
    s->tries = 0;
}

static int64_t slot_len(const seq_t *s) { return s->cfg.slot_ms > 0 ? s->cfg.slot_ms : 15000; }
static int64_t lead_ms(const seq_t *s) { return (s->cfg.lead > 0 ? s->cfg.lead : 1) * slot_len(s); }
static bool slot_even(const seq_t *s, int64_t slot_ms) { return (slot_ms / slot_len(s)) % 2 == 0; }
int64_t seq_tx_slot_ms(const seq_t *s, int64_t slot_ms) { return slot_ms + lead_ms(s); }
// a QSO before its log: after it (RR73 sent, or 73) a repeat is answered, but another may start
bool seq_busy(const seq_t *s) {
    return s->them[0] && (s->step == STEP_REPORT || s->step == STEP_CALLING || s->step == STEP_R_REPORT);
}

static void say(seq_t *s, const char *why) { strncpy(s->why, why, sizeof(s->why) - 1); s->why[sizeof(s->why) - 1] = '\0'; }

static bool send(seq_t *s, char *tx, const char *text) {
    strcpy(tx, text);
    strcpy(s->last_tx, text);
    return true;
}

static void complete(seq_t *s, int64_t window_ms, seq_qso_t *qso, bool *logged) {
    memset(qso, 0, sizeof(*qso));
    strcpy(qso->call, s->them);
    strcpy(qso->grid, s->their_grid);
    qso->rst_sent = s->rpt_sent;
    qso->rst_rcvd = s->rpt_rcvd;
    if (!qso->grid[0]) strcpy(qso->grid, grid_of(s, s->them));  // a QSO begun with a report
    qso->start_ms = s->start_ms;
    qso->end_ms = window_ms + lead_ms(s);
    *logged = true;
    mark_worked(s, s->them, window_ms);
}

// Starts a QSO with the station that sent m (slot window_ms), and its first message.
static void start(seq_t *s, const char *them, const char *grid, int snr, int64_t window_ms, seq_step_t step) {
    strcpy(s->them, them);
    strcpy(s->their_grid, grid ? grid : "");
    s->rpt_sent = clamp_report(snr);
    s->have_rcvd = false;
    s->start_ms = window_ms + lead_ms(s);
    s->tx_even = !slot_even(s, window_ms);  // the other half from them (lead is odd)
    if (!s->their_grid[0]) strcpy(s->their_grid, grid_of(s, them));
    s->step = step;
    s->tries = 0;
}

// A message to me from `from`, if any: its extra word in *extra.
static const seq_msg_t *to_me(const seq_t *s, const seq_msg_t *m, int n, const char *from, words_t *wo) {
    for (int i = 0; i < n; i++) {
        split(m[i].text, wo);
        if (wo->n >= 2 && !strcmp(wo->w[0], s->cfg.call) && (!from || !strcmp(wo->w[1], from))) return &m[i];
    }
    return NULL;
}

// Did `them` send to someone else this window (they moved on)?
static bool busy_elsewhere(const seq_t *s, const seq_msg_t *m, int n) {
    words_t w;
    for (int i = 0; i < n; i++) {
        split(m[i].text, &w);
        if (w.n >= 2 && !strcmp(w.w[1], s->them) && strcmp(w.w[0], s->cfg.call) && strcmp(w.w[0], "CQ")) return true;
    }
    return false;
}

// The best plain CQ not worked recently, or NULL.
static const seq_msg_t *best_cq(const seq_t *s, const seq_msg_t *m, int n, int64_t window_ms, words_t *best_w) {
    const seq_msg_t *best = NULL;
    words_t w;
    for (int i = 0; i < n; i++) {
        split(m[i].text, &w);
        if (w.n < 2 || w.n > 3 || strcmp(w.w[0], "CQ")) continue;           // plain CQ: CQ CALL [GRID]
        if (!is_any_call(w.w[1]) || !strcmp(w.w[1], s->cfg.call)) continue;
        if (w.n == 3 && !is_grid(w.w[2])) continue;                           // CQ DX CALL, CQ POTA ...
        if (worked_recently(s, w.w[1], window_ms)) continue;
        if (!best || m[i].snr > best->snr) { best = &m[i]; *best_w = w; }
    }
    return best;
}

// Retries the current step's message, or drops the QSO after `repeats`.
static bool retry(seq_t *s, char *tx, const char *why) {
    if (++s->tries > s->cfg.repeats) {
        char b[48];
        snprintf(b, sizeof(b), "no answer from %s: dropped", s->them);
        say(s, b);
        seq_reset(s);
        return false;
    }
    say(s, why);
    return send(s, tx, s->last_tx);
}

static bool cq(seq_t *s, int64_t window_ms, char *tx) {
    int64_t next = window_ms + lead_ms(s);
    if (s->cfg.no_cq) { say(s, "CQ: the other mode's turn or replies"); return false; }
    if (slot_even(s, next) != s->cfg.cq_even) { say(s, "CQ: not my half of the minute"); return false; }
    if (next < s->pause_until_ms) { say(s, "CQ paused: nobody answered"); return false; }
    if (s->cfg.cq_every_s > 0 && s->last_cq_ms && next - s->last_cq_ms < (int64_t)s->cfg.cq_every_s * 1000) {
        say(s, "listening until the next CQ");
        return false;
    }
    // The pause only matters for CQ in every window; an interval already spaces them.
    if (!s->cfg.cq_every_s && s->cq_unanswered >= s->cfg.cq_pause_after) {
        s->cq_unanswered = 0;
        s->pause_until_ms = next + (int64_t)s->cfg.cq_pause_s * 1000;
        say(s, "CQ paused: nobody answered");
        return false;
    }
    s->step = STEP_CQ;
    s->cq_unanswered++;
    s->last_cq_ms = next;
    char t[36];
    snprintf(t, sizeof(t), "CQ %s %s", s->cfg.call, s->cfg.grid);
    say(s, "calling CQ");
    return send(s, tx, t);
}

bool seq_answer(seq_t *s, const char *them, const char *grid, int snr, int64_t tx_slot_ms, char *tx) {
    bool busy = s->them[0] && s->step != STEP_RR73 && s->step != STEP_73;
    if (busy || !is_any_call(them)) return false;
    start(s, them, grid && is_grid(grid) ? grid : "", snr, tx_slot_ms - lead_ms(s), STEP_CALLING);
    char t[36];
    snprintf(t, sizeof(t), "%s %s %s", s->them, s->cfg.call, s->cfg.grid);
    s->tries = 1;
    say(s, "answering a CQ (picked by hand)");
    return send(s, tx, t);
}

bool seq_on_window(seq_t *s, int64_t window_ms, const seq_msg_t *m, int n, char *tx, seq_qso_t *qso, bool *logged) {
    *logged = false;
    words_t w;
    char t[36], r[8];
    const seq_msg_t *got;
    for (int i = 0; i < n; i++) {               // the grids heard: "CQ [DX] CALL GRID", "TO CALL GRID"
        split(m[i].text, &w);
        if (w.n >= 3 && is_grid(w.w[w.n - 1]) && is_any_call(w.w[w.n - 2]) && strcmp(w.w[w.n - 2], s->cfg.call))
            grid_heard(s, w.w[w.n - 2], w.w[w.n - 1], window_ms);
    }
    bool next_ok = s->step == STEP_IDLE || s->step == STEP_CQ || slot_even(s, window_ms + slot_len(s)) == s->tx_even;

    switch (s->step) {
    case STEP_REPORT:  // run: waiting for their R+report
        if (!next_ok) return false;
        if ((got = to_me(s, m, n, s->them, &w)) && w.n >= 3) {
            int rpt; bool isr;
            if (parse_report(w.w[2], &rpt, &isr) && isr) {
                s->rpt_rcvd = rpt;
                s->have_rcvd = true;
                snprintf(t, sizeof(t), "%s %s RR73", s->them, s->cfg.call);
                complete(s, window_ms, qso, logged);
                s->step = STEP_RR73;
                s->tries = 1;
                say(s, "reports exchanged: RR73, logged");
                return send(s, tx, t);
            }
            if (is_signoff(w.w[2])) { say(s, "they signed off before their report"); seq_reset(s); return cq(s, window_ms, tx); }
        }
        if (busy_elsewhere(s, m, n)) { say(s, "they moved on"); seq_reset(s); return cq(s, window_ms, tx); }
        return retry(s, tx, "repeating the report");

    case STEP_RR73:  // run: logged; answer a repeated R+report once more
        if (next_ok && (got = to_me(s, m, n, s->them, &w)) && w.n >= 3) {
            int rpt; bool isr;
            if (parse_report(w.w[2], &rpt, &isr) && isr && s->tries < 3) {
                s->tries++;
                say(s, "they repeated: RR73 again");
                return send(s, tx, s->last_tx);
            }
        }
        seq_reset(s);
        break;  // to CQ below

    case STEP_CALLING:  // pounce: sent my grid, waiting for their report
        if (!next_ok) return false;
        if ((got = to_me(s, m, n, s->them, &w)) && w.n >= 3) {
            int rpt; bool isr;
            if (parse_report(w.w[2], &rpt, &isr) && !isr) {
                s->rpt_rcvd = rpt;
                s->have_rcvd = true;
                s->rpt_sent = clamp_report(got->snr);
                fmt_report(r, sizeof(r), true, s->rpt_sent);
                snprintf(t, sizeof(t), "%s %s %s", s->them, s->cfg.call, r);
                s->step = STEP_R_REPORT;
                s->tries = 1;
                say(s, "got their report: R+report");
                return send(s, tx, t);
            }
        }
        if (busy_elsewhere(s, m, n)) { say(s, "they answered someone else"); seq_reset(s); break; }
        return retry(s, tx, "calling again");

    case STEP_R_REPORT:  // pounce: waiting for RR73
        if (!next_ok) return false;
        if ((got = to_me(s, m, n, s->them, &w)) && w.n >= 3) {
            int rpt; bool isr;
            if (is_signoff(w.w[2])) {
                snprintf(t, sizeof(t), "%s %s 73", s->them, s->cfg.call);
                complete(s, window_ms, qso, logged);
                s->step = STEP_73;
                say(s, "RR73: 73, logged");
                return send(s, tx, t);
            }
            if (parse_report(w.w[2], &rpt, &isr) && !isr) return retry(s, tx, "they repeated the report: R+report again");
        }
        if (busy_elsewhere(s, m, n)) { say(s, "they moved on"); seq_reset(s); break; }
        return retry(s, tx, "repeating R+report");

    case STEP_73:
        seq_reset(s);
        break;

    case STEP_IDLE:
    case STEP_CQ:
        break;
    }

    // Nothing in progress: a station calling me first (an answer to my CQ, whenever it comes, or one
    // carrying on a QSO dropped here), then a CQ to answer, then CQ. Always in the other half from them.
    if (s->cfg.mode != SEQ_POUNCE) {
        const seq_msg_t *best = NULL;
        words_t bw;
        for (int i = 0; i < n; i++) {
            split(m[i].text, &w);
            if (w.n < 2 || strcmp(w.w[0], s->cfg.call) || !is_any_call(w.w[1])) continue;
            int rpt; bool isr;
            if (w.n == 2) w.w[2][0] = '\0';   // ME THEM: no grid (a long call's first call can carry none)
            bool grid = w.n == 2 || is_grid(w.w[2]);
            if (!grid && !(parse_report(w.w[2], &rpt, &isr) && !isr)) continue;  // their grid, or a report
            if (worked_recently(s, w.w[1], window_ms)) continue;
            if (!best || m[i].snr > best->snr) { best = &m[i]; bw = w; }
        }
        if (best) {
            s->cq_unanswered = 0;
            int rpt; bool isr;
            if (bw.w[2][0] && parse_report(bw.w[2], &rpt, &isr)) {
                // they began with my report (no grid): R+report back, then their RR73 (WSJT-X's Tx3)
                start(s, bw.w[1], "", best->snr, window_ms, STEP_R_REPORT);
                s->rpt_rcvd = rpt;
                s->have_rcvd = true;
                fmt_report(r, sizeof(r), true, s->rpt_sent);
                snprintf(t, sizeof(t), "%s %s %s", s->them, s->cfg.call, r);
                s->tries = 1;
                say(s, "called with a report: R+report");
                return send(s, tx, t);
            }
            start(s, bw.w[1], bw.w[2], best->snr, window_ms, STEP_REPORT);
            fmt_report(r, sizeof(r), false, s->rpt_sent);
            snprintf(t, sizeof(t), "%s %s %s", s->them, s->cfg.call, r);
            s->tries = 1;
            say(s, "answered: sending the report");
            return send(s, tx, t);
        }
    }
    if (s->cfg.mode != SEQ_RUN) {
        words_t bw;
        const seq_msg_t *c = best_cq(s, m, n, window_ms, &bw);
        if (c) {
            start(s, bw.w[1], bw.n == 3 ? bw.w[2] : "", c->snr, window_ms, STEP_CALLING);
            snprintf(t, sizeof(t), "%s %s %s", s->them, s->cfg.call, s->cfg.grid);
            s->tries = 1;
            say(s, "answering a CQ");
            return send(s, tx, t);
        }
        if (s->cfg.mode == SEQ_POUNCE) { s->last_tx[0] = '\0'; say(s, "waiting for a CQ"); return false; }
    }
    return cq(s, window_ms, tx);
}
