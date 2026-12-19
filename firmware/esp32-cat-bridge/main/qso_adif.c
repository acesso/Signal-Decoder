#include "qso_adif.h"

#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

const char *qso_adif_band(uint32_t hz) {
    static const struct { uint32_t lo, hi; const char *band; } B[] = {
        { 1800000, 2000000, "160m" }, { 3500000, 4000000, "80m" }, { 5250000, 5450000, "60m" }, { 7000000, 7300000, "40m" },
        { 10100000, 10150000, "30m" }, { 14000000, 14350000, "20m" }, { 18068000, 18168000, "17m" },
        { 21000000, 21450000, "15m" }, { 24890000, 24990000, "12m" }, { 28000000, 29700000, "10m" },
    };
    for (size_t i = 0; i < sizeof(B) / sizeof(B[0]); i++) if (hz >= B[i].lo && hz <= B[i].hi) return B[i].band;
    return "";
}

typedef struct { char *out; size_t cap, n; int full; } buf_t;

// Appends to b; once something does not fit, b is full and stays so.
static void put(buf_t *b, const char *fmt, ...) {
    if (b->full) return;
    va_list ap;
    va_start(ap, fmt);
    int k = vsnprintf(b->out + b->n, b->cap - b->n, fmt, ap);
    va_end(ap);
    if (k < 0 || (size_t)k >= b->cap - b->n) { b->full = 1; b->out[b->n] = '\0'; return; }
    b->n += (size_t)k;
}

static void field(buf_t *b, const char *name, const char *v) {
    if (v && v[0]) put(b, "<%s:%u>%s ", name, (unsigned)strlen(v), v);
}

int qso_adif_format(const qso_record_t *q, char *out, size_t cap) {
    if (!cap) return -1;
    char d_on[16], t_on[16], d_off[16], t_off[16], freq[24], ss[8], sr[8];
    struct tm tm;
    time_t t = (time_t)q->start_s;
    gmtime_r(&t, &tm);
    strftime(d_on, sizeof(d_on), "%Y%m%d", &tm);
    strftime(t_on, sizeof(t_on), "%H%M%S", &tm);
    t = (time_t)q->end_s;
    gmtime_r(&t, &tm);
    strftime(d_off, sizeof(d_off), "%Y%m%d", &tm);
    strftime(t_off, sizeof(t_off), "%H%M%S", &tm);
    snprintf(freq, sizeof(freq), "%.6f", ((double)q->dial_hz + q->tx_hz) / 1e6);
    snprintf(ss, sizeof(ss), "%+03d", q->rst_sent);
    snprintf(sr, sizeof(sr), "%+03d", q->rst_rcvd);
    buf_t b = { out, cap, 0, 0 };
    out[0] = '\0';
    field(&b, "CALL", q->call);
    field(&b, "GRIDSQUARE", q->grid);
    // ADIF: FT4 is a submode of MFSK; FT8 a mode of its own
    const bool ft4 = !strcmp(q->mode, "FT4");
    field(&b, "MODE", ft4 ? "MFSK" : "FT8");
    if (ft4) field(&b, "SUBMODE", "FT4");
    field(&b, "QSO_DATE", d_on);
    field(&b, "TIME_ON", t_on);
    field(&b, "QSO_DATE_OFF", d_off);
    field(&b, "TIME_OFF", t_off);
    field(&b, "BAND", qso_adif_band(q->dial_hz));
    field(&b, "FREQ", freq);
    field(&b, "RST_SENT", ss);
    field(&b, "RST_RCVD", sr);
    field(&b, "STATION_CALLSIGN", q->station);
    field(&b, "OPERATOR", q->station);
    field(&b, "MY_GRIDSQUARE", q->my_grid);
    field(&b, "COMMENT", "bridge standalone");
    put(&b, "<EOR>");
    return b.full ? -1 : (int)b.n;
}
