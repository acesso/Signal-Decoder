// Force-included into the ft8_lib sources (CMakeLists.txt): their malloc and
// calloc go to PSRAM. Plain malloc() on this board only takes internal RAM
// (CONFIG_SPIRAM_USE_CAPS_ALLOC), which has ~30 KB free, and the FT8
// spectrogram alone is ~170 KB. free() releases either kind.
#pragma once
#include <stdlib.h>
#include "esp_heap_caps.h"

#define malloc(n)    heap_caps_malloc((n), MALLOC_CAP_SPIRAM)
#define calloc(n, s) heap_caps_calloc((n), (s), MALLOC_CAP_SPIRAM)
