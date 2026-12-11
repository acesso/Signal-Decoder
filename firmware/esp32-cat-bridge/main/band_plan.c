// The band plan (band_plan.h): IARU Region 2 HF segments, simplified, then the
// international broadcast bands. Frequencies in kHz.
#include "band_plan.h"

#include <stddef.h>

typedef struct { uint32_t lo, hi; const char *band; bp_use_t use; } seg_t;

static const seg_t SEGS[] = {
    { 1800, 1810, "160 m", BP_DATA },   { 1810, 1840, "160 m", BP_CW },      { 1840, 1850, "160 m", BP_DATA },
    { 1850, 2000, "160 m", BP_ALL },
    { 3500, 3570, "80 m", BP_CW },      { 3570, 3600, "80 m", BP_DATA },     { 3600, 4000, "80 m", BP_ALL },
    { 7000, 7040, "40 m", BP_CW },      { 7040, 7060, "40 m", BP_DATA },     { 7060, 7300, "40 m", BP_ALL },
    { 10100, 10130, "30 m", BP_CW },    { 10130, 10150, "30 m", BP_DATA },
    { 14000, 14070, "20 m", BP_CW },    { 14070, 14099, "20 m", BP_DATA },   { 14099, 14101, "20 m", BP_BEACON },
    { 14101, 14112, "20 m", BP_DATA },  { 14112, 14350, "20 m", BP_ALL },
    { 18068, 18095, "17 m", BP_CW },    { 18095, 18109, "17 m", BP_DATA },   { 18109, 18111, "17 m", BP_BEACON },
    { 18111, 18168, "17 m", BP_ALL },
    { 21000, 21070, "15 m", BP_CW },    { 21070, 21149, "15 m", BP_DATA },   { 21149, 21151, "15 m", BP_BEACON },
    { 21151, 21450, "15 m", BP_ALL },
    { 24890, 24915, "12 m", BP_CW },    { 24915, 24929, "12 m", BP_DATA },   { 24929, 24931, "12 m", BP_BEACON },
    { 24931, 24990, "12 m", BP_ALL },
    { 28000, 28070, "10 m", BP_CW },    { 28070, 28190, "10 m", BP_DATA },   { 28190, 28300, "10 m", BP_BEACON },
    { 28300, 29700, "10 m", BP_ALL },
    // broadcasting (AM), where the amateur bands above do not cover it
    { 2300, 2495, "120 m (broadcast)", BP_BCAST },   { 3200, 3400, "90 m (broadcast)", BP_BCAST },
    { 4750, 5060, "60 m (broadcast)", BP_BCAST },    { 5900, 6200, "49 m (broadcast)", BP_BCAST },
    { 7300, 7450, "41 m (broadcast)", BP_BCAST },    { 9400, 9900, "31 m (broadcast)", BP_BCAST },
    { 11600, 12100, "25 m (broadcast)", BP_BCAST },  { 13570, 13870, "22 m (broadcast)", BP_BCAST },
    { 15100, 15800, "19 m (broadcast)", BP_BCAST },  { 17480, 17900, "16 m (broadcast)", BP_BCAST },
    { 18900, 19020, "15 m (broadcast)", BP_BCAST },  { 21450, 21850, "13 m (broadcast)", BP_BCAST },
    { 25670, 26100, "11 m (broadcast)", BP_BCAST },
};

// digital modes' dial frequencies (Hz); their signals sit 0-3 kHz above (USB audio)
typedef struct { uint32_t dial; const char *mode; } win_t;
static const win_t WINS[] = {
    { 1840000, "FT8" },  { 3573000, "FT8" },  { 7074000, "FT8" },  { 10136000, "FT8" }, { 14074000, "FT8" },
    { 18100000, "FT8" }, { 21074000, "FT8" }, { 24915000, "FT8" }, { 28074000, "FT8" },
    { 3575000, "FT4" },  { 7047500, "FT4" },  { 10140000, "FT4" }, { 14080000, "FT4" }, { 18104000, "FT4" },
    { 21140000, "FT4" }, { 24919000, "FT4" }, { 28180000, "FT4" },
    { 1836600, "WSPR" }, { 3568600, "WSPR" }, { 7038600, "WSPR" }, { 10138700, "WSPR" }, { 14095600, "WSPR" },
    { 18104600, "WSPR" }, { 21094600, "WSPR" }, { 24924600, "WSPR" }, { 28124600, "WSPR" },
    { 3578000, "JS8" },  { 7078000, "JS8" },  { 10130000, "JS8" }, { 14078000, "JS8" }, { 18104000, "JS8" },
    { 21078000, "JS8" }, { 28078000, "JS8" },
};

bp_info_t band_plan_at(uint32_t rf_hz) {
    bp_info_t r = { "", BP_NONE, NULL, 0 };
    uint32_t khz = rf_hz / 1000;
    for (size_t i = 0; i < sizeof SEGS / sizeof SEGS[0]; i++)
        if (khz >= SEGS[i].lo && khz < SEGS[i].hi) { r.band = SEGS[i].band; r.use = SEGS[i].use; break; }
    for (size_t i = 0; i < sizeof WINS / sizeof WINS[0]; i++) {
        bool wspr = WINS[i].mode[0] == 'W';
        uint32_t lo = WINS[i].dial + (wspr ? 1400 : 0), hi = WINS[i].dial + (wspr ? 1600 : 3000);
        if (rf_hz >= lo && rf_hz <= hi) { r.window = WINS[i].mode; r.win_dial = WINS[i].dial; break; }
    }
    return r;
}

const char *band_plan_use_name(bp_use_t u) {
    switch (u) {
    case BP_CW: return "CW";
    case BP_DATA: return "data";
    case BP_BEACON: return "beacons";
    case BP_ALL: return "all modes";
    case BP_BCAST: return "broadcast";
    default: return "";
    }
}

bool band_plan_phone(uint32_t rf_hz) {
    bp_use_t u = band_plan_at(rf_hz).use;
    return u == BP_ALL || u == BP_BCAST;
}
