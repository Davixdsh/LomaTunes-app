#include "hardware.hpp"
#include "board.hpp"
#include "settings.hpp"

#include <algorithm>
#include <atomic>
#include <cstring>
#include <cstdio>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include "driver/gpio.h"
#include "driver/i2c_master.h"
#include "driver/i2s_std.h"
#include "esp_event.h"
#include "esp_lcd_panel_rgb.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_rom_gpio.h"
#include "soc/gpio_sig_map.h"
#include "esp_timer.h"
#include "esp_vfs_fat.h"
#include "esp_wifi.h"
#include "driver/sdmmc_host.h"
#include "nvs.h"

namespace box {
namespace {
constexpr char tag[] = "hardware";
i2s_chan_handle_t audio_channel;
uint32_t audio_rate = 48000;
bool audio_enabled;
i2c_master_bus_handle_t panel_bus;
i2c_master_dev_handle_t touch, expander;
constexpr uint8_t disp = 1U << board::lcd_disp_bit;
uint8_t expander_outputs;
esp_netif_t *station;
std::atomic<bool> have_credentials, has_ip;
bool wifi_started;
bool scanning;
std::atomic<bool> scan_finished;
WifiJoin join_state;
std::string pending_ssid, pending_password;
uint64_t join_deadline;

uint64_t millis() { return uint64_t(esp_timer_get_time()) / 1000; }

void wifi_event(void *, esp_event_base_t event, int32_t id, void *) {
    if (event == WIFI_EVENT && id == WIFI_EVENT_SCAN_DONE) scan_finished = true;
    if ((event == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) ||
        (event == IP_EVENT && id == IP_EVENT_STA_LOST_IP)) has_ip = false;
    if (event == IP_EVENT && id == IP_EVENT_STA_GOT_IP) has_ip = true;
}

bool configure_station(const std::string &ssid, const std::string &password) {
    if (!wifi_started || ssid.empty() || ssid.size() > 32 ||
        (!password.empty() && (password.size() < 8 || password.size() > 63))) return false;
    wifi_config_t config{};
    memcpy(config.sta.ssid, ssid.data(), ssid.size());
    memcpy(config.sta.password, password.data(), password.size());
    config.sta.threshold.authmode = password.empty() ? WIFI_AUTH_OPEN : WIFI_AUTH_WPA2_PSK;
    config.sta.pmf_cfg.capable = true;
    has_ip = false;
    esp_wifi_disconnect();
    if (esp_wifi_set_config(WIFI_IF_STA, &config) != ESP_OK) return false;
    have_credentials = true;
    esp_wifi_connect();
    return true;
}

bool expander_write(uint8_t reg, uint8_t value) {
    const uint8_t bytes[]{reg, value};
    return i2c_master_transmit(expander, bytes, sizeof(bytes), 30) == ESP_OK;
}

bool set_panel_outputs(uint8_t mask, uint8_t values) {
    const uint8_t next = (expander_outputs & ~mask) | (values & mask);
    if (!expander_write(1, next)) return false;
    expander_outputs = next;
    return true;
}

bool init_panel_bus() {
    i2c_master_bus_config_t config{};
    config.i2c_port = I2C_NUM_0;
    config.sda_io_num = gpio_num_t(board::touch_sda);
    config.scl_io_num = gpio_num_t(board::touch_scl);
    config.clk_source = I2C_CLK_SRC_DEFAULT;
    config.glitch_ignore_cnt = 7;
    if (i2c_new_master_bus(&config, &panel_bus) != ESP_OK) return false;

    i2c_device_config_t device{};
    device.dev_addr_length = I2C_ADDR_BIT_LEN_7;
    device.scl_speed_hz = 100000;
    device.device_address = board::io_expander_address;
    esp_err_t err = i2c_master_probe(panel_bus, device.device_address, 30);
    if (err == ESP_OK) err = i2c_master_bus_add_device(panel_bus, &device, &expander);
    // Carrega a saída baixa antes de habilitar o driver de DISP.
    if (err == ESP_OK && expander_write(1, 0) && expander_write(3, uint8_t(~disp))) {
        expander_outputs = 0;
        return true;
    }
    ESP_LOGE(tag, "Expansor I2C 0x%02x: %s", unsigned(device.device_address),
             err == ESP_OK ? "falha de configuração" : esp_err_to_name(err));
    if (expander) i2c_master_bus_rm_device(expander);
    i2c_del_master_bus(panel_bus);
    expander = nullptr;
    panel_bus = nullptr;
    return false;
}

bool touch_read(uint16_t reg, uint8_t *bytes, size_t size) {
    const uint8_t address[]{uint8_t(reg >> 8), uint8_t(reg)};
    return i2c_master_transmit_receive(touch, address, sizeof(address), bytes, size, 30) == ESP_OK;
}

void touch_clear() {
    const uint8_t clear[]{0x81, 0x4e, 0};
    i2c_master_transmit(touch, clear, sizeof(clear), 30);
}
} // namespace

bool mount_card() {
    sdmmc_host_t host = SDMMC_HOST_DEFAULT();
    host.max_freq_khz = SDMMC_FREQ_DEFAULT;
    sdmmc_slot_config_t slot = SDMMC_SLOT_CONFIG_DEFAULT();
    slot.width = 1;
    slot.clk = gpio_num_t(board::sd_clock);
    slot.cmd = gpio_num_t(board::sd_cmd);
    slot.d0 = gpio_num_t(board::sd_d0);
    esp_vfs_fat_sdmmc_mount_config_t cfg{};
    cfg.max_files = 6;
    cfg.format_if_mount_failed = false;
    sdmmc_card_t *card = nullptr;
    esp_err_t err = esp_vfs_fat_sdmmc_mount(board::sd_mount, &host, &slot, &cfg, &card);
    if (err != ESP_OK) {
        ESP_LOGW(tag, "microSD: %s", esp_err_to_name(err));
        return false;
    }
    ESP_LOGI(tag, "microSD montado em SDMMC de 1 bit.");
    return true;
}

bool init_audio() {
    i2s_chan_config_t cfg = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_AUTO, I2S_ROLE_MASTER);
    cfg.dma_desc_num = 6;
    cfg.dma_frame_num = 256;
    cfg.auto_clear = true;
    if (i2s_new_channel(&cfg, &audio_channel, nullptr) != ESP_OK) return false;
    i2s_std_config_t standard{};
    standard.clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG(audio_rate);
    standard.slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO);
    standard.gpio_cfg.mclk = I2S_GPIO_UNUSED;
    standard.gpio_cfg.bclk = gpio_num_t(board::audio_bclk);
    standard.gpio_cfg.ws = gpio_num_t(board::audio_ws);
    standard.gpio_cfg.dout = gpio_num_t(board::audio_dout);
    standard.gpio_cfg.din = I2S_GPIO_UNUSED;
    const auto err = i2s_channel_init_std_mode(audio_channel, &standard);
    if (err == ESP_OK) {
        ESP_LOGI(tag, "I2S Philips PCM16 configurado para MAX98357A.");
        return true;
    }
    ESP_LOGE(tag, "Configuração do I2S: %s", esp_err_to_name(err));
    i2s_del_channel(audio_channel);
    audio_channel = nullptr;
    return false;
}

bool write_audio(uint32_t rate, const int16_t *stereo, size_t frames) {
    if (!audio_channel) return false;
    if (rate != audio_rate) {
        if (audio_enabled && i2s_channel_disable(audio_channel) != ESP_OK) return false;
        audio_enabled = false;
        i2s_std_clk_config_t clock = I2S_STD_CLK_DEFAULT_CONFIG(rate);
        if (i2s_channel_reconfig_std_clock(audio_channel, &clock) != ESP_OK) return false;
        audio_rate = rate;
    }
    if (!audio_enabled) {
        if (i2s_channel_enable(audio_channel) != ESP_OK) return false;
        audio_enabled = true;
    }
    const size_t bytes = frames * sizeof(int16_t) * 2;
    size_t written = 0;
    return i2s_channel_write(audio_channel, stereo, bytes, &written, 500) == ESP_OK && written == bytes;
}

esp_lcd_panel_handle_t init_panel() {
    gpio_config_t backlight{};
    backlight.pin_bit_mask = 1ULL << board::lcd_backlight;
    backlight.mode = GPIO_MODE_OUTPUT;
    if (gpio_config(&backlight) != ESP_OK) return nullptr;
    gpio_set_level(gpio_num_t(board::lcd_backlight), !board::lcd_backlight_active_high);
    if (!init_panel_bus()) return nullptr;
    esp_lcd_rgb_panel_config_t panel{};
    panel.clk_src = LCD_CLK_SRC_DEFAULT;
    panel.timings.pclk_hz = board::lcd_pixel_clock_hz;
    panel.timings.h_res = board::lcd_width;
    panel.timings.v_res = board::lcd_height;
    panel.timings.hsync_pulse_width = board::lcd_hsync_pulse;
    panel.timings.hsync_back_porch = board::lcd_hsync_back;
    panel.timings.hsync_front_porch = board::lcd_hsync_front;
    panel.timings.vsync_pulse_width = board::lcd_vsync_pulse;
    panel.timings.vsync_back_porch = board::lcd_vsync_back;
    panel.timings.vsync_front_porch = board::lcd_vsync_front;
    panel.timings.flags.pclk_active_neg = board::lcd_clock_negative;
    panel.data_width = 16;
    panel.bits_per_pixel = 16;
    panel.num_fbs = 1;
    panel.bounce_buffer_size_px = board::lcd_width * 10;
    panel.dma_burst_size = 64;
    panel.hsync_gpio_num = board::lcd_hsync;
    panel.vsync_gpio_num = board::lcd_vsync;
    panel.de_gpio_num = board::lcd_de;
    panel.pclk_gpio_num = board::lcd_pclk;
    panel.disp_gpio_num = -1;
    panel.flags.fb_in_psram = true;
    std::copy(board::lcd_data.begin(), board::lcd_data.end(), panel.data_gpio_nums);
    esp_lcd_panel_handle_t handle = nullptr;
    esp_err_t err = esp_lcd_new_rgb_panel(&panel, &handle);
    if (err == ESP_OK) err = esp_lcd_panel_reset(handle);
    if (err == ESP_OK && !set_panel_outputs(disp, disp)) err = ESP_FAIL;
    if (err == ESP_OK) err = esp_lcd_panel_init(handle);
    if (err != ESP_OK) {
        set_panel_outputs(disp, 0);
        if (handle) esp_lcd_panel_del(handle);
        ESP_LOGE(tag, "LCD RGB: %s", esp_err_to_name(err));
        return nullptr;
    }
    if (board::lcd_de_active_low) {
        esp_rom_gpio_connect_out_signal(board::lcd_de, LCD_H_ENABLE_IDX, true, false);
    }
    return handle;
}

void draw_panel(esp_lcd_panel_handle_t panel, int x1, int y1, int x2, int y2, const void *pixels) {
    esp_lcd_panel_draw_bitmap(panel, x1, y1, x2, y2, pixels);
}

void enable_backlight() {
    vTaskDelay(pdMS_TO_TICKS(board::lcd_backlight_delay_ms) + 1);
    gpio_set_level(gpio_num_t(board::lcd_backlight), board::lcd_backlight_active_high);
}

bool init_touch() {
    if (!panel_bus) return false;
    const uint8_t reset = 1U << board::touch_reset_bit;
    const uint8_t interrupt = 1U << board::touch_int_bit;
    const uint8_t touch_pins = reset | interrupt;
    const uint8_t select = board::touch_address == 0x14 ? interrupt : 0;
    if (!set_panel_outputs(touch_pins, select) || !expander_write(3, uint8_t(~(disp | touch_pins)))) return false;
    vTaskDelay(pdMS_TO_TICKS(20));
    if (!set_panel_outputs(touch_pins, reset | select)) return false;
    vTaskDelay(pdMS_TO_TICKS(10));
    if (!set_panel_outputs(touch_pins, reset)) return false;
    vTaskDelay(pdMS_TO_TICKS(60));
    if (!expander_write(3, uint8_t(~(disp | reset)))) return false;
    i2c_device_config_t dev{};
    dev.dev_addr_length = I2C_ADDR_BIT_LEN_7;
    dev.scl_speed_hz = 100000;
    dev.device_address = board::touch_address;
    if (i2c_master_bus_add_device(panel_bus, &dev, &touch) != ESP_OK) return false;
    uint8_t product[4]{};
    if (!touch_read(0x8140, product, sizeof(product)) || memcmp(product, "911", 3) != 0) {
        ESP_LOGW(tag, "GT911 0x%02x: ID de produto indisponível ou incompatível.", unsigned(dev.device_address));
        return false;
    }
    ESP_LOGI(tag, "GT911 identificado em 0x%02x.", unsigned(dev.device_address));
    return true;
}

bool touch_position(int &x, int &y) {
    if (!touch) return false;
    static int old_x, old_y;
    static bool down;
    static uint64_t last_sample;
    uint8_t status;
    if (!touch_read(0x814e, &status, 1)) return false;
    if (status & 0x80) {
        last_sample = millis();
        uint8_t point[5]{};
        down = (status & 0x0f) && touch_read(0x814f, point, sizeof(point));
        if (down) {
            old_x = point[1] | (point[2] << 8);
            old_y = point[3] | (point[4] << 8);
            if (board::touch_swap_xy) std::swap(old_x, old_y);
            if (board::touch_mirror_x) old_x = board::lcd_width - 1 - old_x;
            if (board::touch_mirror_y) old_y = board::lcd_height - 1 - old_y;
        }
        touch_clear();
    }
    x = std::clamp(old_x, 0, board::lcd_width - 1);
    y = std::clamp(old_y, 0, board::lcd_height - 1);
    return down && millis() - last_sample < 150;
}

bool init_network() {
    esp_err_t err = esp_netif_init();
    if (err != ESP_OK) return false;
    err = esp_event_loop_create_default();
    if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) return false;
    station = esp_netif_create_default_wifi_sta();
    if (!station) return false;
    wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
    if (esp_wifi_init(&init) != ESP_OK || esp_wifi_set_storage(WIFI_STORAGE_RAM) != ESP_OK ||
        esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, wifi_event, nullptr) != ESP_OK ||
        esp_event_handler_register(IP_EVENT, ESP_EVENT_ANY_ID, wifi_event, nullptr) != ESP_OK ||
        esp_wifi_set_mode(WIFI_MODE_STA) != ESP_OK || esp_wifi_start() != ESP_OK) return false;
    wifi_started = true;
    const auto ssid = nvs_string("ssid", 33);
    if (!ssid.empty()) configure_station(ssid, nvs_string("wifi_pass", 64));
    return true;
}

bool start_wifi_scan() {
    if (!wifi_started || join_state == WifiJoin::connecting) return false;
    if (scanning) return true;
    scan_finished = false;
    wifi_scan_config_t scan{};
    scan.scan_type = WIFI_SCAN_TYPE_ACTIVE;
    scan.scan_time.active.min = 40;
    scan.scan_time.active.max = 120;
    scanning = esp_wifi_scan_start(&scan, false) == ESP_OK;
    return scanning;
}

WifiScan wifi_scan_result(std::vector<WifiNetwork> &results) {
    if (!scanning || !scan_finished.exchange(false)) return WifiScan::pending;
    scanning = false;
    static std::array<wifi_ap_record_t, 20> nearby{};
    uint16_t count = nearby.size();
    if (esp_wifi_scan_get_ap_records(&count, nearby.data()) != ESP_OK) {
        esp_wifi_clear_ap_list();
        return WifiScan::failed;
    }
    for (uint16_t i = 0; i < count; ++i) {
        const auto &ap = nearby[i];
        const auto *name = reinterpret_cast<const char *>(ap.ssid);
        std::string ssid(name, strnlen(name, sizeof(ap.ssid)));
        if (ssid.empty() || std::any_of(results.begin(), results.end(), [&](const WifiNetwork &network) {
            return network.ssid == ssid;
        })) continue;
        const bool secured = ap.authmode != WIFI_AUTH_OPEN;
        const bool supported = !secured || ap.authmode == WIFI_AUTH_WPA2_PSK ||
            ap.authmode == WIFI_AUTH_WPA_WPA2_PSK || ap.authmode == WIFI_AUTH_WPA3_PSK ||
            ap.authmode == WIFI_AUTH_WPA2_WPA3_PSK;
        results.push_back({std::move(ssid), ap.rssi, secured, supported});
    }
    return WifiScan::ready;
}

bool persist_network(const std::string &ssid, const std::string &password) {
    nvs_handle_t nvs;
    if (nvs_open("loma_box", NVS_READWRITE, &nvs) != ESP_OK) return false;
    const bool saved = nvs_set_str(nvs, "ssid", ssid.c_str()) == ESP_OK &&
        nvs_set_str(nvs, "wifi_pass", password.c_str()) == ESP_OK && nvs_commit(nvs) == ESP_OK;
    nvs_close(nvs);
    return saved;
}

bool save_network(const std::string &ssid, const std::string &password) {
    if (scanning || join_state == WifiJoin::connecting || !configure_station(ssid, password)) return false;
    pending_ssid = ssid;
    pending_password = password;
    join_deadline = millis() + 16000;
    join_state = WifiJoin::connecting;
    return true;
}

WifiJoin wifi_join_state() { return join_state; }

void tick_network() {
    static uint64_t next_try;
    const uint64_t now = millis();
    if (join_state == WifiJoin::connecting) {
        wifi_ap_record_t current{};
        const auto *connected_ssid = reinterpret_cast<const char *>(current.ssid);
        if (has_ip && esp_wifi_sta_get_ap_info(&current) == ESP_OK &&
            pending_ssid.compare(0, pending_ssid.size(), connected_ssid,
                                 strnlen(connected_ssid, sizeof(current.ssid))) == 0) {
            join_state = persist_network(pending_ssid, pending_password) ? WifiJoin::connected : WifiJoin::failed;
        } else if (now >= join_deadline) {
            join_state = WifiJoin::failed;
            have_credentials = false;
            esp_wifi_disconnect();
            const auto restored = nvs_string("ssid", 33);
            if (!restored.empty()) configure_station(restored, nvs_string("wifi_pass", 64));
        }
        if (join_state != WifiJoin::connecting) {
            pending_ssid.clear();
            pending_password.clear();
        }
        return;
    }
    if (!wifi_started || scanning || !have_credentials || has_ip || now < next_try) return;
    next_try = now + 15000;
    wifi_ap_record_t associated;
    if (esp_wifi_sta_get_ap_info(&associated) != ESP_OK) esp_wifi_connect();
}

std::string local_ip() {
    esp_netif_ip_info_t info{};
    if (!has_ip || !station || esp_netif_get_ip_info(station, &info) != ESP_OK || !info.ip.addr) return {};
    char ip[16];
    snprintf(ip, sizeof(ip), IPSTR, IP2STR(&info.ip));
    return ip;
}

} // namespace box
