set(box_main "../../main")
idf_component_register(
    SRCS "${box_main}/main.cpp" "${box_main}/audio_store.cpp" "${box_main}/box_api.cpp" "${box_main}/content_store.cpp"
         "${box_main}/ui.cpp" "${box_main}/font_latin.c" "${box_main}/settings.cpp"
         "hardware_qemu.cpp"
    INCLUDE_DIRS "${box_main}"
    PRIV_REQUIRES esp_driver_uart esp_eth esp_netif esp_event esp_lcd
                  fatfs wear_levelling esp_http_server esp_timer nvs_flash json mbedtls
)
