// A boolean field of a small JSON request body, read without a parser: "key":true, "key" : false
// (any whitespace around the colon). The handlers' bodies are flat objects of a few fields.
#pragma once

#include <string.h>

// 1: true, 0: false, -1: absent or not a boolean.
static inline int json_flag(const char *body, const char *key) {
    size_t kl = strlen(key);
    for (const char *p = body; (p = strstr(p, key)) != NULL; p += kl) {
        if (p == body || p[-1] != '"' || p[kl] != '"') continue;   // the whole key, quoted
        const char *v = p + kl + 1;
        while (*v == ' ' || *v == '\t' || *v == '\r' || *v == '\n') v++;
        if (*v++ != ':') continue;                                  // a value with this text, not a key
        while (*v == ' ' || *v == '\t' || *v == '\r' || *v == '\n') v++;
        if (!strncmp(v, "true", 4)) return 1;
        if (!strncmp(v, "false", 5)) return 0;
        return -1;
    }
    return -1;
}
