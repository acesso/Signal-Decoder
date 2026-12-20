// A task with its stack where caps says (PSRAM, mostly), tried again for up to 10 s while it fails:
// FreeRTOS keeps every task's control block in internal RAM, and the end of bringup has next to
// none (a task refused there stayed missing: the tracking slots, the FPGA monitor, 2026-12-19).
#pragma once
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/task.h"

static inline BaseType_t task_create_caps(TaskFunction_t fn, const char *name, uint32_t stack, void *arg,
                                          UBaseType_t prio, TaskHandle_t *handle, BaseType_t core, UBaseType_t caps) {
    for (int i = 0; i < 50; i++) {
        if (xTaskCreatePinnedToCoreWithCaps(fn, name, stack, arg, prio, handle, core, caps) == pdPASS) {
            if (i) ESP_LOGW("task_util", "%s: created after %d tries (internal RAM short)", name, i + 1);
            return pdPASS;
        }
        vTaskDelay(pdMS_TO_TICKS(200));
    }
    return pdFAIL;
}
