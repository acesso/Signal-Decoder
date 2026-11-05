#include "band_sched.h"

#include <math.h>
#include <string.h>

#define DEG (M_PI / 180.0)

bool grid_to_latlon(const char *g, double *lat, double *lon) {
    size_t n = strlen(g);
    if (n != 4 && n != 6) return false;
    char a = g[0] & ~0x20, b = g[1] & ~0x20;
    if (a < 'A' || a > 'R' || b < 'A' || b > 'R' || g[2] < '0' || g[2] > '9' || g[3] < '0' || g[3] > '9') return false;
    double lo = -180 + (a - 'A') * 20 + (g[2] - '0') * 2;
    double la = -90 + (b - 'A') * 10 + (g[3] - '0') * 1;
    if (n == 6) {
        char c = g[4] | 0x20, d = g[5] | 0x20;
        if (c < 'a' || c > 'x' || d < 'a' || d > 'x') return false;
        *lon = lo + (c - 'a') * (2.0 / 24) + 1.0 / 24;
        *lat = la + (d - 'a') * (1.0 / 24) + 0.5 / 24;
    } else {
        *lon = lo + 1;
        *lat = la + 0.5;
    }
    return true;
}

// NOAA's solar position for a fractional day of the year: the equation of
// time (minutes) and the declination (radians).
static void solar(int doy, double hour, double *eqtime, double *decl) {
    double g = 2 * M_PI / 365 * (doy - 1 + (hour - 12) / 24);
    *eqtime = 229.18 * (0.000075 + 0.001868 * cos(g) - 0.032077 * sin(g) - 0.014615 * cos(2 * g) - 0.040849 * sin(2 * g));
    *decl = 0.006918 - 0.399912 * cos(g) + 0.070257 * sin(g) - 0.006758 * cos(2 * g) + 0.000907 * sin(2 * g) -
            0.002697 * cos(3 * g) + 0.00148 * sin(3 * g);
}

bool sun_times(double lat, double lon, int64_t t, int64_t *rise, int64_t *set) {
    int64_t day0 = t - ((t % 86400) + 86400) % 86400;  // 00:00 UTC
    // Day of the year, from the civil date (days since 1970-01-01).
    int64_t days = day0 / 86400;
    int64_t z = days + 719468, era = (z >= 0 ? z : z - 146096) / 146097;
    unsigned doe = (unsigned)(z - era * 146097);
    unsigned yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    int y = (int)(yoe + era * 400);
    unsigned doy_mar = doe - (365 * yoe + yoe / 4 - yoe / 100);  // from March 1st
    unsigned mp = (5 * doy_mar + 2) / 153, m = mp < 10 ? mp + 3 : mp - 9;
    if (m <= 2) y++;
    bool leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    int doy = (int)(m <= 2 ? doy_mar - 305 : doy_mar + 59 + leap) + 1;

    double eqtime, decl;
    solar(doy, 12, &eqtime, &decl);
    double c = cos(90.833 * DEG) / (cos(lat * DEG) * cos(decl)) - tan(lat * DEG) * tan(decl);
    if (c < -1 || c > 1) return false;
    double ha = acos(c) / DEG;  // degrees
    double rise_min = 720 - 4 * (lon + ha) - eqtime;
    double set_min = 720 - 4 * (lon - ha) - eqtime;
    *rise = day0 + (int64_t)lround(rise_min * 60);
    *set = day0 + (int64_t)lround(set_min * 60);
    return true;
}

bool band_span(double lat, double lon, int64_t t, int after_min, int before_min, band_span_t *out) {
    // The day spans of yesterday, today and tomorrow (UTC days): a sunset can
    // fall after 00:00 UTC (the west of the Americas), so t may sit in the
    // span that began on the previous UTC day.
    int64_t from[3], until[3];
    for (int k = 0; k < 3; k++) {
        int64_t rise, set;
        if (!sun_times(lat, lon, t + (k - 1) * 86400LL, &rise, &set)) return false;
        if (set < rise) set += 86400;
        from[k] = rise + after_min * 60;
        until[k] = set - before_min * 60;
    }
    for (int k = 0; k < 3; k++) {
        if (t >= from[k] && t < until[k]) {
            *out = (band_span_t){ from[k], until[k], true, until[k] };
            return true;
        }
    }
    for (int k = 0; k < 3; k++) {
        if (from[k] > t) {
            *out = (band_span_t){ from[k], until[k], false, from[k] };
            return true;
        }
    }
    return false;
}
