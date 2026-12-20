// The station display's views and the Dock's keys (fpga_view.h).
#include "esp_attr.h"
#include "task_util.h"
#include "fpga_view.h"

#include <inttypes.h>
#include <math.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <time.h>

#include "bridge_settings.h"
#include "bridge_state.h"
#include "cat_bridge.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "fpga_ft8.h"
#include "fpga_link.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "ft8_auto.h"
#include "ft8_rx.h"
#include "ft8_tx.h"
#include "status_display.h"
#include "time_sync.h"
#include "wifi_net.h"
#include "ws_server.h"
#include "json_flag.h"

static const char *TAG = "fpga_view";

// FPGA registers (doc/plans/bridge-v3/DESIGN.md)
#define R_STATUS   0x08
#define R_KEYS     0x3C   // keys held, key presses, TXT_PTR (2), the waterfall's 0x40-0x4C, TXT_TOP, TXT_BOT
#define R_TXT_PTR  0x3E
#define R_WF_ZOOM  0x41
#define R_WF_AVG   0x42
#define R_WF_CTRL  0x40   // bit 2 manual floor
#define R_WF_GAIN  0x43
#define R_WF_FLOOR 0x44   // the manual floor; 0x46-0x47 the FPGA's own estimate (L units, 0.376 dB)
#define R_WF_NCO   0x48
#define R_TXT_TOP  0x4D
#define R_PORT     0x60
#define KEYS_LEN   (0x4E - R_KEYS + 1)
#define GLYPH_BASE 0x800  // TXT_PTR of glyph 128's first word (4 words a glyph, 3 used)

#define FS_HZ      96000.0
#define EDGE_HZ    40000  // the I/Q band used: +-40 kHz around the VFO (the converter rolls off past it)
#define TXT_WORDS  1920   // 40 x 48 or 30 x 64
#define CHUNK      31     // cells a transaction (62 bytes: the link's most)

// the text plane in each orientation (tft_view.v); the waterfall's pixels x0 .. x0 + npx - 1
// (portrait: x 0..239 show bins 8..247; landscape: x 64..319 show bins 0..255)
typedef struct { uint8_t rows, cols, stride; uint16_t x0, npx; } geo_t;
static const geo_t G_PORT = { 40, 40, 48, 0, 240 }, G_LAND = { 30, 53, 64, 64, 256 };

enum { C_BLACK, C_WHITE, C_GREY, C_DGREY, C_RED, C_GREEN, C_BLUE, C_YELLOW,
       C_CYAN, C_MAGENTA, C_ORANGE, C_NAVY, C_DGREEN, C_DRED, C_SKY, C_PURPLE };

// the S3's glyphs (codes 128..255): fixed ones, then the rulers' (made each frame)
enum { G_H = 0x80, G_V, G_TL, G_TR, G_BL, G_BR, G_LT, G_RT, G_TT, G_BT, G_X, G_BASE, G_H2, G_DOT, G_RIGHT, G_LEFT,
       G_DYN };
#define N_GLYPH 128

enum { V_MAIN, V_WF, V_DECODES, V_STATUS, V_BAND, V_N };
static const char *const VIEW_NAMES[V_N] = { "main", "waterfall", "decodes", "status", "band" };
// text rows above and below the waterfall, or text only; landscape
static const struct { uint8_t top, bot; bool off, land; } LAYOUT[V_N] = {
    [V_MAIN] = { 6, 12, false, false }, [V_WF] = { 6, 2, false, false },
    [V_DECODES] = { 0, 0, true, false }, [V_STATUS] = { 0, 0, true, false },
    [V_BAND] = { 5, 1, false, true },
};
// contrast presets (S1 held steps through them): the colour gain (the dB range across the
// palette) and the black level lifted above the noise floor the FPGA tracks; the last ones
// push a crowded, noisy band's noise to black
static const struct { uint8_t gain; int8_t floor_db; } CONTRAST[] = {
    { 32, 0 }, { 48, 3 }, { 64, 6 }, { 64, 9 }, { 64, 12 }, { 24, 0 }, { 16, 0 },
};
#define N_CONTRAST ((int)(sizeof(CONTRAST) / sizeof(CONTRAST[0])))
#define FT8_ZOOM_MIN 2
#define BAND_ZOOM_MIN 0
#define ZOOM_MAX 6

// the choices (saved)
static int s_view = V_MAIN, s_gain = 32, s_floor_db = 0;   // floor_db: the black level above the noise floor
static int s_ft8_zoom = 5, s_ft8_pan = 1500;     // the FT8 views: the centre, audio Hz above the dial
static int s_band_zoom = 0, s_band_ofs = 0;      // the band view: the centre, Hz from the VFO
static SemaphoreHandle_t s_lock;                 // the choices, the VFO move and the decode log
static atomic_int s_http_keys;                   // presses from POST /fpga-view: bit k a key, bit 4 + k held

// the FPGA
static atomic_bool s_active;
static bool s_need_setup = true;
static uint8_t s_keys_held, s_key_counts;
static bool s_counts_known;
#define LONG_US   600000                // held this long: the key's other function
#define REPEAT_US 400000                // and again this often while held (S2, S3)
static struct { bool down, longd; int64_t since, next; } s_key[3];
static uint32_t s_presses[4], s_setups, s_rows_sent, s_glyphs_sent, s_errors;

// moving the VFO from the band view
static uint32_t s_home_vfo;                      // the VFO before the band view moved it (0: not moved)
static uint32_t s_retune_vfo;                    // asked for, not yet read back
static int s_retune_ofs;
static int64_t s_retune_until;
static char s_note[32];                          // why the VFO did not move, shown a few seconds
static int64_t s_note_until;

// the text: drawn into s_draw each frame; s_txt is what the FPGA has, the rows that differ go
static uint16_t *s_draw, *s_txt;                 // TXT_WORDS each, PSRAM
static const geo_t *s_geo = &G_PORT;
static uint64_t s_dirty = ~0ULL;
EXT_RAM_BSS_ATTR static uint8_t s_glyph[N_GLYPH][6], s_glyph_want[N_GLYPH][6];   // PSRAM: internal RAM is Wi-Fi's
static uint64_t s_gdirty[2] = { ~0ULL, ~0ULL };
static int s_gnext;                              // the next free ruler glyph this frame

// the decodes
#define LOG_N 96
typedef struct { int64_t utc_s; char text[27]; int16_t snr, hz; float dt; bool late, tx; } line_t;
static line_t *s_log;
static int s_log_n, s_log_head;        // entries, and the slot of the next one
static int s_last_n, s_last_late;      // the newest window's decodes, and the deep decoder's of it
static int64_t s_last_utc;
static char s_call[12];

static int64_t now_utc_s(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return tv.tv_sec;
}

static double bin_hz(int zoom) { return FS_HZ / (1 << zoom) / 256; }
static int range_db(int gain) { return (int)lroundf(256.0f * 16 / gain * 0.376f); }
static uint8_t s_ver_min;
// ~12 rows a second at every zoom: wf_core (to 0.12) made 375 / 2^zoom FFTs a second; from 0.13
// the rows come from the full-span monitor's 46.9 spectra a second, whatever the zoom
static int avg_log(int zoom) { return s_ver_min >= 13 ? 2 : zoom < 5 ? 5 - zoom : 0; }
// the waterfall's centre, Hz from the VFO (the I/Q's zero)
static int view_ofs(int view, int ft8_pan, int band_ofs) {
    return view == V_BAND ? band_ofs : fpga_ft8_dial_offset_hz() + ft8_pan;
}
static int view_zoom(int view, int fz, int bz) { return view == V_BAND ? bz : fz; }
// the farthest the centre may be from the VFO at this zoom, the whole picture inside +-EDGE_HZ
static int ofs_limit(int zoom) {
    int lim = EDGE_HZ - (int)(bin_hz(zoom) * 128);
    return lim > 0 ? lim : 0;
}

// ── the decodes, from the receiver ────────────────────────────────────────

static void on_window(const ft8_rx_window_t *w) {
    if (!s_log) return;
    int n = w->n < FT8_RX_CB_MSGS ? w->n : FT8_RX_CB_MSGS;
    if (w->loop && n > 1) n = 1;       // the TX loop: the bridge's own message
    xSemaphoreTake(s_lock, portMAX_DELAY);
    for (int i = 0; i < n; i++) {
        line_t *l = &s_log[s_log_head];
        l->utc_s = w->utc_s;
        strlcpy(l->text, w->msgs[i].text, sizeof(l->text));
        l->snr = (int16_t)w->msgs[i].snr;
        l->hz = (int16_t)lroundf(w->msgs[i].hz);
        l->dt = w->msgs[i].dt;
        l->late = w->late;
        l->tx = w->loop;
        s_log_head = (s_log_head + 1) % LOG_N;
        if (s_log_n < LOG_N) s_log_n++;
    }
    if (!w->loop) {
        if (w->late) {
            if (w->utc_s == s_last_utc) s_last_late = n;
        } else {
            s_last_utc = w->utc_s;
            s_last_n = n;
            s_last_late = 0;
        }
    }
    xSemaphoreGive(s_lock);
}

// the call as a word of the message
static bool has_call(const char *text, const char *call) {
    size_t n = strlen(call);
    if (!n) return false;
    for (const char *p = text; (p = strstr(p, call)); p += n)
        if ((p == text || p[-1] == ' ') && (p[n] == 0 || p[n] == ' ')) return true;
    return false;
}
// to me: my call first (the receiver's place)
static bool to_me(const char *text) {
    size_t n = strlen(s_call);
    return n && !strncmp(text, s_call, n) && text[n] == ' ';
}

// ── the text ───────────────────────────────────────────────────────────────

static void cell(int r, int c, uint16_t v) {
    if (r < 0 || r >= s_geo->rows || c < 0 || c >= s_geo->stride) return;
    s_draw[r * s_geo->stride + c] = v;
}

static uint16_t mk(uint8_t fg, uint8_t bg, uint8_t ch) { return (uint16_t)((fg & 15) << 12 | (bg & 15) << 8 | ch); }

// cells c0..c1 of row r: s, then spaces
static void span(int r, int c0, int c1, uint8_t fg, uint8_t bg, const char *s) {
    for (int c = c0; c <= c1; c++) cell(r, c, mk(fg, bg, *s ? (uint8_t)*s++ : ' '));
}
// a whole row; attr bit 0 double size, bit 1 its lower half
static void row(int r, uint8_t fg, uint8_t bg, const char *s, uint8_t attr) {
    span(r, 0, s_geo->cols - 1, fg, bg, s);
    cell(r, s_geo->stride - 1, attr);
}
static void row_blank(int r) { row(r, C_WHITE, C_BLACK, "", 0); }
// s from cell c; returns the cell after it
static int put(int r, int c, uint8_t fg, uint8_t bg, const char *s) {
    for (; *s; c++, s++) cell(r, c, mk(fg, bg, (uint8_t)*s));
    return c;
}
static void fill(int r, int c0, int c1, uint8_t fg, uint8_t bg, uint8_t ch) {
    for (int c = c0; c <= c1; c++) cell(r, c, mk(fg, bg, ch));
}
// a rule across row r, with s on it from cell 3 (s may be empty)
static void rule(int r, uint8_t fg, uint8_t tfg, const char *s) {
    row(r, fg, C_BLACK, "", 0);
    fill(r, 0, s_geo->cols - 1, fg, C_BLACK, G_H);
    if (*s) {
        cell(r, 2, mk(fg, C_BLACK, ' '));
        int c = put(r, 3, tfg, C_BLACK, s);
        cell(r, c, mk(fg, C_BLACK, ' '));
    }
}

// a frequency (or a span) in Hz, grouped in threes with dots: 7.074.000, 21.074.500, 96.000
static void fmt_hz(char *out, size_t cap, uint32_t hz) {
    if (hz >= 1000000) snprintf(out, cap, "%" PRIu32 ".%03" PRIu32 ".%03" PRIu32, hz / 1000000, hz / 1000 % 1000, hz % 1000);
    else if (hz >= 1000) snprintf(out, cap, "%" PRIu32 ".%03" PRIu32, hz / 1000, hz % 1000);
    else snprintf(out, cap, "%" PRIu32, hz);
}

// ── the glyphs: 6 columns of 8 pixels, bit 0 the top one ────────────────────

// ── callsign colours (design 0.12): each text row has two colours of its own, palette codes
// 14 and 15; by default the fixed sky and purple those codes stand for, in decode rows the
// colours the web app gives the row's callsigns (src/lib/ft/callsignColor.ts, the same hash)

#define C_ROW_A C_SKY                   // palette code 14: the row's colour A
#define C_ROW_B C_PURPLE                // code 15: B
#define RGB_SKY    0x5D1C
#define RGB_PURPLE 0x780F
static uint16_t s_rowc[64][2], s_rowc_sent[64][2];
static uint64_t s_rowc_dirty = ~0ULL;

// callsignColor(): FNV-1a with MurmurHash3's finisher over the upper-cased call; 40 hue steps
// less 50-92 degrees (35), saturation 68/83/98 %, lightness 60/69/78 %; here as RGB565
static uint16_t call_rgb565(const char *call, int n) {
    uint32_t h = 0x811c9dc5u;
    for (int i = 0; i < n; i++) {
        char c = call[i];
        if (c >= 'a' && c <= 'z') c = (char)(c - 32);
        h ^= (uint8_t)c;
        h *= 0x01000193u;
    }
    h ^= h >> 16; h *= 0x85ebca6bu; h ^= h >> 13; h *= 0xc2b2ae35u; h ^= h >> 16;
    static int hues[40], nh;
    if (!nh) for (int i = 0; i < 40; i++) { int d = (int)lroundf(i * 9.0f); if (d < 50 || d > 92) hues[nh++] = d; }
    float H = (float)hues[(h >> 16) % (uint32_t)nh];
    float S = (68 + ((h >> 8) % 3) * 15) / 100.0f, L = (60 + (h % 3) * 9) / 100.0f;
    float C = (1 - fabsf(2 * L - 1)) * S, X = C * (1 - fabsf(fmodf(H / 60, 2) - 1)), m = L - C / 2;
    float r, g, b;
    if (H < 60) { r = C; g = X; b = 0; } else if (H < 120) { r = X; g = C; b = 0; } else if (H < 180) { r = 0; g = C; b = X; }
    else if (H < 240) { r = 0; g = X; b = C; } else if (H < 300) { r = X; g = 0; b = C; } else { r = C; g = 0; b = X; }
    int R = (int)lroundf((r + m) * 255), G = (int)lroundf((g + m) * 255), B = (int)lroundf((b + m) * 255);
    return (uint16_t)((R >> 3) << 11 | (G >> 2) << 5 | (B >> 3));
}

// a token of an FT8 message that is a callsign: letters and a digit, not a grid or a report
static bool is_call(const char *t, int n) {
    if (n < 3 || n > 11) return false;
    if (t[0] == '<') return false;                                   // a hashed call
    bool dig = false, alpha = false;
    for (int i = 0; i < n; i++) {
        char c = t[i];
        if (c >= '0' && c <= '9') dig = true;
        else if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')) alpha = true;
        else if (c != '/') return false;
    }
    if (!dig || !alpha) return false;
    if (n == 4 && t[0] >= 'A' && t[0] <= 'R' && t[1] >= 'A' && t[1] <= 'R' && t[2] >= '0' && t[2] <= '9' && t[3] >= '0' && t[3] <= '9')
        return false;                                                // a grid
    if (!strncmp(t, "RR73", 4)) return false;
    return true;
}

// row r's message text from cell c0: its first two callsigns in the row's colours A and B
static void colour_calls(int r, int c0, const char *text, uint8_t bg) {
    int which = 0;
    for (const char *p = text; *p && which < 2;) {
        while (*p == ' ') p++;
        const char *t = p;
        while (*p && *p != ' ') p++;
        int n = (int)(p - t);
        if (n && is_call(t, n)) {
            s_rowc[r][which] = call_rgb565(t, n);
            for (int i = 0; i < n; i++) cell(r, c0 + (int)(t - text) + i, mk(which ? C_ROW_B : C_ROW_A, bg, (uint8_t)t[i]));
            which++;
        }
    }
}

static bool rowc_flush(void) {
    for (int r = 0; r < 64; r++) {
        if (!(s_rowc_dirty & (1ULL << r)) && s_rowc[r][0] == s_rowc_sent[r][0] && s_rowc[r][1] == s_rowc_sent[r][1]) continue;
        int a = 0xA00 + r * 2;
        uint8_t p[2] = { (uint8_t)(a >> 8), (uint8_t)a };
        uint8_t d[4] = { (uint8_t)(s_rowc[r][0] >> 8), (uint8_t)s_rowc[r][0], (uint8_t)(s_rowc[r][1] >> 8), (uint8_t)s_rowc[r][1] };
        if (fpga_link_write(R_TXT_PTR, p, 2) != ESP_OK || fpga_link_write(R_PORT, d, 4) != ESP_OK) return false;
        s_rowc_sent[r][0] = s_rowc[r][0]; s_rowc_sent[r][1] = s_rowc[r][1];
        s_rowc_dirty &= ~(1ULL << r);
    }
    return true;
}

static void glyphs_fixed(void) {
    for (int r = 0; r < 64; r++) { s_rowc[r][0] = RGB_SKY; s_rowc[r][1] = RGB_PURPLE; }   // and the rows' defaults
    static const uint8_t F[16][6] = {
        [G_H - 128] = { 8, 8, 8, 8, 8, 8 },            [G_V - 128] = { 0, 0, 255, 0, 0, 0 },
        [G_TL - 128] = { 0, 0, 0xF8, 8, 8, 8 },        [G_TR - 128] = { 8, 8, 0xF8, 0, 0, 0 },
        [G_BL - 128] = { 0, 0, 0x0F, 8, 8, 8 },        [G_BR - 128] = { 8, 8, 0x0F, 0, 0, 0 },
        [G_LT - 128] = { 0, 0, 255, 8, 8, 8 },         [G_RT - 128] = { 8, 8, 255, 0, 0, 0 },
        [G_TT - 128] = { 8, 8, 0xF8, 8, 8, 8 },        [G_BT - 128] = { 8, 8, 0x0F, 8, 8, 8 },
        [G_X - 128] = { 8, 8, 255, 8, 8, 8 },          [G_BASE - 128] = { 0x80, 0x80, 0x80, 0x80, 0x80, 0x80 },
        [G_H2 - 128] = { 0x18, 0x18, 0x18, 0x18, 0x18, 0x18 }, [G_DOT - 128] = { 0, 0x18, 0x3C, 0x3C, 0x18, 0 },
        [G_RIGHT - 128] = { 0, 0x7E, 0x3C, 0x18, 0, 0 }, [G_LEFT - 128] = { 0, 0, 0x18, 0x3C, 0x7E, 0 },
    };
    memcpy(s_glyph_want, F, sizeof(F));
    s_gnext = G_DYN - 128;
}

// a code for this picture: blank, a fixed one, one already made this frame, or a new one
static uint8_t glyph_for(const uint8_t col[6]) {
    static const uint8_t ZERO[6] = { 0 };
    if (!memcmp(col, ZERO, 6)) return ' ';
    for (int g = 0; g < s_gnext; g++)
        if (!memcmp(s_glyph_want[g], col, 6)) return (uint8_t)(128 + g);
    if (s_gnext >= N_GLYPH) return ' ';
    memcpy(s_glyph_want[s_gnext], col, 6);
    return (uint8_t)(128 + s_gnext++);
}

#define GBIT(g) (s_gdirty[(g) >> 6] & (1ULL << ((g) & 63)))
static bool glyph_flush(void) {
    for (int g = 0; g < N_GLYPH; g++)
        if (memcmp(s_glyph[g], s_glyph_want[g], 6)) s_gdirty[g >> 6] |= 1ULL << (g & 63);
    for (int g = 0; g < N_GLYPH;) {
        if (!GBIT(g)) { g++; continue; }
        int n = 0;                       // a run of changed glyphs, 7 a transaction (28 words)
        while (g + n < N_GLYPH && n < 7 && GBIT(g + n)) n++;
        int a = GLYPH_BASE + g * 4;
        uint8_t p[2] = { (uint8_t)(a >> 8), (uint8_t)a };
        uint8_t b[56] = { 0 };
        for (int i = 0; i < n; i++) memcpy(&b[8 * i], s_glyph_want[g + i], 6);   // high byte the left column
        if (fpga_link_write(R_TXT_PTR, p, 2) != ESP_OK || fpga_link_write(R_PORT, b, 8 * n) != ESP_OK) return false;
        for (int i = 0; i < n; i++) {
            memcpy(s_glyph[g + i], s_glyph_want[g + i], 6);
            s_gdirty[(g + i) >> 6] &= ~(1ULL << ((g + i) & 63));
            s_glyphs_sent++;
        }
        g += n;
    }
    return true;
}

// ── the frequency ruler ────────────────────────────────────────────────────
// Three rows above the waterfall: labels; ticks (three sizes) on a base line;
// markers (three sizes, coloured). Pixel x of the waterfall shows f0 + (x - x0) * bw.

enum { MK_STATION, MK_CQ, MK_ME, MK_DIAL, MK_VFO, MK_TX, MK_N };
static const uint8_t MK_COLOUR[MK_N] = { C_GREY, C_GREEN, C_RED, C_SKY, C_BLUE, C_RED };
typedef struct { double f; uint8_t kind; } marker_t;

// one marker column; a cell has one colour: its most important marker's
static void mark_px(uint8_t (*bm)[6], uint8_t *owner, const geo_t *g, int x, uint8_t bits, uint8_t kind) {
    if (x < g->x0 || x >= g->x0 + g->npx || x / 6 >= g->cols) return;
    int c = x / 6;
    if (owner[c] != 0xFF && owner[c] != kind) return;
    owner[c] = kind;
    bm[c][x % 6] |= bits;
}

static void draw_ruler(int r, double f0, double bw, bool rf, const marker_t *mks, int nmk) {
    const geo_t *g = s_geo;
    uint8_t tick[64][6], mark[64][6], owner[64];
    memset(tick, 0, sizeof(tick));
    memset(mark, 0, sizeof(mark));
    memset(owner, 0xFF, sizeof(owner));
    int x_end = g->x0 + g->npx;                          // one past the last waterfall pixel
    if (x_end > g->cols * 6) x_end = g->cols * 6;
    // the steps: a label every >= 48 pixels (40 for audio Hz), ticks between
    double min_px = rf ? 48 : 40, step = 1;
    for (double dec = 1;; dec *= 10) {
        if (dec / bw >= min_px) { step = dec; break; }
        if (2 * dec / bw >= min_px) { step = 2 * dec; break; }
        if (5 * dec / bw >= min_px) { step = 5 * dec; break; }
    }
    int ratio = step / 10 / bw >= 4 ? 10 : step / 5 / bw >= 4 ? 5 : 2;   // minor ticks a major step
    double minor = step / ratio;
    for (int x = g->x0; x < x_end; x++) tick[x / 6][x % 6] |= 0x80;   // the base line
    row(r, C_GREY, C_BLACK, "", 0);
    int label_end = g->x0 / 6;                           // labels: not over each other
    long long k0 = (long long)ceil((f0 - 0.5 * bw) / minor), k1 = (long long)floor((f0 + (x_end - g->x0) * bw) / minor);
    for (long long k = k0; k <= k1; k++) {
        double m = k * minor;
        int x = g->x0 + (int)lround((m - f0) / bw);
        if (x < g->x0 || x >= x_end) continue;
        int pos = (int)(((k % ratio) + ratio) % ratio);
        bool major = pos == 0, medium = ratio % 2 == 0 && pos == ratio / 2;
        tick[x / 6][x % 6] |= major ? 0xFE : medium ? 0xF0 : 0xC0;   // 7, 4 or 2 pixels up from the base
        if (!major) continue;
        char lab[16];
        if (rf) fmt_hz(lab, sizeof(lab), (uint32_t)llround(m));
        else snprintf(lab, sizeof(lab), "%d", (int)lround(m));
        int len = (int)strlen(lab), c = (x - 3 * len + 3) / 6;
        if (c < label_end || c + len > g->cols) continue;   // over the last one, or past the edge: none
        put(r, c, C_WHITE, C_BLACK, lab);
        label_end = c + len + 1;
    }
    // the markers, the most important first
    for (int kind = MK_N - 1; kind >= 0; kind--)
        for (int i = 0; i < nmk; i++) {
            if (mks[i].kind != kind) continue;
            int x = g->x0 + (int)lround((mks[i].f - f0) / bw);
            if (x < g->x0 - 3 || x >= x_end + 3) continue;
            if (kind == MK_TX) {                         // large: 7 wide, 7 tall, pointing down
                static const uint8_t TRI[7] = { 0x06, 0x1E, 0x7E, 0xFE, 0x7E, 0x1E, 0x06 };
                for (int d = -3; d <= 3; d++) mark_px(mark, owner, g, x + d, TRI[d + 3], (uint8_t)kind);
            } else if (kind == MK_VFO || kind == MK_DIAL) {   // full height, a bar on top
                mark_px(mark, owner, g, x, 0xFF, (uint8_t)kind);
                mark_px(mark, owner, g, x - 1, kind == MK_VFO ? 0x07 : 0x03, (uint8_t)kind);
                mark_px(mark, owner, g, x + 1, kind == MK_VFO ? 0x07 : 0x03, (uint8_t)kind);
            } else {                                     // small: 3 wide, 3 tall, at the bottom
                for (int d = -1; d <= 1; d++) mark_px(mark, owner, g, x + d, d ? 0x60 : 0xE0, (uint8_t)kind);
            }
        }
    row(r + 1, C_GREY, C_BLACK, "", 0);
    row(r + 2, C_GREY, C_BLACK, "", 0);
    for (int c = g->x0 / 6; c < g->cols; c++) {
        cell(r + 1, c, mk(C_GREY, C_BLACK, glyph_for(tick[c])));
        cell(r + 2, c, mk(owner[c] == 0xFF ? C_GREY : MK_COLOUR[owner[c]], C_BLACK, glyph_for(mark[c])));
    }
}

// the newest window's stations as markers, at base + their audio Hz
static int station_markers(marker_t *m, int cap, double base) {
    int n = 0;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    for (int i = 0; i < s_log_n && n < cap; i++) {
        const line_t *l = &s_log[(s_log_head - 1 - i + LOG_N) % LOG_N];
        if (l->tx) continue;
        if (l->utc_s != s_last_utc) break;
        uint8_t kind = to_me(l->text) ? MK_ME : !strncmp(l->text, "CQ ", 3) ? MK_CQ : MK_STATION;
        m[n++] = (marker_t){ base + l->hz, kind };
    }
    xSemaphoreGive(s_lock);
    return n;
}

// ── the views ──────────────────────────────────────────────────────────────

static void utc_str(char *out, size_t cap) {
    if (!time_sync_ok()) { strlcpy(out, "--:--:--", cap); return; }
    time_t t = (time_t)now_utc_s();
    struct tm tm;
    gmtime_r(&t, &tm);
    snprintf(out, cap, "%02d:%02d:%02d", tm.tm_hour, tm.tm_min, tm.tm_sec);
}

// portrait rows 0-1 (double size, 20 cells): the FT8 dial and UTC
static void draw_header(uint32_t vfo) {
    char dial[16] = "-.---.---", utc[12];
    if (vfo) fmt_hz(dial, sizeof(dial), fpga_ft8_dial_rf_hz());
    utc_str(utc, sizeof(utc));
    for (int h = 0; h < 2; h++) {
        row(h, C_WHITE, C_NAVY, "", h ? 2 : 1);
        put(h, 0, C_YELLOW, C_NAVY, dial);
        put(h, 20 - (int)strlen(utc), C_WHITE, C_NAVY, utc);
    }
}

// portrait row r: the VFO, the decodes, DT, the automation
static void draw_info(int r, uint32_t vfo, const ft8_rx_snap_t *rx) {
    char v[16] = "----", s[24], aut[24];
    if (vfo) fmt_hz(v, sizeof(v), vfo);
    row(r, C_GREY, C_BLACK, "", 0);
    int c = put(r, 0, C_GREY, C_BLACK, "VFO ");
    c = put(r, c, C_CYAN, C_BLACK, v);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    int n = s_last_n, late = s_last_late;
    xSemaphoreGive(s_lock);
    snprintf(s, sizeof(s), "%d+%d", n, late);
    c = put(r, c + 1, C_GREY, C_BLACK, "RX ");
    c = put(r, c, C_WHITE, C_BLACK, s);
    if (rx->dt_ok) {
        snprintf(s, sizeof(s), "%+.1f", rx->mean_dt);
        c = put(r, c + 1, C_GREY, C_BLACK, "DT ");
        c = put(r, c, fabsf(rx->mean_dt) > 0.5f ? C_ORANGE : C_WHITE, C_BLACK, s);
    }
    if (fpga_ft8_lock_out()) put(r, c + 1, C_ORANGE, C_BLACK, "LOCK OUT");
    else if (fpga_ft8_locked()) put(r, c + 1, C_CYAN, C_BLACK, "LOCK");
    if (ft8_auto_line(aut, sizeof(aut))) put(r, s_geo->cols - (int)strlen(aut), C_YELLOW, C_BLACK, aut);
}

// the decodes on rows r0..r0+n-1: the newest window first, each under a rule with its time
static void draw_list(int r0, int n) {
    int idx[LOG_N];
    xSemaphoreTake(s_lock, portMAX_DELAY);
    int have = s_log_n;
    for (int i = 0; i < have; i++) {   // newest window first, by frequency within it
        int e = (s_log_head - 1 - i + LOG_N) % LOG_N, k = i;
        const line_t *l = &s_log[e];
        while (k > 0) {
            const line_t *p = &s_log[idx[k - 1]];
            if (p->utc_s > l->utc_s || (p->utc_s == l->utc_s && p->hz <= l->hz)) break;
            idx[k] = idx[k - 1];
            k--;
        }
        idx[k] = e;
    }
    int r = r0, end = r0 + n;
    int64_t newest = have ? s_log[idx[0]].utc_s : 0;
    for (int i = 0; i < have && r < end;) {
        int64_t w = s_log[idx[i]].utc_s;
        int cnt = 0;
        while (i + cnt < have && s_log[idx[i + cnt]].utc_s == w) cnt++;
        char t[24];
        struct tm tm;
        time_t tt = (time_t)w;
        gmtime_r(&tt, &tm);
        snprintf(t, sizeof(t), "%02d:%02d:%02d  %d", tm.tm_hour, tm.tm_min, tm.tm_sec, cnt);
        rule(r++, w == newest ? C_CYAN : C_DGREY, w == newest ? C_WHITE : C_GREY, t);
        for (int j = 0; j < cnt && r < end; j++, r++) {
            const line_t *l = &s_log[idx[i + j]];
            bool old = w != newest;
            uint8_t fg = old ? C_GREY : C_WHITE, bg = C_BLACK;
            if (l->tx) { fg = C_BLACK; bg = C_YELLOW; }                 // my own transmission
            else if (to_me(l->text)) { fg = C_WHITE; bg = C_DRED; }     // to me
            else if (!strncmp(l->text, "CQ ", 3)) fg = old ? C_DGREEN : C_GREEN;
            else if (has_call(l->text, s_call)) fg = C_ORANGE;          // about me (my call later on)
            char s[48];
            snprintf(s, sizeof(s), "%3d %4.1f %4d %s", l->snr, l->dt, l->hz, l->text);
            row(r, fg, bg, s, 0);
            if (!l->tx && !to_me(l->text)) colour_calls(r, 14, l->text, bg);   // the message starts at cell 14
            if (l->late) cell(r, 3, mk(C_CYAN, bg, G_DOT));             // found by the deep decoder
        }
        i += cnt;
    }
    xSemaphoreGive(s_lock);
    if (!have && r < end) rule(r++, C_DGREY, C_GREY, "no decodes yet");
    while (r < end) row_blank(r++);
}

// a box over rows r0..r1, its title on the top edge
static void box(int r0, int r1, uint8_t fg, const char *title) {
    int last = s_geo->cols - 1;
    rule(r0, fg, C_WHITE, title);
    cell(r0, 0, mk(fg, C_BLACK, G_TL));
    cell(r0, last, mk(fg, C_BLACK, G_TR));
    for (int r = r0 + 1; r < r1; r++) {
        row(r, C_WHITE, C_BLACK, "", 0);
        cell(r, 0, mk(fg, C_BLACK, G_V));
        cell(r, last, mk(fg, C_BLACK, G_V));
    }
    row(r1, fg, C_BLACK, "", 0);
    fill(r1, 1, last - 1, fg, C_BLACK, G_H);
    cell(r1, 0, mk(fg, C_BLACK, G_BL));
    cell(r1, last, mk(fg, C_BLACK, G_BR));
}
static void kv(int r, const char *label, uint8_t fg, const char *value) {
    int c = put(r, 2, C_GREY, C_BLACK, label);
    put(r, c + 1, fg, C_BLACK, value);
}

static void draw_status(uint32_t vfo, int view, int fz, int bz, int gain, int pan, int bofs) {
    uint8_t r[0x14] = { 0 };
    bool ok = fpga_link_read(0x00, r, sizeof(r)) == ESP_OK;
    static const char *const REC[16] = { "off", "initializing", "ready", "recording", "stopping",
        "?", "?", "?", "?", "?", "?", "?", "?", "?", "?", "error" };
    char l[48];
    row_blank(3);
    box(4, 8, C_SKY, "FPGA");
    snprintf(l, sizeof(l), "%c%c %u.%u  set-ups %" PRIu32, r[0], r[1], r[2], r[3], s_setups);
    kv(5, "design", ok ? C_WHITE : C_RED, ok ? l : "no answer");
    uint32_t rate = (uint32_t)r[9] << 16 | r[10] << 8 | r[11];
    snprintf(l, sizeof(l), "%" PRIu32 "/s %s%s", rate, (r[R_STATUS] & 1) ? "BCLK" : "no BCLK",
             (r[R_STATUS] & 8) ? " PLL" : " no PLL");
    kv(6, "I2S", (r[R_STATUS] & 9) == 9 ? C_WHITE : C_ORANGE, l);
    kv(7, "SD", (r[0x12] & 15) == 15 ? C_RED : C_WHITE, REC[r[0x12] & 15]);
    row_blank(9);
    box(10, 14, C_GREEN, "RADIO");
    char v[16] = "----", d[16] = "----";
    if (vfo) { fmt_hz(v, sizeof(v), vfo); fmt_hz(d, sizeof(d), fpga_ft8_dial_rf_hz()); }
    kv(11, "VFO     ", C_CYAN, v);
    kv(12, "FT8 dial", C_YELLOW, d);
    snprintf(l, sizeof(l), "%d Hz above the dial", ft8_auto_tx_hz());
    kv(13, "TX      ", C_WHITE, l);
    row_blank(15);
    box(16, 20, C_ORANGE, "WATERFALL");
    int zoom = view_zoom(view, fz, bz);
    char sp[16];
    fmt_hz(sp, sizeof(sp), (uint32_t)lround(bin_hz(zoom) * 256));
    snprintf(l, sizeof(l), "%s Hz, %.1f Hz a pixel", sp, bin_hz(zoom));
    kv(17, "span  ", C_WHITE, l);
    snprintf(l, sizeof(l), "%d dB, black %+d dB, %d FFT%s", range_db(gain), s_floor_db, 1 << avg_log(zoom), avg_log(zoom) ? "s" : "");
    kv(18, "range ", C_WHITE, l);
    snprintf(l, sizeof(l), "%+d Hz from the VFO", view_ofs(view, pan, bofs));
    kv(19, "centre", C_WHITE, l);
    row_blank(21);
    box(22, 26, C_PURPLE, "NETWORK");
    esp_netif_ip_info_t ip = { 0 };
    esp_netif_t *sta = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
    if (sta) esp_netif_get_ip_info(sta, &ip);
    int8_t rssi = 0;
    bool has_rssi = wifi_net_get_live_rssi(&rssi);
    snprintf(l, sizeof(l), IPSTR "  %d dBm", IP2STR(&ip.ip), has_rssi ? rssi : 0);
    kv(23, "WiFi", C_WHITE, l);
    int64_t up = esp_timer_get_time() / 1000000;
    snprintf(l, sizeof(l), "%dd %02d:%02d", (int)(up / 86400), (int)(up / 3600 % 24), (int)(up / 60 % 60));
    kv(24, "up  ", C_WHITE, l);
    snprintf(l, sizeof(l), "%uk internal, %uk PSRAM", (unsigned)(heap_caps_get_free_size(MALLOC_CAP_INTERNAL) / 1024),
             (unsigned)(heap_caps_get_free_size(MALLOC_CAP_SPIRAM) / 1024));
    kv(25, "free", C_WHITE, l);
    row_blank(27);
    box(28, 33, C_GREY, "KEYS");
    kv(29, "S1   ", C_WHITE, "next view; held: contrast");
    kv(30, "S2 S3", C_WHITE, "move down/up; held: zoom");
    kv(31, "S0   ", C_WHITE, "the S3 LCD's next view");
    snprintf(l, sizeof(l), "%" PRIu32 " %" PRIu32 " %" PRIu32 " %" PRIu32 "  held %x",
             s_presses[0], s_presses[1], s_presses[2], s_presses[3], s_keys_held);
    kv(32, "count", C_GREY, l);
    for (int y = 34; y < 40; y++) row_blank(y);
}

// the landscape band view: a side panel (cells 0-9, a rule in cell 10) beside the waterfall
static void draw_band(uint32_t vfo, int zoom, int gain, int ofs) {
    const int last = s_geo->cols - 1, band0 = LAYOUT[V_BAND].top, band1 = s_geo->rows - 1 - LAYOUT[V_BAND].bot;
    const int bottom = s_geo->rows - 1;
    char s[64], v[16] = "----", c[16] = "----", utc[12];
    double bw = bin_hz(zoom);
    if (vfo) { fmt_hz(v, sizeof(v), vfo); fmt_hz(c, sizeof(c), (uint32_t)((int64_t)vfo + ofs)); }
    utc_str(utc, sizeof(utc));
    // row 0: the title line; row 1 a rule
    row(0, C_WHITE, C_NAVY, "", 0);
    int x = put(0, 1, C_GREY, C_NAVY, "BAND ");
    x = put(0, x, C_YELLOW, C_NAVY, c);
    x = put(0, x, C_GREY, C_NAVY, "  VFO ");
    x = put(0, x, C_CYAN, C_NAVY, v);
    x = put(0, x + 2, C_GREY, C_NAVY, "SPAN ");
    fmt_hz(s, sizeof(s), (uint32_t)lround(bw * 256));
    put(0, x, C_WHITE, C_NAVY, s);
    put(0, last - (int)strlen(utc), C_WHITE, C_NAVY, utc);
    rule(1, C_DGREY, C_GREY, "");
    // rows 2-4: the ruler in RF kHz (Hz from the VFO when the radio has not said)
    marker_t mks[FT8_RX_CB_MSGS + 3];
    int nmk = 0;
    if (vfo) {
        double dial = (double)vfo + fpga_ft8_dial_offset_hz();
        mks[nmk++] = (marker_t){ (double)vfo, MK_VFO };
        mks[nmk++] = (marker_t){ dial, MK_DIAL };
        mks[nmk++] = (marker_t){ dial + ft8_auto_tx_hz(), MK_TX };
        nmk += station_markers(mks + nmk, FT8_RX_CB_MSGS, dial);
        draw_ruler(2, (double)vfo + ofs - 128 * bw, bw, true, mks, nmk);
    } else {
        draw_ruler(2, ofs - 128 * bw, bw, false, mks, 0);
    }
    span(2, 0, 9, C_GREY, C_BLACK, vfo ? " RF" : " Hz");
    snprintf(s, sizeof(s), " ZOOM %d", zoom);
    span(3, 0, 9, C_WHITE, C_BLACK, s);
    fill(4, 0, 9, C_DGREY, C_BLACK, G_H);
    // the side panel
    for (int y = band0; y <= band1; y++) {
        row(y, C_WHITE, C_BLACK, "", 0);
        cell(y, 10, mk(C_DGREY, C_BLACK, G_V));
    }
    int r = band0;
    span(r++, 0, 9, C_GREY, C_BLACK, " VFO");
    span(r++, 0, 9, C_CYAN, C_BLACK, v);
    r++;
    span(r++, 0, 9, C_GREY, C_BLACK, " CENTRE");
    span(r++, 0, 9, C_YELLOW, C_BLACK, c);
    r++;
    span(r++, 0, 9, C_GREY, C_BLACK, " PIXEL");
    snprintf(s, sizeof(s), " %.1f Hz", bw);
    span(r++, 0, 9, C_WHITE, C_BLACK, s);
    span(r++, 0, 9, C_GREY, C_BLACK, " RANGE");
    snprintf(s, sizeof(s), s_floor_db ? " %d %+d" : " %d dB", range_db(gain), s_floor_db);
    span(r++, 0, 9, C_WHITE, C_BLACK, s);
    r++;
    fill(r, 0, 9, C_DGREY, C_BLACK, G_H);
    cell(r++, 10, mk(C_DGREY, C_BLACK, G_RT));
    span(r++, 0, 9, C_GREY, C_BLACK, " HEARD");
    // the newest window's senders
    xSemaphoreTake(s_lock, portMAX_DELAY);
    for (int i = 0; i < s_log_n && r <= band1; i++) {
        const line_t *l = &s_log[(s_log_head - 1 - i + LOG_N) % LOG_N];
        if (l->tx) continue;
        if (l->utc_s != s_last_utc) break;
        // the sender: the second word ("CQ X ...", "Y X ..."), the third after "CQ DX"
        char w[3][16] = { "", "", "" };
        sscanf(l->text, "%15s %15s %15s", w[0], w[1], w[2]);
        bool cq = !strcmp(w[0], "CQ");
        const char *from = cq && strlen(w[1]) <= 3 && w[2][0] ? w[2] : w[1];
        snprintf(s, sizeof(s), "%-6.6s%4d", from, l->snr);
        span(r, 0, 9, to_me(l->text) ? C_RED : cq ? C_GREEN : C_WHITE, C_BLACK, s);
        if (!to_me(l->text) && is_call(from, (int)strlen(from))) {
            s_rowc[r][0] = call_rgb565(from, (int)strlen(from));
            for (int i = 0; i < 6 && from[i]; i++) cell(r, i, mk(C_ROW_A, C_BLACK, (uint8_t)from[i]));
        }
        r++;
    }
    xSemaphoreGive(s_lock);
    // the bottom line: the keys, or why the VFO did not move
    row(bottom, C_GREY, C_DGREY, "", 0);
    if (s_retune_vfo) {
        put(bottom, 1, C_YELLOW, C_DGREY, "moving the VFO...");
    } else if (esp_timer_get_time() < s_note_until) {
        put(bottom, 1, C_ORANGE, C_DGREY, s_note);
    } else {
        x = put(bottom, 1, C_WHITE, C_DGREY, "S2");
        cell(bottom, x, mk(C_WHITE, C_DGREY, G_LEFT));
        x = put(bottom, x + 2, C_WHITE, C_DGREY, "S3");
        cell(bottom, x, mk(C_WHITE, C_DGREY, G_RIGHT));
        put(bottom, x + 2, C_GREY, C_DGREY, "move, held: zoom -/+  S1 view");
    }
    if (s_home_vfo) put(bottom, last - 8, C_ORANGE, C_DGREY, "VFO MOVED");
}

static void draw(int view, int fz, int bz, int gain, int pan, int bofs, const ft8_rx_snap_t *rx) {
    uint32_t vfo = fpga_link_vfo_hz();   // CAT's, or the manual one (receive side only)
    glyphs_fixed();                     // and the ruler glyphs made again
    if (view == V_BAND) {
        draw_band(vfo, bz, gain, bofs);
        return;
    }
    draw_header(vfo);
    draw_info(2, vfo, rx);
    if (view == V_MAIN || view == V_WF) {
        double bw = bin_hz(fz);
        marker_t mks[FT8_RX_CB_MSGS + 2];
        int nmk = 0;
        mks[nmk++] = (marker_t){ 0, MK_DIAL };
        mks[nmk++] = (marker_t){ ft8_auto_tx_hz(), MK_TX };
        nmk += station_markers(mks + nmk, FT8_RX_CB_MSGS, 0);
        draw_ruler(3, pan - 120 * bw, bw, false, mks, nmk);   // pixel x shows bin x + 8: pan + (x - 120) * bw
    }
    switch (view) {
    case V_MAIN:
        draw_list(28, 12);
        break;
    case V_WF:
        rule(38, C_DGREY, C_GREY, "");
        row(39, C_GREY, C_DGREY, " S2/S3 move, held: zoom -/+  S1 view", 0);
        break;
    case V_DECODES:
        row(3, C_GREY, C_DGREY, " dB   DT   Hz message", 0);
        draw_list(4, 36);
        break;
    default:
        draw_status(vfo, view, fz, bz, gain, pan, bofs);
        break;
    }
}

// the rows that changed, to the FPGA
static bool flush(void) {
    const geo_t *g = s_geo;
    for (int r = 0; r < g->rows; r++)
        if (memcmp(&s_draw[r * g->stride], &s_txt[r * g->stride], g->stride * sizeof(uint16_t))) s_dirty |= 1ULL << r;
    for (int r = 0; r < g->rows; r++) {
        if (!(s_dirty & (1ULL << r))) continue;
        int a = r * g->stride;
        uint8_t p[2] = { (uint8_t)(a >> 8), (uint8_t)a };
        if (fpga_link_write(R_TXT_PTR, p, 2) != ESP_OK) return false;
        for (int c0 = 0; c0 < g->stride; c0 += CHUNK) {
            int n = g->stride - c0 < CHUNK ? g->stride - c0 : CHUNK;
            uint8_t b[2 * CHUNK];
            for (int i = 0; i < n; i++) {
                b[2 * i] = (uint8_t)(s_draw[a + c0 + i] >> 8);
                b[2 * i + 1] = (uint8_t)s_draw[a + c0 + i];
            }
            if (fpga_link_write(R_PORT, b, 2 * n) != ESP_OK) return false;
        }
        memcpy(&s_txt[a], &s_draw[a], g->stride * sizeof(uint16_t));
        s_dirty &= ~(1ULL << r);
        s_rows_sent++;
    }
    return true;
}

// the text plane's shape: a new orientation, all of it again
static void set_geo(const geo_t *g) {
    if (s_geo == g) return;
    s_geo = g;
    for (int i = 0; i < TXT_WORDS; i++) s_draw[i] = mk(C_WHITE, C_BLACK, ' ');
    s_dirty = ~0ULL;
}

static void save(void) {
    char v[48];
    snprintf(v, sizeof(v), "%d,%d,%d,%d,%d,%d,%d", s_view, s_ft8_zoom, s_gain, s_ft8_pan, s_band_zoom, s_band_ofs, s_floor_db);
    bridge_settings_set_str("tft_view", v);
}

// ── the keys ───────────────────────────────────────────────────────────────

static void note(const char *why) {
    strlcpy(s_note, why, sizeof(s_note));
    s_note_until = esp_timer_get_time() + 4000000;
}

// the band view's centre to ofs (Hz from the VFO); past the I/Q band's edge the VFO moves (s_lock held)
static void band_move(int ofs) {
    int lim = ofs_limit(s_band_zoom);
    if (ofs >= -lim && ofs <= lim) { s_band_ofs = ofs; return; }
    if (s_retune_vfo) return;                               // one move at a time
    bridge_state_t st;
    bridge_state_get(&st);
    const char *why = !st.last_vfo_hz ? "no VFO from the radio" : ft8_auto_is_on() ? "FT8 auto runs: VFO kept" : NULL;
    if (why) { note(why); s_band_ofs = ofs < 0 ? -lim : lim; return; }
    // the new centre where the FT8 sub-band sits (nearer the middle when the picture is wide)
    int64_t rf = (int64_t)st.last_vfo_hz + ofs;
    int want = fpga_ft8_dial_offset_hz() + 1500;
    if (want > lim) want = lim;
    int64_t vfo = (rf - want) / 100 * 100;                  // 100 Hz steps
    why = ft8_tx_set_dial((long)vfo);
    if (why) { note(why); return; }
    if (!s_home_vfo) s_home_vfo = st.last_vfo_hz;
    s_retune_vfo = (uint32_t)vfo;
    s_retune_ofs = (int)(rf - vfo);
    s_retune_until = esp_timer_get_time() + 2000000;
    ESP_LOGI(TAG, "band view: VFO to %" PRId64 " Hz", vfo);
}

// the radio back where it was before the band view moved it
static void band_home(void) {
    xSemaphoreTake(s_lock, portMAX_DELAY);
    uint32_t home = s_home_vfo;
    xSemaphoreGive(s_lock);
    if (!home) return;
    const char *why = ft8_tx_set_dial((long)home);
    if (why) { ESP_LOGW(TAG, "VFO not put back: %s", why); return; }
    ESP_LOGI(TAG, "VFO back to %" PRIu32 " Hz", home);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_home_vfo = 0;
    s_retune_vfo = 0;
    xSemaphoreGive(s_lock);
}

// key 0..2 (S1..S3), pressed or held
static void press(int key, bool held) {
    xSemaphoreTake(s_lock, portMAX_DELAY);
    int old_view = s_view;
    bool band = s_view == V_BAND;
    int *zoom = band ? &s_band_zoom : &s_ft8_zoom, zmin = band ? BAND_ZOOM_MIN : FT8_ZOOM_MIN;
    int span = (int)(bin_hz(*zoom) * 256);
    if (key == 0 && held) {
        int i = 0;
        while (i < N_CONTRAST && !(CONTRAST[i].gain == s_gain && CONTRAST[i].floor_db == s_floor_db)) i++;
        i = (i + 1) % (N_CONTRAST + (i == N_CONTRAST));   // not in the list: the first
        if (i >= N_CONTRAST) i = 0;
        s_gain = CONTRAST[i].gain;
        s_floor_db = CONTRAST[i].floor_db;
    } else if (key == 0) {
        s_view = (s_view + 1) % V_N;
        if (s_view == V_BAND && s_ver_min < 7) s_view = 0;   // landscape needs design 0.7
    } else if (held) {
        if (key == 1 && *zoom > zmin) (*zoom)--;
        if (key == 2 && *zoom < ZOOM_MAX) (*zoom)++;
        int lim = ofs_limit(s_band_zoom);
        if (s_band_ofs > lim) s_band_ofs = lim;
        if (s_band_ofs < -lim) s_band_ofs = -lim;
    } else if (band) {
        band_move(s_band_ofs + (key == 1 ? -span : span) / 4);
    } else {
        int lim = ofs_limit(*zoom), dial = fpga_ft8_dial_offset_hz();
        int pan = s_ft8_pan + (key == 1 ? -span : span) / 4;
        if (dial + pan > lim) pan = lim - dial;
        if (dial + pan < -lim) pan = -lim - dial;
        s_ft8_pan = pan;
    }
    bool left_band = old_view == V_BAND && s_view != V_BAND;
    xSemaphoreGive(s_lock);
    if (left_band) band_home();
    s_presses[key]++;
    save();
}

static void read_keys(const uint8_t *r, int64_t now) {
    s_keys_held = r[0] & 15;
    uint8_t counts = r[1];
    int http = atomic_exchange(&s_http_keys, 0);
    for (int k = 0; k < 4; k++) {
        int d = s_counts_known ? ((counts >> (2 * k)) - (s_key_counts >> (2 * k))) & 3 : 0;
        if (http & (1 << k)) d++;
        if (k == 3) {               // S0: the S3 LCD's next view
            for (; d > 0; d--) { status_display_next(); s_presses[3]++; }
            continue;
        }
        if (http & (16 << k)) press(k, true);
        // decided on release, or held LONG_US: the other function (S2, S3 repeat while held)
        bool h = (s_keys_held >> k) & 1;
        if (h && !s_key[k].down) {
            s_key[k].down = true; s_key[k].longd = false; s_key[k].since = now;
            if (d > 0) d--;         // this press: decided later
        } else if (h && now - s_key[k].since >= LONG_US && (!s_key[k].longd || (k > 0 && now >= s_key[k].next))) {
            s_key[k].longd = true;
            s_key[k].next = now + REPEAT_US;
            press(k, true);
        } else if (!h && s_key[k].down) {
            s_key[k].down = false;
            if (!s_key[k].longd) d++;
        }
        while (d-- > 0) press(k, false);
    }
    s_key_counts = counts;
    s_counts_known = true;
}

// ── the task ───────────────────────────────────────────────────────────────

static uint8_t bot_reg(int view) {
    bool land = LAYOUT[view].land && s_ver_min >= 7;
    return (uint8_t)((land ? 0x80 : 0) | (LAYOUT[view].off ? 0x40 : 0) | LAYOUT[view].bot);
}

static void view_task(void *arg) {
    int64_t next_id_us = 0, next_slow_us = 0;
    int shown = -1;
    ft8_rx_snap_t *rx = heap_caps_calloc(1, sizeof(*rx), MALLOC_CAP_SPIRAM);
    char call[12], grid[8];
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(100));
        int64_t now = esp_timer_get_time();
        // the design: 0.6 or later has the text and the keys, 0.7 the glyphs and landscape
        if (now >= next_id_us || !atomic_load(&s_active)) {
            next_id_us = now + 2000000;
            uint8_t id[9] = { 0 };          // ID, version, frames, STATUS (0x08)
            bool ok = fpga_link_read(0x00, id, sizeof(id)) == ESP_OK && id[0] == 0x42 && id[1] == 0x33 &&
                      (id[2] > 0 || id[3] >= 6);
            uint8_t ver = id[2] > 0 ? 255 : id[3];
            // STATUS bit 4 (0.18): the design leaves the station display out (the chip filled up)
            static bool told;
            if (ok && (id[8] & 0x10)) {
                if (!told) { ESP_LOGI(TAG, "station display: FPGA design %u.%u has none", id[2], id[3]); told = true; }
                atomic_store(&s_active, false);
                vTaskDelay(pdMS_TO_TICKS(5000));
                continue;
            }
            told = false;
            if (ok && (!atomic_load(&s_active) || ver != s_ver_min)) {
                ESP_LOGI(TAG, "station display: FPGA design %u.%u", id[2], id[3]);
                s_need_setup = true;
                s_counts_known = false;
            }
            atomic_store(&s_active, ok);
            s_ver_min = ver;
            if (!ok) { vTaskDelay(pdMS_TO_TICKS(2000)); continue; }
            ft8_tx_station(call, grid);
            xSemaphoreTake(s_lock, portMAX_DELAY);
            strlcpy(s_call, call, sizeof(s_call));
            xSemaphoreGive(s_lock);
        }
        uint8_t r[KEYS_LEN];
        if (fpga_link_read(R_KEYS, r, sizeof(r)) != ESP_OK) { s_errors++; continue; }

        // the FPGA reloaded (its registers back at their defaults): everything again
        if (shown >= 0 && (r[R_TXT_TOP - R_KEYS] != LAYOUT[shown].top || r[R_TXT_TOP + 1 - R_KEYS] != bot_reg(shown))) {
            s_need_setup = true;
            s_counts_known = false;
        }
        read_keys(r, now);

        // a VFO move asked for: the new centre once the radio reads it back
        xSemaphoreTake(s_lock, portMAX_DELAY);
        if (s_retune_vfo) {
            bridge_state_t st;
            bridge_state_get(&st);
            if (st.last_vfo_hz == s_retune_vfo) { s_band_ofs = s_retune_ofs; s_retune_vfo = 0; }
            else if (now > s_retune_until) { s_retune_vfo = 0; note("the radio did not move"); }
        }
        int view = s_view, fz = s_ft8_zoom, bz = s_band_zoom, gain = s_gain, pan = s_ft8_pan, bofs = s_band_ofs;
        xSemaphoreGive(s_lock);
        if (view == V_BAND && s_ver_min < 7) view = V_MAIN;
        set_geo(LAYOUT[view].land ? &G_LAND : &G_PORT);

        bool setup = s_need_setup;
        if (setup) {                             // the text and glyph memories came up empty
            s_dirty = ~0ULL;
            s_gdirty[0] = s_gdirty[1] = ~0ULL;
            s_rowc_dirty = ~0ULL;
        }
        if (rx && now >= next_slow_us) {         // the receiver's figures once a second
            next_slow_us = now + 1000000;
            ft8_rx_snapshot(rx);
        }
        if (setup || view != shown) {            // the layout first: a new orientation clears the panel
            uint8_t lay[2] = { LAYOUT[view].top, bot_reg(view) };
            if (fpga_link_write(R_TXT_TOP, lay, 2) != ESP_OK) { s_errors++; continue; }
            if (setup) {
                s_setups++;
                ESP_LOGI(TAG, "station display set up: view %s", VIEW_NAMES[view]);
            }
            s_need_setup = false;
            shown = view;
        }
        if (rx) draw(view, fz, bz, gain, pan, bofs, rx);
        if (s_ver_min >= 7 && !glyph_flush()) { s_errors++; continue; }
        if (s_ver_min >= 12 && !rowc_flush()) { s_errors++; continue; }
        if (!flush()) { s_errors++; continue; }

        int zoom = view_zoom(view, fz, bz), ofs = view_ofs(view, pan, bofs);
        uint32_t nco_now = (uint32_t)r[R_WF_NCO - R_KEYS] << 24 | r[R_WF_NCO - R_KEYS + 1] << 16 |
                           r[R_WF_NCO - R_KEYS + 2] << 8 | r[R_WF_NCO - R_KEYS + 3];
        uint32_t nco = (uint32_t)(int64_t)llround(ofs / FS_HZ * 4294967296.0);
        if (setup || r[R_WF_ZOOM - R_KEYS] != zoom || r[R_WF_AVG - R_KEYS] != avg_log(zoom) ||
            r[R_WF_GAIN - R_KEYS] != gain || nco_now != nco) {
            uint8_t z = (uint8_t)zoom, a = (uint8_t)avg_log(zoom), g = (uint8_t)gain;
            uint8_t b[4] = { (uint8_t)(nco >> 24), (uint8_t)(nco >> 16), (uint8_t)(nco >> 8), (uint8_t)nco };
            if (fpga_link_write(R_WF_ZOOM, &z, 1) != ESP_OK || fpga_link_write(R_WF_AVG, &a, 1) != ESP_OK ||
                fpga_link_write(R_WF_GAIN, &g, 1) != ESP_OK || fpga_link_write(R_WF_NCO, b, 4) != ESP_OK)
                s_errors++;
        }
        // the black level: the FPGA's own floor (auto), or its estimate + floor_db (manual)
        uint8_t ctrl = r[R_WF_CTRL - R_KEYS];
        int est = r[R_WF_FLOOR + 2 - R_KEYS] << 8 | r[R_WF_FLOOR + 3 - R_KEYS];
        int fl_now = r[R_WF_FLOOR - R_KEYS] << 8 | r[R_WF_FLOOR + 1 - R_KEYS];
        if (s_floor_db == 0) {
            if (ctrl & 4) { uint8_t c = (uint8_t)(ctrl & 0x7B); if (fpga_link_write(R_WF_CTRL, &c, 1) != ESP_OK) s_errors++; }
        } else if (est > 0) {
            int want = est - 8 + (int)lroundf(s_floor_db / 0.376f);   // the auto floor is the estimate - 3 dB
            if (want < 0) want = 0;
            if (!(ctrl & 4) || abs(fl_now - want) > 1) {
                uint8_t f[2] = { (uint8_t)(want >> 8), (uint8_t)want }, c = (uint8_t)((ctrl & 0x7F) | 4);
                if (fpga_link_write(R_WF_FLOOR, f, 2) != ESP_OK || fpga_link_write(R_WF_CTRL, &c, 1) != ESP_OK) s_errors++;
            }
        }
    }
}

// ── HTTP ───────────────────────────────────────────────────────────────────

static float json_num(const char *j, const char *key, float def) {
    char pat[40];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(j, pat);
    if (!p) return def;
    p = strchr(p + strlen(pat), ':');
    return p ? strtof(p + 1, NULL) : def;
}

static esp_err_t view_get(httpd_req_t *req) {
    xSemaphoreTake(s_lock, portMAX_DELAY);
    int view = s_view, fz = s_ft8_zoom, bz = s_band_zoom, gain = s_gain, pan = s_ft8_pan, bofs = s_band_ofs;
    uint32_t home = s_home_vfo;
    xSemaphoreGive(s_lock);
    int zoom = view_zoom(view, fz, bz);
    char body[560];
    int n = snprintf(body, sizeof(body),
        "{\"active\":%s,\"design\":%u,\"view\":\"%s\",\"zoom\":%d,\"span_hz\":%d,\"bin_hz\":%.2f,\"gain\":%d,\"floor_db\":%d,"
        "\"range_db\":%d,\"centre_ofs_hz\":%d,\"ft8_zoom\":%d,\"ft8_pan_hz\":%d,\"band_zoom\":%d,\"band_ofs_hz\":%d,"
        "\"home_vfo\":%" PRIu32 ",\"keys_held\":%u,\"presses\":[%" PRIu32 ",%" PRIu32 ",%" PRIu32 ",%" PRIu32 "],"
        "\"setups\":%" PRIu32 ",\"rows_sent\":%" PRIu32 ",\"glyphs_sent\":%" PRIu32 ",\"errors\":%" PRIu32 "}",
        atomic_load(&s_active) ? "true" : "false", s_ver_min, VIEW_NAMES[view], zoom, (int)(bin_hz(zoom) * 256),
        bin_hz(zoom), gain, s_floor_db, range_db(gain), view_ofs(view, pan, bofs), fz, pan, bz, bofs, home, s_keys_held,
        s_presses[0], s_presses[1], s_presses[2], s_presses[3], s_setups, s_rows_sent, s_glyphs_sent, s_errors);
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, body, n);
}

// what the FPGA was given: rows, cols, stride, x0 (4 bytes), the text (big-endian words), the glyphs (128 x 6)
static esp_err_t screen_get(httpd_req_t *req) {
    const geo_t *g = s_geo;
    int words = g->rows * g->stride, n = 4 + 2 * words + N_GLYPH * 6;
    uint8_t *b = heap_caps_malloc(n, MALLOC_CAP_SPIRAM);
    if (!b) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "no memory");
    b[0] = g->rows; b[1] = g->cols; b[2] = g->stride; b[3] = (uint8_t)(g->x0 / 4);
    for (int i = 0; i < words; i++) { b[4 + 2 * i] = (uint8_t)(s_txt[i] >> 8); b[5 + 2 * i] = (uint8_t)s_txt[i]; }
    memcpy(b + 4 + 2 * words, s_glyph, N_GLYPH * 6);
    httpd_resp_set_type(req, "application/octet-stream");
    esp_err_t e = httpd_resp_send(req, (const char *)b, n);
    free(b);
    return e;
}

static esp_err_t view_post(httpd_req_t *req) {
    char body[200] = { 0 };
    int len = httpd_req_recv(req, body, sizeof(body) - 1);
    if (len <= 0) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "body");
    int key = (int)json_num(body, "key", 0);
    bool held = json_flag(body, "long") == 1;
    if (key >= 1 && key <= 4) atomic_fetch_or(&s_http_keys, (key == 4 || !held ? 1 : 16) << (key - 1));
    xSemaphoreTake(s_lock, portMAX_DELAY);
    int old = s_view;
    int v = (int)json_num(body, "view", s_view);
    int fz = (int)json_num(body, "ft8_zoom", s_ft8_zoom);
    int bz = (int)json_num(body, "band_zoom", s_band_zoom);
    int g = (int)json_num(body, "gain", s_gain);
    int fdb = (int)json_num(body, "floor_db", s_floor_db);
    int p = (int)json_num(body, "ft8_pan_hz", s_ft8_pan);
    if (v >= 0 && v < V_N) s_view = v;
    if (fz >= FT8_ZOOM_MIN && fz <= ZOOM_MAX) s_ft8_zoom = fz;
    if (bz >= BAND_ZOOM_MIN && bz <= ZOOM_MAX) s_band_zoom = bz;
    if (g >= 4 && g <= 255) s_gain = g;
    if (fdb >= -12 && fdb <= 24) s_floor_db = fdb;
    if (p >= -EDGE_HZ && p <= EDGE_HZ) s_ft8_pan = p;
    bool left_band = old == V_BAND && s_view != V_BAND;
    xSemaphoreGive(s_lock);
    if (left_band) band_home();
    save();
    return view_get(req);
}

void fpga_view_start(void) {
    s_lock = xSemaphoreCreateMutex();
    s_draw = heap_caps_calloc(TXT_WORDS, sizeof(uint16_t), MALLOC_CAP_SPIRAM);
    s_txt = heap_caps_calloc(TXT_WORDS, sizeof(uint16_t), MALLOC_CAP_SPIRAM);
    s_log = heap_caps_calloc(LOG_N, sizeof(line_t), MALLOC_CAP_SPIRAM);
    if (!s_draw || !s_txt || !s_log) { ESP_LOGE(TAG, "no PSRAM for the station display"); return; }
    for (int i = 0; i < TXT_WORDS; i++) s_draw[i] = mk(C_WHITE, C_BLACK, ' ');
    char v[48];
    if (bridge_settings_get_str("tft_view", v, sizeof(v))) {
        int a, b, c, d, e = 0, f = 0, g = 0;
        int n = sscanf(v, "%d,%d,%d,%d,%d,%d,%d", &a, &b, &c, &d, &e, &f, &g);
        if (n == 7 && g >= -12 && g <= 24) s_floor_db = g;
        if (n >= 3) {
            if (a >= 0 && a < V_N) s_view = a;
            if (b >= FT8_ZOOM_MIN && b <= ZOOM_MAX) s_ft8_zoom = b;
            if (c >= 4 && c <= 255) s_gain = c;
        }
        if (n >= 6) {                       // (four values: design 0.6's shift, not a pan)
            if (d >= -EDGE_HZ && d <= EDGE_HZ) s_ft8_pan = d;
            if (e >= BAND_ZOOM_MIN && e <= ZOOM_MAX) s_band_zoom = e;
            if (f >= -EDGE_HZ && f <= EDGE_HZ) s_band_ofs = f;
        }
    }
    ft8_rx_add_window_cb(on_window);
    if (task_create_caps(view_task, "fpga_view", 6144, NULL, 3, NULL, 0, MALLOC_CAP_SPIRAM) != pdPASS)
        ESP_LOGE(TAG, "no task for the station display");
    httpd_uri_t uris[] = {
        { .uri = "/fpga-view", .method = HTTP_GET, .handler = view_get },
        { .uri = "/fpga-view", .method = HTTP_POST, .handler = view_post },
        { .uri = "/fpga-view/screen", .method = HTTP_GET, .handler = screen_get },
    };
    for (size_t i = 0; i < sizeof(uris) / sizeof(uris[0]); i++)
        if (ws_server_register_on(ws_server_get_httpd(), &uris[i]) != ESP_OK) ESP_LOGE(TAG, "could not register %s", uris[i].uri);
}
