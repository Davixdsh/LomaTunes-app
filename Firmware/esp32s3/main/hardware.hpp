#pragma once

#include "audio_store.hpp"
#include <string>
#include "esp_lcd_panel_ops.h"

namespace box {
bool mount_card();
bool init_audio();
bool write_audio(uint32_t rate, const int16_t *stereo, size_t frames);
esp_lcd_panel_handle_t init_panel();
void draw_panel(esp_lcd_panel_handle_t panel, int x1, int y1, int x2, int y2, const void *pixels);
void enable_backlight();
bool init_touch();
bool touch_position(int &x, int &y);
struct WifiNetwork {
    std::string ssid;
    int rssi;
    bool secured;
    bool supported;
};
enum class WifiScan { pending, ready, failed, virtual_network };
enum class WifiJoin { idle, connecting, connected, failed };
bool init_network();
bool start_wifi_scan();
WifiScan wifi_scan_result(std::vector<WifiNetwork> &results);
bool save_network(const std::string &ssid, const std::string &password);
WifiJoin wifi_join_state();
void tick_network();
std::string local_ip();
std::string saved_token();
bool save_token(const std::string &token);
}
