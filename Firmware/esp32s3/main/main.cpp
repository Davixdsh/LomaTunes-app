#include "box_api.hpp"
#include "hardware.hpp"
#include "ui.hpp"

#include "esp_log.h"
#include "esp_random.h"
#include "nvs_flash.h"
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>

extern "C" void app_main() {
    auto &box = box::runtime();
    esp_err_t nvs = nvs_flash_init();
    if (nvs == ESP_ERR_NVS_NO_FREE_PAGES || nvs == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        if (nvs_flash_erase() == ESP_OK) nvs = nvs_flash_init();
    }
    if (nvs != ESP_OK) ESP_LOGE("loma", "Falha no armazenamento de configuração.");
    if (box::mount_card()) {
        if (!box.store.init()) ESP_LOGE("loma", "Falha na pasta de músicas.");
        if (!box.content.init()) ESP_LOGE("loma", "Falha no cache de conteúdo.");
    }
    box.audio_ready = box::init_audio();
    bool network_ready = box::init_network();
    box.sequence = esp_random() & 0x7fffffffU;
    box.token = box::saved_token();
    if (!box::start_audio_task()) box.audio_ready = false;
    if (!network_ready || !box::start_api()) ESP_LOGE("loma", "API local indisponível.");
    const bool ui_ready = box::init_ui();
    if (!ui_ready) ESP_LOGE("loma", "LCD indisponível. Confira o perfil em board.hpp.");
    while (true) {
        box::tick_network();
        if (ui_ready) box::tick_ui();
        vTaskDelay(pdMS_TO_TICKS(10));
    }
}
