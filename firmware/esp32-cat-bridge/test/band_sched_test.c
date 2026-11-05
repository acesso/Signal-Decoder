// Host tests for the band schedule (main/band_sched.c). Run: test/run.sh
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

#include "../main/band_sched.h"

static int failures;
#define CHECK(cond, ...) do { if (!(cond)) { failures++; printf("  FAIL %s:%d: ", __FILE__, __LINE__); printf(__VA_ARGS__); printf("\n"); } } while (0)

static int64_t utc(int y, int mo, int d, int h, int mi) {
    struct tm tm = { .tm_year = y - 1900, .tm_mon = mo - 1, .tm_mday = d, .tm_hour = h, .tm_min = mi };
    return (int64_t)timegm(&tm);
}

static int minutes_of_day(int64_t t) { return (int)(((t % 86400) + 86400) % 86400 / 60); }

int main(void) {
    double lat, lon;
    printf("grid to position\n");
    CHECK(grid_to_latlon("HI22", &lat, &lon) && lat == -7.5 && lon == -35, "HI22: %f %f", lat, lon);
    CHECK(grid_to_latlon("FN31pr", &lat, &lon) && lat > 41.7 && lat < 41.8 && lon > -72.8 && lon < -72.6, "FN31pr: %f %f", lat, lon);
    CHECK(!grid_to_latlon("ZZ99", &lat, &lon) && !grid_to_latlon("HI2", &lat, &lon), "malformed");

    printf("sunrise and sunset\n");
    // HI22's centre (7.5 S, 35 W) on 2026-11-04: as Joao Pessoa, just inside the
    // square, sees it: sunrise ~04:56 local (07:56 UTC), sunset ~17:19 (20:19 UTC).
    int64_t rise, set;
    grid_to_latlon("HI22", &lat, &lon);
    CHECK(sun_times(lat, lon, utc(2026, 11, 4, 12, 0), &rise, &set), "computed");
    int r = minutes_of_day(rise), s = minutes_of_day(set);
    CHECK(abs(r - (7 * 60 + 56)) <= 8, "HI22 sunrise %02d:%02d UTC", r / 60, r % 60);
    CHECK(abs(s - (20 * 60 + 19)) <= 8, "HI22 sunset %02d:%02d UTC", s / 60, s % 60);
    // Greenwich on the June solstice: ~03:43 and ~20:21 UTC.
    sun_times(51.48, 0, utc(2026, 6, 21, 12, 0), &rise, &set);
    r = minutes_of_day(rise); s = minutes_of_day(set);
    CHECK(abs(r - (3 * 60 + 43)) <= 6 && abs(s - (20 * 60 + 21)) <= 6, "Greenwich %02d:%02d %02d:%02d", r / 60, r % 60, s / 60, s % 60);
    CHECK(!sun_times(78, 15, utc(2026, 6, 21, 12, 0), &rise, &set), "polar day");

    printf("day and night bands at HI22 (1 h after sunrise, 1 h before sunset)\n");
    band_span_t b;
    CHECK(band_span(lat, lon, utc(2026, 11, 4, 12, 0), 60, 60, &b) && b.day, "midday is day");
    CHECK(band_span(lat, lon, utc(2026, 11, 4, 8, 50), 60, 60, &b) && !b.day && minutes_of_day(b.next_switch) == minutes_of_day(b.day_from),
          "just after sunrise: still night, switching at %d", minutes_of_day(b.next_switch));
    CHECK(band_span(lat, lon, utc(2026, 11, 4, 19, 45), 60, 60, &b) && !b.day, "within an hour of sunset: night");
    CHECK(band_span(lat, lon, utc(2026, 11, 4, 23, 0), 60, 60, &b) && !b.day && b.next_switch > utc(2026, 11, 5, 8, 0) &&
          b.next_switch < utc(2026, 11, 5, 10, 0), "night: the next switch is tomorrow morning");
    // Far west, where the sunset falls after 00:00 UTC: Honolulu (BL11) at 02:00 UTC is still its afternoon.
    grid_to_latlon("BL11", &lat, &lon);
    CHECK(band_span(lat, lon, utc(2026, 11, 5, 2, 0), 60, 60, &b) && b.day, "BL11 afternoon across 00:00 UTC is day");

    printf(failures ? "%d FAILED\n" : "all passed\n", failures);
    return failures ? 1 : 0;
}
