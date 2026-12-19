// The bridge's QSO log (S3): append-only ADIF records in flash, for the
// standalone FT8 station (doc/plans/standalone-ft8/PLAN.md, "ADIF").
//
// Partition "qsolog", 1 MB at 0xC00000 (in partitions_s3.csv; registered at
// run time when the table on the board predates it, since OTA cannot change
// the table). 512-byte slots: magic, length, CRC32, then one ADIF record
// (main/qso_adif.c); never rewritten, so a power cut loses at most the record
// being written. 2048 records. Separate from the web app's QSO log until it is validated.
//
//   GET /ft8/log.adi           the whole log as an ADIF file
//   GET /ft8/log?last=N        {"count":N,"capacity":N,"records":["<CALL:..>..."]},
//                              the newest N (default 50), oldest first
#pragma once
#include <stdbool.h>
#include <stdint.h>

typedef struct {
    char call[12], grid[5];
    int rst_sent, rst_rcvd;
    int64_t start_s, end_s;  // UTC
    uint32_t dial_hz;
    int tx_hz;               // audio
    char station[12], my_grid[5];
} qso_record_t;

void qso_log_start(void);
bool qso_log_append(const qso_record_t *q);
int qso_log_count(void);
