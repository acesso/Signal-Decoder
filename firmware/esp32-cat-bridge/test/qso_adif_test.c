// Host test for main/qso_adif.c: a QSO record fits the log's slot, and a buffer too small is refused
// without a byte written past it. Build and run: test/run.sh
#include <stdio.h>
#include <string.h>

#include "../main/qso_adif.h"

#define SLOT_DATA 500  // main/qso_log.c's DATA_MAX (512-byte slots)

static int fails;
#define CHECK(c) do { if (!(c)) { printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #c); fails++; } } while (0)

int main(void) {
    // the longest a standard FT8 QSO gets: an 11-character call, every field filled
    qso_record_t q = { .call = "VK2ABC/QRP", .grid = "QF56", .rst_sent = -24, .rst_rcvd = -30,
                       .start_s = 1797646980, .end_s = 1797647070, .dial_hz = 28074000, .tx_hz = 2999,
                       .station = "PU7FTW/P", .my_grid = "HI22" };
    strcpy(q.call, "LA8ENA");
    strcpy(q.grid, "JO48");
    q.rst_sent = -12; q.rst_rcvd = -15; q.dial_hz = 7074000; q.tx_hz = 1500;
    char out[SLOT_DATA];
    int n = qso_adif_format(&q, out, sizeof(out));
    printf("record (%d bytes): %s\n", n, out);
    CHECK(n > 244);                                  // the old 256-byte slots could not hold one
    CHECK(n > 0 && n < SLOT_DATA);
    CHECK(strstr(out, "<CALL:6>LA8ENA ") == out);
    CHECK(strstr(out, "<BAND:3>40m "));
    CHECK(strstr(out, "<FREQ:8>7.075500 "));
    CHECK(strstr(out, "<RST_SENT:3>-12 ") && strstr(out, "<RST_RCVD:3>-15 "));
    CHECK(!strcmp(out + n - 5, "<EOR>"));

    strcpy(q.call, "VK2ABC/QRP"); strcpy(q.station, "PU7FTW/QRP");
    n = qso_adif_format(&q, out, sizeof(out));
    CHECK(n > 0 && n < SLOT_DATA);

    // too small: refused, the guard bytes after it untouched
    char small[260];
    memset(small, 'G', sizeof(small));
    CHECK(qso_adif_format(&q, small, 244) == -1);
    for (int i = 244; i < 260; i++) CHECK(small[i] == 'G');
    CHECK(strlen(small) < 244);
    CHECK(qso_adif_format(&q, small, 0) == -1);

    strcpy(q.mode, "FT4");
    n = qso_adif_format(&q, out, sizeof(out));
    CHECK(n > 0 && n < SLOT_DATA && strstr(out, "<MODE:4>MFSK <SUBMODE:3>FT4 "));
    CHECK(!strcmp(qso_adif_band(21074000), "15m") && !strcmp(qso_adif_band(50313000), ""));
    printf(fails ? "qso_adif_test: %d failed\n" : "qso_adif_test: all passed\n", fails);
    return fails != 0;
}
