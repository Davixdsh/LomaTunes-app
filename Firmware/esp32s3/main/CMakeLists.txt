idf_component_register(
    SRCS "main.cpp" "hardware.cpp" "settings.cpp" "audio_store.cpp" "box_api.cpp" "content_store.cpp" "ui.cpp" "font_latin.c"
    INCLUDE_DIRS "."
    PRIV_REQUIRES esp_lcd esp_driver_gpio esp_driver_i2c esp_driver_i2s
                  esp_driver_sdmmc fatfs sdmmc esp_wifi esp_netif esp_event
                  esp_http_server esp_timer nvs_flash json mbedtls esp_hw_support
)
