// Host tests for the FT8 QSO sequencer (main/ft8_seq.c). Run: test/run.sh
#include <stdio.h>
#include <string.h>

#include "../main/ft8_seq.h"

static int failures;

#define CHECK(cond, ...) do { if (!(cond)) { failures++; printf("  FAIL %s:%d: ", __FILE__, __LINE__); printf(__VA_ARGS__); printf("\n"); } } while (0)

static const seq_cfg_t CFG = { "PU7FTW", "HI22", SEQ_RUN, true, 6, 1800, 12, 300, 0, 0, 0, false };  // FT8: 15 s slots, lead 1
#define T0 1793790000LL  // an even window (:00)

typedef struct { const char *text; int snr; } rx_t;

// One window: the decodes, and what the sequencer sends next ("" for nothing).
static const char *step(seq_t *s, int64_t w, const rx_t *rx, int n, seq_qso_t *q, bool *logged) {
    static char tx[36];
    seq_msg_t m[8];
    for (int i = 0; i < n; i++) {
        memset(&m[i], 0, sizeof(m[i]));
        strcpy(m[i].text, rx[i].text);
        m[i].snr = rx[i].snr;
    }
    tx[0] = '\0';
    if (!seq_on_window(s, w * 1000, m, n, tx, q, logged)) tx[0] = '\0';
    return tx;
}

static void test_run_qso(void) {
    printf("run: a full QSO\n");
    seq_t s; seq_qso_t q; bool lg;
    seq_init(&s, &CFG);
    // odd window decoded: next is even, CQ
    CHECK(!strcmp(step(&s, T0 - 15, NULL, 0, &q, &lg), "CQ PU7FTW HI22"), "CQ");
    // (even: our CQ, the loop) then odd: two answers, the stronger wins
    rx_t a[] = { { "PU7FTW K1ABC FN42", -10 }, { "PU7FTW EA1SS IN70", -3 } };
    CHECK(!strcmp(step(&s, T0 + 15, a, 2, &q, &lg), "EA1SS PU7FTW -03"), "report to the stronger: %s", s.last_tx);
    CHECK(s.step == STEP_REPORT, "step %s", seq_step_name(s.step));
    rx_t b[] = { { "PU7FTW EA1SS R-12", -4 } };
    const char *t = step(&s, T0 + 45, b, 1, &q, &lg);
    CHECK(!strcmp(t, "EA1SS PU7FTW RR73"), "RR73: %s", t);
    CHECK(lg && !strcmp(q.call, "EA1SS") && q.rst_sent == -3 && q.rst_rcvd == -12 && !strcmp(q.grid, "IN70"),
          "logged %d %s %d %d %s", lg, q.call, q.rst_sent, q.rst_rcvd, q.grid);
    // they repeat R-12 (missed our RR73): RR73 again, not logged twice
    t = step(&s, T0 + 75, b, 1, &q, &lg);
    CHECK(!strcmp(t, "EA1SS PU7FTW RR73") && !lg, "RR73 again: %s logged %d", t, lg);
    // they send 73: back to CQ
    rx_t c[] = { { "PU7FTW EA1SS 73", -4 } };
    CHECK(!strcmp(step(&s, T0 + 105, c, 1, &q, &lg), "CQ PU7FTW HI22"), "CQ after: %s", s.last_tx);
    // EA1SS calls again: worked within 30 minutes, ignored; K1ABC answered instead
    rx_t d[] = { { "PU7FTW EA1SS IN70", 0 }, { "PU7FTW K1ABC FN42", -15 } };
    CHECK(!strcmp(step(&s, T0 + 135, d, 2, &q, &lg), "K1ABC PU7FTW -15"), "skip worked: %s", s.last_tx);
}

static void test_run_retries(void) {
    printf("run: no answer to the report, dropped after 6\n");
    seq_t s; seq_qso_t q; bool lg;
    seq_init(&s, &CFG);
    step(&s, T0 - 15, NULL, 0, &q, &lg);
    rx_t a[] = { { "PU7FTW K1ABC FN42", -10 } };
    CHECK(!strcmp(step(&s, T0 + 15, a, 1, &q, &lg), "K1ABC PU7FTW -10"), "report");
    int64_t w = T0 + 45;
    for (int i = 0; i < 5; i++, w += 30) CHECK(!strcmp(step(&s, w, NULL, 0, &q, &lg), "K1ABC PU7FTW -10"), "repeat %d", i);
    const char *t = step(&s, w, NULL, 0, &q, &lg);
    CHECK(!strcmp(t, "") || !strcmp(t, "CQ PU7FTW HI22"), "dropped: %s", t);
    CHECK(s.step != STEP_REPORT, "step %s", seq_step_name(s.step));
    // they grid again (missed our report): the report again, counted
    seq_init(&s, &CFG);
    step(&s, T0 - 15, NULL, 0, &q, &lg);
    step(&s, T0 + 15, a, 1, &q, &lg);
    CHECK(!strcmp(step(&s, T0 + 45, a, 1, &q, &lg), "K1ABC PU7FTW -10"), "report again");
    // they moved on to someone else: back to CQ
    rx_t m[] = { { "W1AW K1ABC -05", -10 } };
    CHECK(!strcmp(step(&s, T0 + 75, m, 1, &q, &lg), "CQ PU7FTW HI22"), "moved on: %s", s.last_tx);
}

static void test_pounce(void) {
    printf("pounce: a full QSO, skipped CQs\n");
    seq_cfg_t cfg = CFG;
    cfg.mode = SEQ_POUNCE;
    seq_t s; seq_qso_t q; bool lg;
    seq_init(&s, &cfg);
    CHECK(!strcmp(step(&s, T0, NULL, 0, &q, &lg), ""), "nothing to answer");
    // CQ DX and CQ POTA are skipped, my own call too; the plain CQ is answered
    rx_t a[] = { { "CQ DX JA1XYZ PM95", 5 }, { "CQ POTA W4ABC EM73", 0 }, { "CQ PU7FTW HI22", 9 }, { "CQ VK2DEF QF56", -18 } };
    const char *t = step(&s, T0 + 15, a, 4, &q, &lg);
    CHECK(!strcmp(t, "VK2DEF PU7FTW HI22"), "answer: %s", t);
    CHECK(s.tx_even == true, "odd CQ, we send even");
    rx_t b[] = { { "PU7FTW VK2DEF -20", -17 } };
    t = step(&s, T0 + 45, b, 1, &q, &lg);
    CHECK(!strcmp(t, "VK2DEF PU7FTW R-17"), "R+report: %s", t);
    rx_t c[] = { { "PU7FTW VK2DEF RR73", -16 } };
    t = step(&s, T0 + 75, c, 1, &q, &lg);
    CHECK(!strcmp(t, "VK2DEF PU7FTW 73") && lg, "73: %s logged %d", t, lg);
    CHECK(!strcmp(q.call, "VK2DEF") && q.rst_sent == -17 && q.rst_rcvd == -20 && !strcmp(q.grid, "QF56"),
          "logged %s %d %d %s", q.call, q.rst_sent, q.rst_rcvd, q.grid);
    // VK2DEF CQs again: worked, skipped
    rx_t d[] = { { "CQ VK2DEF QF56", -10 } };
    step(&s, T0 + 105, NULL, 0, &q, &lg);
    CHECK(!strcmp(step(&s, T0 + 135, d, 1, &q, &lg), ""), "worked, skipped");
    // a CQ answered, but they answer someone else: given up
    seq_init(&s, &cfg);
    rx_t e[] = { { "CQ W9XYZ EN52", -5 } };
    step(&s, T0 + 15, e, 1, &q, &lg);
    rx_t f[] = { { "K2AAA W9XYZ -08", -5 } };
    step(&s, T0 + 45, f, 1, &q, &lg);
    CHECK(s.step == STEP_IDLE, "gave up: %s", seq_step_name(s.step));
}

static void test_cq_pause(void) {
    printf("run: CQ pause after 12 unanswered\n");
    seq_t s; seq_qso_t q; bool lg;
    seq_init(&s, &CFG);
    int sent = 0;
    int64_t w = T0 - 15;
    for (int i = 0; i < 14; i++, w += 30) if (!strcmp(step(&s, w, NULL, 0, &q, &lg), "CQ PU7FTW HI22")) sent++;
    CHECK(sent == 12, "CQs before the pause: %d", sent);
    for (int i = 0; i < 9; i++, w += 30) step(&s, w, NULL, 0, &q, &lg);  // 300 s later
    CHECK(!strcmp(step(&s, w, NULL, 0, &q, &lg), "CQ PU7FTW HI22"), "CQ again after the pause");
    // even windows decoded: no CQ in the odd half
    CHECK(!strcmp(step(&s, T0, NULL, 0, &q, &lg), ""), "not my half");
}

static void test_alternate(void) {
    printf("alternate: pounce when there are CQs, run otherwise\n");
    seq_cfg_t cfg = CFG;
    cfg.mode = SEQ_ALTERNATE;
    seq_t s; seq_qso_t q; bool lg;
    seq_init(&s, &cfg);
    CHECK(!strcmp(step(&s, T0 - 15, NULL, 0, &q, &lg), "CQ PU7FTW HI22"), "CQ when nothing to answer");
    rx_t a[] = { { "CQ ZS6ABC KG33", -12 } };
    CHECK(!strcmp(step(&s, T0 + 15, a, 1, &q, &lg), "ZS6ABC PU7FTW HI22"), "answers a CQ: %s", s.last_tx);
}

static void test_cq_every(void) {
    printf("run: a CQ every 10 minutes, listening between, a late answer taken up\n");
    seq_cfg_t cfg = CFG;
    cfg.cq_every_s = 600;
    seq_t s; seq_qso_t q; bool lg;
    seq_init(&s, &cfg);
    CHECK(!strcmp(step(&s, T0 - 15, NULL, 0, &q, &lg), "CQ PU7FTW HI22"), "first CQ");
    int sent = 0;
    int64_t w = T0 + 15;
    for (; w < T0 + 585; w += 30) if (step(&s, w, NULL, 0, &q, &lg)[0]) sent++;
    CHECK(sent == 0, "nothing sent within the 10 minutes: %d", sent);
    CHECK(!strcmp(s.why, "listening until the next CQ"), "why: %s", s.why);
    // an answer 4 minutes after the CQ is still answered
    seq_init(&s, &cfg);
    step(&s, T0 - 15, NULL, 0, &q, &lg);
    rx_t a[] = { { "PU7FTW DL1ABC JO62", -11 } };
    CHECK(!strcmp(step(&s, T0 + 225, a, 1, &q, &lg), "DL1ABC PU7FTW -11"), "late answer: %s", s.last_tx);
    // ten minutes after the first CQ: the next one
    seq_init(&s, &cfg);
    step(&s, T0 - 15, NULL, 0, &q, &lg);
    for (w = T0 + 15; w < T0 + 585; w += 30) step(&s, w, NULL, 0, &q, &lg);
    CHECK(!strcmp(step(&s, T0 + 585, NULL, 0, &q, &lg), "CQ PU7FTW HI22"), "the next CQ at 10 minutes: %s", s.why);
    // no 5-minute pause after 12 unanswered CQs with an interval: 14 CQs on the dot
    seq_init(&s, &cfg);
    int cqs = 0;
    for (w = T0 - 15; w < T0 - 15 + 14 * 600; w += 30) if (!strcmp(step(&s, w, NULL, 0, &q, &lg), "CQ PU7FTW HI22")) cqs++;
    CHECK(cqs == 14, "CQs in 140 minutes: %d", cqs);
}

static void test_answer_by_hand(void) {
    printf("run: a CQ answered by hand, the QSO carried through\n");
    seq_cfg_t cfg = CFG;
    cfg.cq_every_s = 600;
    seq_t s; seq_qso_t q; bool lg;
    char tx[36];
    seq_init(&s, &cfg);
    step(&s, T0 - 15, NULL, 0, &q, &lg);  // our CQ at T0 (even)
    // ZS6ABC CQs in an odd window (T0+15); picked by hand, answered at T0+30 (even)
    CHECK(seq_answer(&s, "ZS6ABC", "KG33", -12, (T0 + 30) * 1000, tx) && !strcmp(tx, "ZS6ABC PU7FTW HI22"), "answer: %s", tx);
    CHECK(s.tx_even && s.step == STEP_CALLING, "even, calling");
    CHECK(!seq_answer(&s, "K1ABC", "FN42", -5, (T0 + 30) * 1000, tx), "refused while a QSO runs");
    rx_t b[] = { { "PU7FTW ZS6ABC -14", -13 } };
    CHECK(!strcmp(step(&s, T0 + 45, b, 1, &q, &lg), "ZS6ABC PU7FTW R-13"), "R+report: %s", s.last_tx);
    rx_t c[] = { { "PU7FTW ZS6ABC RR73", -13 } };
    const char *t = step(&s, T0 + 75, c, 1, &q, &lg);
    CHECK(!strcmp(t, "ZS6ABC PU7FTW 73") && lg && q.rst_rcvd == -14 && q.rst_sent == -13, "73, logged: %s %d", t, lg);
}

// The reply found late (the deep decoder, seconds into the next window): ft8_auto merges window L's late
// messages into window L+30's decodes, the same half as the sender, which decides the TX in L+45.
static void test_late_reply(void) {
    printf("run: a reply the deep decoder found late, answered 30 s on\n");
    seq_cfg_t cfg = CFG;
    cfg.cq_every_s = 600;
    seq_t s; seq_qso_t q; bool lg;
    char tx[36];
    seq_init(&s, &cfg);
    step(&s, T0 - 15, NULL, 0, &q, &lg);
    CHECK(seq_answer(&s, "PT7BI", "HI21", -5, (T0 + 15) * 1000, tx), "answer");      // ours at T0+15 (odd)
    // T0+30 (even): their -09, found late: the quick decode has nothing, so we call again at T0+45
    CHECK(!strcmp(step(&s, T0 + 30, NULL, 0, &q, &lg), "PT7BI PU7FTW HI22"),
          "call again: %s", s.last_tx);
    // T0+45: our own TX (the loop), never given to the sequencer. T0+60 (even): the late -09 of T0+30 merged
    rx_t late[] = { { "PU7FTW PT7BI -09", 6 } };
    CHECK(!strcmp(step(&s, T0 + 60, late, 1, &q, &lg), "PT7BI PU7FTW R+06"), "R+report: %s", s.last_tx);
    CHECK(s.step == STEP_R_REPORT && s.rpt_rcvd == -9, "step %s, rcvd %d", seq_step_name(s.step), s.rpt_rcvd);
}

// A caller that begins with my report (no grid): R+report back in the other half, RR73, 73, logged.
static void test_report_first(void) {
    printf("run: called with a report, R+report back, logged\n");
    seq_cfg_t cfg = CFG;
    cfg.cq_every_s = 600;
    seq_t s; seq_qso_t q; bool lg;
    seq_init(&s, &cfg);
    rx_t c[] = { { "CQ PT7BI HI06", 2 } };                                 // their CQ, heard earlier
    step(&s, T0 - 15, c, 1, &q, &lg);                                        // our CQ at T0 (even)
    rx_t a[] = { { "PU7FTW PT7BI -09", 6 } };
    CHECK(!strcmp(step(&s, T0 + 15, a, 1, &q, &lg), "PT7BI PU7FTW R+06"), "R+report: %s", s.last_tx);
    CHECK(s.tx_even && s.step == STEP_R_REPORT, "even (they sent odd), %s", seq_step_name(s.step));
    rx_t b[] = { { "PU7FTW PT7BI RR73", 5 } };
    const char *t = step(&s, T0 + 45, b, 1, &q, &lg);
    CHECK(!strcmp(t, "PT7BI PU7FTW 73") && lg, "73: %s logged %d", t, lg);
    CHECK(!strcmp(q.grid, "HI06"), "the grid of their CQ: \"%s\"", q.grid);
    CHECK(!strcmp(q.call, "PT7BI") && q.rst_sent == 6 && q.rst_rcvd == -9 && q.start_ms == (T0 + 30) * 1000 && q.end_ms == (T0 + 60) * 1000,
          "logged %s %d %d %lld-%lld", q.call, q.rst_sent, q.rst_rcvd, (long long)q.start_ms, (long long)q.end_ms);
}

// PT7BI's evening: answered by hand, its report never seen in time, dropped after the repeats; it goes on
// sending the report, now taken up: R+report, RR73, 73, logged. Every reply in the other half from it.
static void test_dropped_then_carried_on(void) {
    printf("run: a QSO dropped here, carried on when they call again\n");
    seq_cfg_t cfg = CFG;
    cfg.cq_every_s = 600;
    seq_t s; seq_qso_t q; bool lg;
    char tx[36];
    seq_init(&s, &cfg);
    step(&s, T0 - 15, NULL, 0, &q, &lg);
    CHECK(seq_answer(&s, "PT7BI", "HI21", -5, (T0 + 15) * 1000, tx), "answer");      // ours odd, theirs even
    int64_t w = T0 + 30;
    for (int i = 0; i < 6; i++, w += 30) step(&s, w, NULL, 0, &q, &lg);       // nothing seen: repeats, then dropped
    CHECK(s.step == STEP_CQ && !s.them[0], "dropped: %s", seq_step_name(s.step));
    rx_t a[] = { { "PU7FTW PT7BI -09", 6 } };
    CHECK(!strcmp(step(&s, w, a, 1, &q, &lg), "PT7BI PU7FTW R+06"), "taken up: %s (%s)", s.last_tx, s.why);
    CHECK(!s.tx_even, "they send even, we odd");
    rx_t b[] = { { "PU7FTW PT7BI RR73", 5 } };
    CHECK(!strcmp(step(&s, w + 30, b, 1, &q, &lg), "PT7BI PU7FTW 73") && lg && !strcmp(q.call, "PT7BI"), "logged: %s", s.last_tx);
}


// FT4: 7.5 s slots, answered three slots on (the decode comes ~3 s after a slot), in the other half
static const char *step_ms(seq_t *s, int64_t w_ms, const rx_t *rx, int n, seq_qso_t *q, bool *logged) {
    static char tx[36];
    seq_msg_t m[8];
    for (int i = 0; i < n; i++) {
        memset(&m[i], 0, sizeof(m[i]));
        strcpy(m[i].text, rx[i].text);
        m[i].snr = rx[i].snr;
    }
    tx[0] = '\0';
    if (!seq_on_window(s, w_ms, m, n, tx, q, logged)) tx[0] = '\0';
    return tx;
}

static void test_ft4(void) {
    printf("FT4: 7.5 s slots, lead 3\n");
    seq_t s; seq_qso_t q; bool lg;
    seq_cfg_t cfg = CFG;
    cfg.slot_ms = 7500;
    cfg.lead = 3;
    cfg.cq_every_s = 600;
    seq_init(&s, &cfg);
    const int64_t T = T0 * 1000;  // an even slot
    CHECK(seq_tx_slot_ms(&s, T - 22500) == T, "sent three slots on");
    CHECK(!strcmp(step_ms(&s, T - 22500, NULL, 0, &q, &lg), "CQ PU7FTW HI22"), "CQ in the even slot T: %s", s.why);
    CHECK(!seq_busy(&s), "CQ is not busy");
    rx_t a[] = { { "PU7FTW K1ABC FN42", -10 } };                        // their answer at T+7.5 s (odd)
    CHECK(!strcmp(step_ms(&s, T + 7500, a, 1, &q, &lg), "K1ABC PU7FTW -10"), "report, sent at T+30: %s", s.last_tx);
    CHECK(seq_busy(&s) && s.start_ms == T + 30000, "busy, started %lld", (long long)(s.start_ms - T));
    CHECK(!strcmp(step_ms(&s, T + 15000, NULL, 0, &q, &lg), ""), "nothing decided for my own half");
    // T+22.5: their call again (ours at T+30 not heard yet): the report again, at T+45
    CHECK(!strcmp(step_ms(&s, T + 22500, a, 1, &q, &lg), "K1ABC PU7FTW -10"), "report repeated: %s", s.last_tx);
    rx_t b[] = { { "PU7FTW K1ABC R-12", -9 } };                         // T+37.5: their R report
    lg = false;
    CHECK(!strcmp(step_ms(&s, T + 37500, b, 1, &q, &lg), "K1ABC PU7FTW RR73"), "RR73: %s", s.last_tx);
    CHECK(lg && !strcmp(q.call, "K1ABC") && q.rst_sent == -10 && q.rst_rcvd == -12 && q.start_ms == T + 30000 && q.end_ms == T + 60000,
          "logged %s %d %d %lld-%lld", q.call, q.rst_sent, q.rst_rcvd, (long long)(q.start_ms - T), (long long)(q.end_ms - T));
    CHECK(!seq_busy(&s), "not busy once logged");
    s.cfg.no_cq = true;
    s.last_cq_ms = 0;
    CHECK(!strcmp(step_ms(&s, T + 67500, NULL, 0, &q, &lg), "") && !strcmp(s.why, "CQ: the other mode's turn or replies"), "no CQ: %s", s.why);
    rx_t z[] = { { "PU7FTW DL1ABC JO62", -7 } };                        // a caller is still answered
    CHECK(!strcmp(step_ms(&s, T + 82500, z, 1, &q, &lg), "DL1ABC PU7FTW -07"), "caller with no CQ: %s", s.last_tx);
    // answering a CQ by hand: theirs at T+67.5 (odd), ours three slots on
    seq_init(&s, &cfg);
    char tx[36];
    CHECK(seq_answer(&s, "ZS6ABC", "KG33", -12, T + 90000, tx) && !strcmp(tx, "ZS6ABC PU7FTW HI22") && s.tx_even, "answer: %s", tx);
    rx_t c[] = { { "PU7FTW ZS6ABC -08", -12 } };                        // T+97.5
    CHECK(!strcmp(step_ms(&s, T + 97500, c, 1, &q, &lg), "ZS6ABC PU7FTW R-12"), "R report: %s", s.last_tx);
}

static void test_calls(void) {
    printf("callsigns a standard message carries\n");
    const char *ok[] = { "EA1SS", "K1ABC", "PU7FTW", "9A1A", "4X1AB", "W1AW/P", "PU7FTW/R", "3B8A", "G4X" };
    const char *bad[] = { "EN35UARL", "JJ94", "ABC", "K1ABCD", "PJ4/K1ABC", "1234", "<K1ABC>", "K1ABC/MM", "AB12CD" };
    for (size_t i = 0; i < sizeof(ok) / sizeof(*ok); i++) CHECK(seq_is_call(ok[i]), "%s is a call", ok[i]);
    for (size_t i = 0; i < sizeof(bad) / sizeof(*bad); i++) CHECK(!seq_is_call(bad[i]), "%s is not", bad[i]);
}

// The receivers' callsign tables, for the tests: PI26SANTA decoded as a callsign, EN35UARL (free text) not.
static bool known(const char *call) { return !strcmp(call, "PI26SANTA") || !strcmp(call, "PJ4/K1ABC"); }

static void test_long_calls(void) {
    printf("long calls: the shape, pounce and run QSOs, free text left alone\n");
    const char *ok[] = { "PI26SANTA", "PJ4/K1ABC", "K1ABCD", "AB12CD", "TM2024PAR" };
    const char *bad[] = { "EA1SS", "JJ94", "RR73", "R-12", "-10", "73", "ABC", "1234", "<...>", "/K1A", "K1ABC/", "ABCDEFGHIJ1X" };
    for (size_t i = 0; i < sizeof(ok) / sizeof(*ok); i++) CHECK(seq_is_long_call(ok[i]), "%s is long", ok[i]);
    for (size_t i = 0; i < sizeof(bad) / sizeof(*bad); i++) CHECK(!seq_is_long_call(bad[i]), "%s is not long", bad[i]);
    seq_set_known(NULL);
    CHECK(!seq_is_any_call("PI26SANTA"), "no hook: standard calls only");
    seq_set_known(known);
    CHECK(seq_is_any_call("PI26SANTA") && !seq_is_any_call("EN35UARL") && seq_is_any_call("EA1SS"), "known");

    seq_t s; seq_qso_t q; bool lg;
    seq_cfg_t cfg = CFG;
    cfg.mode = SEQ_POUNCE;
    seq_init(&s, &cfg);
    // a free-text CQ is not answered, the long call's is (no grid in its CQ)
    rx_t a[] = { { "CQ EN35UARL", 0 }, { "CQ PI26SANTA", -9 } };
    const char *t = step(&s, T0, a, 2, &q, &lg);
    CHECK(!strcmp(t, "PI26SANTA PU7FTW HI22"), "answer: %s", t);
    // their report, my call plain and theirs hashed
    rx_t b[] = { { "PU7FTW <PI26SANTA> -10", -8 } };
    t = step(&s, T0 + 30, b, 1, &q, &lg);
    CHECK(!strcmp(t, "PI26SANTA PU7FTW R-08"), "R report: %s", t);
    // their RR73, mine hashed (the long call's own message type)
    rx_t c[] = { { "<PU7FTW> PI26SANTA RR73", -8 } };
    t = step(&s, T0 + 60, c, 1, &q, &lg);
    CHECK(!strcmp(t, "PI26SANTA PU7FTW 73"), "73: %s", t);
    CHECK(lg && !strcmp(q.call, "PI26SANTA") && q.rst_sent == -8 && q.rst_rcvd == -10 && !q.grid[0], "logged %d %s %d %d '%s'",
          lg, q.call, q.rst_sent, q.rst_rcvd, q.grid);

    // run: a long call answers my CQ with no grid
    seq_init(&s, &CFG);
    CHECK(!strcmp(step(&s, T0 - 15, NULL, 0, &q, &lg), "CQ PU7FTW HI22"), "CQ");
    rx_t d[] = { { "<PU7FTW> PJ4/K1ABC", -12 } };
    t = step(&s, T0 + 15, d, 1, &q, &lg);
    CHECK(!strcmp(t, "PJ4/K1ABC PU7FTW -12") && s.step == STEP_REPORT, "report: %s", t);
    rx_t e[] = { { "PU7FTW <PJ4/K1ABC> R-15", -11 } };
    t = step(&s, T0 + 45, e, 1, &q, &lg);
    CHECK(!strcmp(t, "PJ4/K1ABC PU7FTW RR73") && lg && !strcmp(q.call, "PJ4/K1ABC") && q.rst_rcvd == -15, "RR73: %s", t);
    // free text to me is not a caller
    seq_init(&s, &CFG);
    step(&s, T0 - 15, NULL, 0, &q, &lg);
    rx_t f[] = { { "PU7FTW EN35UARL", -5 } };
    CHECK(!strcmp(step(&s, T0 + 15, f, 1, &q, &lg), "CQ PU7FTW HI22"), "free text: CQ, not a report: %s", s.last_tx);
    // by hand
    seq_init(&s, &cfg);
    char tx[36];
    CHECK(seq_answer(&s, "PI26SANTA", "", -9, (T0 + 15) * 1000, tx) && !strcmp(tx, "PI26SANTA PU7FTW HI22"), "by hand: %s", tx);
    CHECK(!seq_answer(&s, "EN35UARL", "", -9, (T0 + 15) * 1000, tx), "by hand, free text");
    seq_set_known(NULL);
}

int main(void) {
    test_calls();
    test_run_qso();
    test_run_retries();
    test_pounce();
    test_cq_pause();
    test_alternate();
    test_cq_every();
    test_answer_by_hand();
    test_late_reply();
    test_report_first();
    test_dropped_then_carried_on();
    test_ft4();
    test_long_calls();
    printf(failures ? "%d FAILED\n" : "all passed\n", failures);
    return failures ? 1 : 0;
}
