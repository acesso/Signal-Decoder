// The bridge's QSO log (S3): append-only ADIF records in flash, for the
// standalone FT8 station (doc/plans/standalone-ft8/PLAN.md, "ADIF").
//
// Partition "qsolog", 1 MB at 0xC00000 (in partitions_s3.csv; registered at
// run time when the table on the board predates it, since OTA cannot change
// the table). 512-byte slots: magic, length, CRC32, then one ADIF record
// (main/qso_adif.c); never rewritten, so a power cut loses at most the record
// being written. 2048 records. Separate from the web app's QSO log until it is validated.
//
//   GET /ft8/log.adi           the whole log as an ADIF file; ?since=S (UTC s, or "last": the
//                              newest marked export) the records that ended then or later;
//                              &mark=1 makes this export the newest (NVS "adif_last")
//   GET /ft8/log?last=N        {"count":N,"capacity":N,"last_export":S,"new":N,"records":["<CALL:..>..."]},
//                              the newest N (default 50), oldest first; new: ended since last_export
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
    char mode[4];            // "FT8" (also when empty) or "FT4"
} qso_record_t;

void qso_log_start(void);
bool qso_log_append(const qso_record_t *q);
int qso_log_count(void);
/** Voids the newest record of call that began at start_s (UTC), the very newest record left out
 *  when but_newest (the correction, appended first): its magic cleared (flash bits only go to 0: no
 *  erase). False when there is none. */
bool qso_log_void(const char *call, int64_t start_s, bool but_newest);
