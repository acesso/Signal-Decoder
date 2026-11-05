// The band schedule of the standalone FT8 station: phase 4 of
// doc/plans/standalone-ft8/PLAN.md. Pure logic, no ESP-IDF (tested on the
// host, test/band_sched_test.c): the day band from sunrise + `after_min` to
// sunset - `before_min` at the station's grid, the night band otherwise.
#pragma once
#include <stdbool.h>
#include <stdint.h>

/** The centre of a 4- or 6-character Maidenhead locator; false if malformed. */
bool grid_to_latlon(const char *grid, double *lat, double *lon);

/** Sunrise and sunset (UTC, Unix seconds) on the UTC day containing t, for the
 *  standard -0.833 degree altitude (NOAA's formulas). false at polar day/night. */
bool sun_times(double lat, double lon, int64_t t, int64_t *rise, int64_t *set);

typedef struct {
    int64_t day_from, day_until;  // today's day-band span (UTC seconds)
    bool day;                     // t inside it
    int64_t next_switch;          // the next edge after t
} band_span_t;

/** Today's day-band span at lat/lon, and where t falls; false at polar day/night. */
bool band_span(double lat, double lon, int64_t t, int after_min, int before_min, band_span_t *out);
