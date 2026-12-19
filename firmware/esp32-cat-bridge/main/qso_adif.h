// One QSO as an ADIF record (main/qso_log.c's slot payload), pure logic with
// host tests (test/qso_adif_test.c).
#pragma once
#include <stddef.h>

#include "qso_log.h"

// The record without the ADIF header, NUL-terminated in out: its length, or
// -1 when it does not fit in cap bytes (nothing past out[cap - 1] is written).
int qso_adif_format(const qso_record_t *q, char *out, size_t cap);

// The ADIF band of a dial frequency ("40m"), "" outside the HF bands.
const char *qso_adif_band(uint32_t hz);
