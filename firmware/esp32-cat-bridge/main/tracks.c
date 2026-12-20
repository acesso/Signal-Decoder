// The tracks table: see tracks.h.
#include "tracks.h"

#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "bridge_settings.h"
#include "cJSON.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "fpga_ft8.h"
#include "fpga_ldpc.h"
#include "fpga_track.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "track_dec.h"
#include "ws_server.h"

static const char *TAG = "tracks";
#define NVS_KEY "tracks"

typedef struct { int8_t slot; bool out; char state[64]; } rt_t;

static track_t s_t[TRACKS_MAX];
static rt_t s_rt[TRACKS_MAX];
static int s_n;
static uint16_t s_next_id = 1;
static SemaphoreHandle_t s_mu;
static bool s_unread;                         // NVS holds tracks that did not load: kept, and tried again
static char s_load_note[96];                  // how the last load went (GET /tracks "load")

static const char *const TYPES[] = { "ft8", "ft4", "js8", "wspr", "ssb", "cw", "rtty", "mfsk", "psk", "sstv", "data", "unknown" };
static const char *const ENGINES[] = { "browser", "s3", "fpga" };

bool tracks_type_ft(const char *t) { return !strcmp(t, "ft8") || !strcmp(t, "ft4") || !strcmp(t, "js8") || !strcmp(t, "wspr"); }
static bool type_ok(const char *t) {
    for (size_t i = 0; i < sizeof TYPES / sizeof *TYPES; i++) if (!strcmp(t, TYPES[i])) return true;
    return false;
}

int tracks_copy(track_t *out, int max) {
    xSemaphoreTake(s_mu, portMAX_DELAY);
    int n = s_n < max ? s_n : max;
    memcpy(out, s_t, n * sizeof *out);
    xSemaphoreGive(s_mu);
    return n;
}

bool tracks_find(uint16_t id, track_t *out) {
    bool found = false;
    if (!s_mu) return false;                 // before tracks_start()
    xSemaphoreTake(s_mu, portMAX_DELAY);
    for (int i = 0; i < s_n && !found; i++) if (s_t[i].id == id) { *out = s_t[i]; found = true; }
    xSemaphoreGive(s_mu);
    return found;
}

void tracks_set_runtime(uint16_t id, int slot, const char *state, bool out) {
    xSemaphoreTake(s_mu, portMAX_DELAY);
    for (int i = 0; i < s_n; i++)
        if (s_t[i].id == id) { s_rt[i].slot = (int8_t)slot; s_rt[i].out = out; snprintf(s_rt[i].state, sizeof s_rt[i].state, "%s", state); break; }
    xSemaphoreGive(s_mu);
}

// a track as JSON (with its runtime when rt is given)
static cJSON *to_json(const track_t *t, const rt_t *rt) {
    cJSON *o = cJSON_CreateObject();
    cJSON_AddNumberToObject(o, "id", t->id);
    cJSON_AddStringToObject(o, "title", t->title);
    cJSON_AddStringToObject(o, "origin", t->detected ? "detected" : "manual");
    cJSON_AddStringToObject(o, "type", t->type);
    cJSON_AddNumberToObject(o, "lo", t->lo);
    cJSON_AddNumberToObject(o, "hi", t->hi);
    cJSON_AddBoolToObject(o, "active", t->active);
    cJSON_AddBoolToObject(o, "follow", t->follow);
    cJSON_AddBoolToObject(o, "skip", t->skip);
    cJSON *d = cJSON_AddObjectToObject(o, "decoder");
    cJSON_AddBoolToObject(d, "on", t->dec);
    cJSON_AddStringToObject(d, "engine", ENGINES[t->engine < 3 ? t->engine : 0]);
    cJSON *op = t->opts[0] ? cJSON_Parse(t->opts) : NULL;
    cJSON_AddItemToObject(d, "opts", op ? op : cJSON_CreateObject());
    cJSON_AddBoolToObject(o, "record", t->rec);
    if (t->listen[0]) cJSON_AddStringToObject(o, "listen", t->listen);
    if (rt) {
        cJSON_AddNumberToObject(o, "slot", rt->slot); cJSON_AddStringToObject(o, "state", rt->state);
        if (rt->out) cJSON_AddBoolToObject(o, "out", true);
    }
    return o;
}

// the fields present in o onto t; false with *err set when one is not acceptable
static bool from_json(track_t *t, const cJSON *o, const char **err) {
    const cJSON *v;
    if ((v = cJSON_GetObjectItem(o, "title")) && cJSON_IsString(v)) snprintf(t->title, sizeof t->title, "%s", v->valuestring);
    if ((v = cJSON_GetObjectItem(o, "origin")) && cJSON_IsString(v)) t->detected = !strcmp(v->valuestring, "detected");
    if ((v = cJSON_GetObjectItem(o, "type")) && cJSON_IsString(v)) {
        if (!type_ok(v->valuestring)) { *err = "type: ft8 ft4 js8 wspr ssb cw rtty mfsk psk sstv data unknown"; return false; }
        snprintf(t->type, sizeof t->type, "%s", v->valuestring);
    }
    if ((v = cJSON_GetObjectItem(o, "lo")) && cJSON_IsNumber(v)) t->lo = (uint32_t)v->valuedouble;
    if ((v = cJSON_GetObjectItem(o, "hi")) && cJSON_IsNumber(v)) t->hi = (uint32_t)v->valuedouble;
    if (t->lo < 100000 || t->hi > 60000000 || t->hi <= t->lo) { *err = "lo < hi, 0.1-60 MHz"; return false; }
    if (t->hi - t->lo > 6000) { *err = "at most 6 kHz wide (a slot's clean part)"; return false; }
    if ((v = cJSON_GetObjectItem(o, "active")) && cJSON_IsBool(v)) t->active = cJSON_IsTrue(v);
    if ((v = cJSON_GetObjectItem(o, "follow")) && cJSON_IsBool(v)) t->follow = cJSON_IsTrue(v);
    if ((v = cJSON_GetObjectItem(o, "skip")) && cJSON_IsBool(v)) t->skip = cJSON_IsTrue(v);
    if ((v = cJSON_GetObjectItem(o, "record")) && cJSON_IsBool(v)) t->rec = cJSON_IsTrue(v);
    if ((v = cJSON_GetObjectItem(o, "listen")) && cJSON_IsString(v)) {
        const char *m = v->valuestring;
        if (*m && strcmp(m, "usb") && strcmp(m, "lsb") && strcmp(m, "cw")) { *err = "listen: usb lsb cw, or empty"; return false; }
        snprintf(t->listen, sizeof t->listen, "%s", m);
    }
    const cJSON *d = cJSON_GetObjectItem(o, "decoder");
    if (d && cJSON_IsObject(d)) {
        if ((v = cJSON_GetObjectItem(d, "on")) && cJSON_IsBool(v)) t->dec = cJSON_IsTrue(v);
        if ((v = cJSON_GetObjectItem(d, "engine")) && cJSON_IsString(v)) {
            int e = -1;
            for (int i = 0; i < 3; i++) if (!strcmp(v->valuestring, ENGINES[i])) e = i;
            if (e < 0) { *err = "engine: browser s3 fpga"; return false; }
            t->engine = (uint8_t)e;
        }
        if ((v = cJSON_GetObjectItem(d, "opts"))) {
            if (!cJSON_IsObject(v)) { *err = "decoder.opts: an object"; return false; }
            char *txt = cJSON_PrintUnformatted(v);
            bool fits = txt && strlen(txt) < sizeof t->opts;
            if (fits) snprintf(t->opts, sizeof t->opts, "%s", strcmp(txt, "{}") ? txt : "");
            cJSON_free(txt);
            if (!fits) { *err = "decoder.opts: 63 characters at most"; return false; }
        }
    }
    if (t->engine == TRACK_ENG_FPGA && strcmp(t->type, "ft8")) { *err = "the fpga engine decodes FT8 only"; return false; }
    if (t->engine == TRACK_ENG_S3 && strcmp(t->type, "ft8") && strcmp(t->type, "ft4") && !track_dec_type(t->type)) {
        *err = "the s3 engine decodes FT8, FT4, CW, RTTY and PSK";
        return false;
    }
    if (!t->title[0]) snprintf(t->title, sizeof t->title, "%s %.3f", t->type, t->lo / 1e6);
    return true;
}

static bool save(void) {                     // under s_mu; false when they do not fit the NVS string
    if (s_unread) { ESP_LOGW(TAG, "not saved: the stored tracks did not load yet"); return false; }
    cJSON *a = cJSON_CreateArray();
    for (int i = 0; i < s_n; i++) cJSON_AddItemToArray(a, to_json(&s_t[i], NULL));
    char *txt = cJSON_PrintUnformatted(a);
    cJSON_Delete(a);
    if (!txt) return false;
    bool ok = strlen(txt) <= 3900;
    if (ok) bridge_settings_set_str(NVS_KEY, txt);
    else ESP_LOGW(TAG, "tracks too long for NVS (%u bytes)", (unsigned)strlen(txt));
    cJSON_free(txt);
    return ok;
}

// the stored tracks (under s_mu, or before the server runs); s_unread when some are there but did not load
static void load(void) {
    char *txt = heap_caps_malloc(4000, MALLOC_CAP_SPIRAM);
    if (!txt) { s_unread = true; snprintf(s_load_note, sizeof s_load_note, "no memory to read them"); return; }
    s_unread = false;
    if (bridge_settings_get_str(NVS_KEY, txt, 4000)) {
        cJSON *a = cJSON_Parse(txt);
        int stored = cJSON_GetArraySize(a), bad = 0;
        const char *why = NULL;
        s_n = 0;
        const cJSON *o;
        cJSON_ArrayForEach(o, a) {
            if (s_n >= TRACKS_MAX) break;
            track_t t = { .type = "unknown" };
            const char *err = NULL;
            const cJSON *id = cJSON_GetObjectItem(o, "id");
            if (!cJSON_IsNumber(id) || !from_json(&t, o, &err)) { bad++; why = err; continue; }
            t.id = (uint16_t)id->valuedouble;
            if (t.id >= s_next_id) s_next_id = t.id + 1;
            s_rt[s_n] = (rt_t){ .slot = -1 };
            s_t[s_n++] = t;
        }
        if (!a && strlen(txt) > 2) {                           // there, but cJSON had no memory (or it is damaged)
            s_unread = true;
            snprintf(s_load_note, sizeof s_load_note, "%u bytes stored did not parse", (unsigned)strlen(txt));
        } else snprintf(s_load_note, sizeof s_load_note, "%d of %d loaded%s%s", s_n, stored, why ? ": " : "", why ? why : "");
        cJSON_Delete(a);
        ESP_LOGI(TAG, "%s", s_load_note);
    } else snprintf(s_load_note, sizeof s_load_note, "none stored");
    free(txt);
}

static esp_err_t send_list(httpd_req_t *req) {
    cJSON *r = cJSON_CreateObject(), *a = cJSON_AddArrayToObject(r, "tracks");
    int slots, slots_max;
    uint16_t ft8_track;
    fpga_track_capacity(&slots, &slots_max, &ft8_track);
    bool ft8_on_fpga = false;
    uint16_t s3ids[TRACKS_MAX];                               // the tracks on the S3's CW, RTTY and PSK decoders
    int ns3 = 0;
    xSemaphoreTake(s_mu, portMAX_DELAY);
    if (s_unread) load();                                     // a boot short of memory: again
    cJSON_AddStringToObject(r, "load", s_load_note);
    for (int i = 0; i < s_n; i++) {
        cJSON_AddItemToArray(a, to_json(&s_t[i], &s_rt[i]));
        if (s_t[i].id == ft8_track) ft8_on_fpga = s_t[i].engine == TRACK_ENG_FPGA;
        if (s_t[i].engine == TRACK_ENG_S3 && track_dec_running(s_t[i].id)) s3ids[ns3++] = s_t[i].id;
    }
    xSemaphoreGive(s_mu);
    cJSON *e = cJSON_AddObjectToObject(r, "engines");
    cJSON_AddBoolToObject(e, "s3", fpga_ft8_active());
    cJSON_AddBoolToObject(e, "fpga", fpga_ft8_active() && fpga_ldpc_present());
    // what each engine has, and has free: every decoder there is one mode at a fixed cost
    cJSON *c = cJSON_AddObjectToObject(r, "capacity"), *x;
    x = cJSON_AddObjectToObject(c, "slots");
    cJSON_AddNumberToObject(x, "used", slots); cJSON_AddNumberToObject(x, "max", slots_max);
    x = cJSON_AddObjectToObject(c, "s3");
    cJSON_AddNumberToObject(x, "used", track_dec_used()); cJSON_AddNumberToObject(x, "max", TRACK_DEC_MAX);
    cJSON_AddItemToObject(x, "types", cJSON_CreateStringArray((const char *[]){ "cw", "rtty", "psk" }, 3));
    cJSON *sa = cJSON_AddArrayToObject(x, "tracks");
    for (int k = 0; k < ns3; k++) cJSON_AddItemToArray(sa, cJSON_CreateNumber(s3ids[k]));
    // the FT8 channels (design 0.27: 3): a track each; channel 1's samples feed the deep pass, and the
    // FPGA engine runs there
    uint16_t chans[4] = { 0 };
    int nch = fpga_track_ft8_channels(chans, 4), chused = 0;
    for (int k = 0; k < nch; k++) chused += chans[k] != 0;
    x = cJSON_AddObjectToObject(c, "ft8");
    cJSON_AddNumberToObject(x, "used", chused); cJSON_AddNumberToObject(x, "max", nch);
    cJSON_AddNumberToObject(x, "track", ft8_track);
    cJSON *ca = cJSON_AddArrayToObject(x, "tracks");
    for (int k = 0; k < nch; k++) cJSON_AddItemToArray(ca, cJSON_CreateNumber(chans[k]));
    x = cJSON_AddObjectToObject(c, "fpga");
    cJSON_AddNumberToObject(x, "used", ft8_on_fpga ? 1 : 0); cJSON_AddNumberToObject(x, "max", fpga_ft8_active() && fpga_ldpc_present() ? 1 : 0);
    cJSON_AddItemToObject(x, "types", cJSON_CreateStringArray((const char *[]){ "ft8" }, 1));
    char *txt = cJSON_PrintUnformatted(r);
    cJSON_Delete(r);
    if (!txt) return httpd_resp_send_500(req);
    httpd_resp_set_type(req, "application/json");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    esp_err_t ret = httpd_resp_sendstr(req, txt);
    cJSON_free(txt);
    return ret;
}

static esp_err_t tracks_get(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    return send_list(req);
}

static esp_err_t tracks_post(httpd_req_t *req) {
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    char body[768] = { 0 };
    int len = req->content_len < sizeof body - 1 ? req->content_len : sizeof body - 1, got = 0;
    while (got < len) { int r = httpd_req_recv(req, body + got, len - got); if (r <= 0) break; got += r; }
    cJSON *o = cJSON_Parse(body);
    if (!o || !cJSON_IsObject(o)) { cJSON_Delete(o); return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "a JSON object"); }
    const cJSON *idj = cJSON_GetObjectItem(o, "id");
    int id = cJSON_IsNumber(idj) ? (int)idj->valuedouble : 0;
    const char *err = NULL;
    xSemaphoreTake(s_mu, portMAX_DELAY);
    if (s_unread) load();
    int at = -1;
    for (int i = 0; i < s_n; i++) if (s_t[i].id == id) at = i;
    if (id && at < 0) err = "no such track";
    else if (cJSON_IsTrue(cJSON_GetObjectItem(o, "delete"))) {
        memmove(&s_t[at], &s_t[at + 1], (s_n - at - 1) * sizeof *s_t);
        memmove(&s_rt[at], &s_rt[at + 1], (s_n - at - 1) * sizeof *s_rt);
        s_n--;
        save();
    } else {
        track_t t = at >= 0 ? s_t[at] : (track_t){ .type = "unknown", .active = true, .skip = true };
        if (at < 0 && s_n >= TRACKS_MAX) err = "12 tracks at most";
        else if (from_json(&t, o, &err)) {
            track_t was = at >= 0 ? s_t[at] : t;
            bool added = at < 0;
            if (added) { t.id = s_next_id; at = s_n++; s_rt[at] = (rt_t){ .slot = -1, .state = "starting" }; }
            s_t[at] = t;
            if (save()) { if (added) s_next_id++; }
            else {                                             // back as it was
                if (added) s_n--; else s_t[at] = was;
                err = s_unread ? "the stored tracks did not load: try again" : "too much to keep: shorter titles or fewer tracks";
            }
        }
    }
    xSemaphoreGive(s_mu);
    cJSON_Delete(o);
    if (err) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, err);
    return send_list(req);
}

void tracks_start(void) {
    s_mu = xSemaphoreCreateMutex();
    load();
    httpd_uri_t uris[] = {                                    // OPTIONS: http_control.c's /* (CORS)
        { .uri = "/tracks", .method = HTTP_GET, .handler = tracks_get },
        { .uri = "/tracks", .method = HTTP_POST, .handler = tracks_post },
    };
    for (size_t i = 0; i < sizeof uris / sizeof *uris; i++)
        if (ws_server_register_on(ws_server_get_httpd(), &uris[i]) != ESP_OK) ESP_LOGE(TAG, "could not register %s", uris[i].uri);
}
