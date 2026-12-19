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
        if (k) o->w[o->n++][k] = '\0';
    }
}

static bool is_grid(const char *g) {
    return strlen(g) == 4 && g[0] >= 'A' && g[0] <= 'R' && g[1] >= 'A' && g[1] <= 'R' && g[2] >= '0' && g[2] <= '9' &&
           g[3] >= '0' && g[3] <= '9' && strcmp(g, "RR73") != 0;
}

static bool is_call(const char *c) {
    size_t n = strlen(c);
    if (n < 3 || n > 11 || c[0] == '<') return false;
    bool digit = false, alpha = false;
    for (size_t i = 0; i < n; i++) {
        if (c[i] >= '0' && c[i] <= '9') digit = true;
        else if (c[i] >= 'A' && c[i] <= 'Z') alpha = true;
        else if (c[i] != '/') return false;
    }
    return digit && alpha;
}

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

static bool worked_recently(const seq_t *s, const char *call, int64_t now_s) {
    for (int i = 0; i < SEQ_WORKED_MAX; i++)
        if (s->worked[i].call[0] && !strcmp(s->worked[i].call, call) && now_s - s->worked[i].at_s < s->cfg.rework_s) return true;
    return false;
}

static void mark_worked(seq_t *s, const char *call, int64_t now_s) {
    int oldest = 0;
    for (int i = 0; i < SEQ_WORKED_MAX; i++) {
        if (!strcmp(s->worked[i].call, call)) { s->worked[i].at_s = now_s; return; }
        if (s->worked[i].at_s < s->worked[oldest].at_s) oldest = i;
    }
    strcpy(s->worked[oldest].call, call);
    s->worked[oldest].at_s = now_s;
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

static bool window_even(int64_t window_s) { return (window_s / 15) % 2 == 0; }

static void say(seq_t *s, const char *why) { strncpy(s->why, why, sizeof(s->why) - 1); s->why[sizeof(s->why) - 1] = '\0'; }

static bool send(seq_t *s, char *tx, const char *text) {
    strcpy(tx, text);
    strcpy(s->last_tx, text);
    return true;
}

static void complete(seq_t *s, int64_t window_s, seq_qso_t *qso, bool *logged) {
    memset(qso, 0, sizeof(*qso));
    strcpy(qso->call, s->them);
    strcpy(qso->grid, s->their_grid);
    qso->rst_sent = s->rpt_sent;
    qso->rst_rcvd = s->rpt_rcvd;
    qso->start_s = s->start_s;
    qso->end_s = window_s + 15;
    *logged = true;
    mark_worked(s, s->them, window_s);
}

// Starts a QSO with the station that sent m (window window_s), and its first message.
static void start(seq_t *s, const char *them, const char *grid, int snr, int64_t window_s, seq_step_t step) {
    strcpy(s->them, them);
    strcpy(s->their_grid, grid ? grid : "");
    s->rpt_sent = clamp_report(snr);
    s->have_rcvd = false;
    s->start_s = window_s + 15;
    s->tx_even = !window_even(window_s);  // the other half of the minute from them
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
static const seq_msg_t *best_cq(const seq_t *s, const seq_msg_t *m, int n, int64_t window_s, words_t *best_w) {
    const seq_msg_t *best = NULL;
    words_t w;
    for (int i = 0; i < n; i++) {
        split(m[i].text, &w);
        if (w.n < 2 || w.n > 3 || strcmp(w.w[0], "CQ")) continue;           // plain CQ: CQ CALL [GRID]
        if (!is_call(w.w[1]) || !strcmp(w.w[1], s->cfg.call)) continue;
        if (w.n == 3 && !is_grid(w.w[2])) continue;                           // CQ DX CALL, CQ POTA ...
        if (worked_recently(s, w.w[1], window_s)) continue;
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

static bool cq(seq_t *s, int64_t window_s, char *tx) {
    int64_t next = window_s + 15;
    if (window_even(next) != s->cfg.cq_even) { say(s, "CQ: not my half of the minute"); return false; }
    if (next < s->pause_until_s) { say(s, "CQ paused: nobody answered"); return false; }
    if (s->cfg.cq_every_s > 0 && s->last_cq_s && next - s->last_cq_s < s->cfg.cq_every_s) {
        say(s, "listening until the next CQ");
        return false;
    }
    // The pause only matters for CQ in every window; an interval already spaces them.
    if (!s->cfg.cq_every_s && s->cq_unanswered >= s->cfg.cq_pause_after) {
        s->cq_unanswered = 0;
        s->pause_until_s = next + s->cfg.cq_pause_s;
        say(s, "CQ paused: nobody answered");
        return false;
    }
    s->step = STEP_CQ;
    s->cq_unanswered++;
    s->last_cq_s = next;
    char t[36];
    snprintf(t, sizeof(t), "CQ %s %s", s->cfg.call, s->cfg.grid);
    say(s, "calling CQ");
    return send(s, tx, t);
}

bool seq_answer(seq_t *s, const char *them, const char *grid, int snr, int64_t tx_window_s, char *tx) {
    bool busy = s->them[0] && s->step != STEP_RR73 && s->step != STEP_73;
    if (busy || !is_call(them)) return false;
    start(s, them, grid && is_grid(grid) ? grid : "", snr, tx_window_s - 15, STEP_CALLING);
    char t[36];
    snprintf(t, sizeof(t), "%s %s %s", s->them, s->cfg.call, s->cfg.grid);
    s->tries = 1;
    say(s, "answering a CQ (picked by hand)");
    return send(s, tx, t);
}

bool seq_on_window(seq_t *s, int64_t window_s, const seq_msg_t *m, int n, char *tx, seq_qso_t *qso, bool *logged) {
    *logged = false;
    words_t w;
    char t[36], r[8];
    const seq_msg_t *got;
    bool next_ok = s->step == STEP_IDLE || s->step == STEP_CQ || window_even(window_s + 15) == s->tx_even;

    switch (s->step) {
    case STEP_REPORT:  // run: waiting for their R+report
        if (!next_ok) return false;
        if ((got = to_me(s, m, n, s->them, &w)) && w.n >= 3) {
            int rpt; bool isr;
            if (parse_report(w.w[2], &rpt, &isr) && isr) {
                s->rpt_rcvd = rpt;
                s->have_rcvd = true;
                snprintf(t, sizeof(t), "%s %s RR73", s->them, s->cfg.call);
                complete(s, window_s, qso, logged);
                s->step = STEP_RR73;
                s->tries = 1;
                say(s, "reports exchanged: RR73, logged");
                return send(s, tx, t);
            }
            if (is_signoff(w.w[2])) { say(s, "they signed off before their report"); seq_reset(s); return cq(s, window_s, tx); }
        }
        if (busy_elsewhere(s, m, n)) { say(s, "they moved on"); seq_reset(s); return cq(s, window_s, tx); }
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
                complete(s, window_s, qso, logged);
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
            if (w.n < 3 || strcmp(w.w[0], s->cfg.call) || !is_call(w.w[1])) continue;
            int rpt; bool isr;
            bool grid = is_grid(w.w[2]);
            if (!grid && !(parse_report(w.w[2], &rpt, &isr) && !isr)) continue;  // their grid, or a report
            if (worked_recently(s, w.w[1], window_s)) continue;
            if (!best || m[i].snr > best->snr) { best = &m[i]; bw = w; }
        }
        if (best) {
            s->cq_unanswered = 0;
            int rpt; bool isr;
            if (parse_report(bw.w[2], &rpt, &isr)) {
                // they began with my report (no grid): R+report back, then their RR73 (WSJT-X's Tx3)
                start(s, bw.w[1], "", best->snr, window_s, STEP_R_REPORT);
                s->rpt_rcvd = rpt;
                s->have_rcvd = true;
                fmt_report(r, sizeof(r), true, s->rpt_sent);
                snprintf(t, sizeof(t), "%s %s %s", s->them, s->cfg.call, r);
                s->tries = 1;
                say(s, "called with a report: R+report");
                return send(s, tx, t);
            }
            start(s, bw.w[1], bw.w[2], best->snr, window_s, STEP_REPORT);
            fmt_report(r, sizeof(r), false, s->rpt_sent);
            snprintf(t, sizeof(t), "%s %s %s", s->them, s->cfg.call, r);
            s->tries = 1;
            say(s, "answered: sending the report");
            return send(s, tx, t);
        }
    }
    if (s->cfg.mode != SEQ_RUN) {
        words_t bw;
        const seq_msg_t *c = best_cq(s, m, n, window_s, &bw);
        if (c) {
            start(s, bw.w[1], bw.n == 3 ? bw.w[2] : "", c->snr, window_s, STEP_CALLING);
            snprintf(t, sizeof(t), "%s %s %s", s->them, s->cfg.call, s->cfg.grid);
            s->tries = 1;
            say(s, "answering a CQ");
            return send(s, tx, t);
        }
        if (s->cfg.mode == SEQ_POUNCE) { s->last_tx[0] = '\0'; say(s, "waiting for a CQ"); return false; }
    }
    return cq(s, window_s, tx);
}
