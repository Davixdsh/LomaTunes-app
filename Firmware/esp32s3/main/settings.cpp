#include "settings.hpp"
#include "hardware.hpp"

#include "nvs.h"

namespace box {
std::string nvs_string(const char *key, size_t capacity) {
    nvs_handle_t handle;
    if (nvs_open("loma_box", NVS_READONLY, &handle) != ESP_OK) return {};
    std::string value(capacity, '\0');
    const esp_err_t result = nvs_get_str(handle, key, value.data(), &capacity);
    nvs_close(handle);
    if (result != ESP_OK || capacity == 0) return {};
    value.resize(capacity - 1);
    return value;
}

std::string saved_token() { return nvs_string("phone_key", 33); }

bool save_token(const std::string &token) {
    nvs_handle_t nvs;
    if (nvs_open("loma_box", NVS_READWRITE, &nvs) != ESP_OK) return false;
    const bool saved = nvs_set_str(nvs, "phone_key", token.c_str()) == ESP_OK && nvs_commit(nvs) == ESP_OK;
    nvs_close(nvs);
    return saved;
}
} // namespace box
