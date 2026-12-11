// Wall-clock time from NTP (doc/plans/standalone-ft8/PLAN.md, "Time").
//
// The bridge has no RTC: after a power-up it has no time until the first
// NTP answer (after a reset it keeps a time that can be seconds off), and its
// crystal drifts between answers. SNTP asks every TIME_SYNC_INTERVAL_S; an
// error over 250 ms sets the clock at once (FT8 allows about +-2 s), a smaller
// one is slewed in (adjtime), so the drift corrections never jump the clock
// and a slot boundary is never skipped or repeated.
//
//   GET  /time   {"synced":bool,"ok":bool,"now_ms":N,"server":"..",
//                 "last_sync_age_s":N|null,"last_offset_ms":N|null,
//                 "last_stepped":bool,"slewing_ms":N,"syncs":N,
//                 "interval_s":N,"max_age_s":N,"utc_offset_min":N}
//     ok: synced within TIME_SYNC_MAX_AGE_S, the condition TX will need.
//   POST /time   {"server":"host or IP"} (saved; "" restores the default),
//                {"utc_offset_min":-180} (saved): local time where the bridge
//                shows times (the LCD); the clock and the API stay UTC.
#pragma once
#include <stdbool.h>
#include <stdint.h>

#define TIME_SYNC_DEFAULT_SERVER "pool.ntp.org"
#define TIME_SYNC_INTERVAL_S     (15 * 60)
/** A clock last synced longer ago than this is not trusted for TX. */
#define TIME_SYNC_MAX_AGE_S      (60 * 60)

typedef struct {
    bool synced;              // at least one sync since boot
    int64_t last_sync_age_s;  // -1 before the first sync
    int32_t last_offset_ms;   // NTP time minus the clock at the last sync
    bool last_stepped;        // the last sync set the clock (too far off to slew)
    int32_t slewing_ms;       // correction still being slewed in
    uint32_t syncs;           // since boot
} time_sync_status_t;

/** Starts SNTP and registers /time. After wifi_net_start(). */
void time_sync_start(void);

void time_sync_get_status(time_sync_status_t *out);

/** Minutes to add to UTC for local time (POST /time), 0 by default. */
int time_sync_utc_offset_min(void);

/** Synced within TIME_SYNC_MAX_AGE_S. */
bool time_sync_ok(void);
