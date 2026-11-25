#include "board.hpp"
#include "box_api.hpp"
#include "hardware.hpp"

#include <algorithm>
#include <cstdio>
#include <cstring>

#include "driver/uart.h"
#include "esp_check.h"
#include "esp_eth.h"
#include "esp_eth_netif_glue.h"
#include "esp_event.h"
#include "esp_lcd_qemu_rgb.h"
#include "esp_netif.h"
#include "esp_vfs_fat.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "lvgl.h"

namespace box {
namespace {
constexpr char tag[] = "loma_qemu";
constexpr uart_port_t console = UART_NUM_0;
esp_netif_t *netif;
uint32_t *video_ram;
bool console_ready;
int touch_x, touch_y;
enum class Touch {idle, press, release};
Touch touch;

struct AudioStats {
    uint64_t frames{};
    int64_t total{};
    uint32_t rate{};
    bool dual_mono = true;
};

std::mutex stats_mutex;
AudioStats stats;

void status() {
    const auto ip = local_ip();
    auto &box = runtime();
    std::lock_guard lock(box.mutex);
    std::lock_guard stats_lock(stats_mutex);
    const auto *pin = now_ms() < box.pin_until && !box.pin.empty() ? box.pin.c_str() : "-";
    const auto &catalog = box.content.catalog();
    const auto lyric_count = box.active_lyrics ? box.active_lyrics->lines.size() : 0;
    std::printf("QEMU_STATE ip=%s pin=%s live=%d sd=%d saved=%zu frames=%llu sum=%lld rate=%lu mono=%d touch=%d"
                " catalog=%s results=%zu lyrics=%zu pending=%d recommendations=%zu\n",
                ip.empty() ? "-" : ip.c_str(), pin, box.live(), box.store.ready(), box.store.library().size(),
                static_cast<unsigned long long>(stats.frames), static_cast<long long>(stats.total),
                static_cast<unsigned long>(stats.rate), stats.dual_mono, touch != Touch::idle,
                catalog ? catalog->revision.c_str() : "-", box.results.size(), lyric_count,
                box.request.type != RequestType::none,
                box.active_recommendations ? box.active_recommendations->size() : 0);
    std::fflush(stdout);
}

void console_command(const char *line) {
    int x, y;
    char trailing;
    if (std::strcmp(line, "status") == 0) {
        status();
    } else if (std::sscanf(line, "tap %d %d %c", &x, &y, &trailing) == 2 &&
               x >= 0 && x < board::lcd_width && y >= 0 && y < board::lcd_height) {
        touch_x = x;
        touch_y = y;
        touch = Touch::press;
    } else if (*line) {
        std::puts("QEMU: status | tap X Y");
        std::fflush(stdout);
    }
}

esp_err_t start_ethernet() {
    ESP_RETURN_ON_ERROR(esp_netif_init(), tag, "netif");
    ESP_RETURN_ON_ERROR(esp_event_loop_create_default(), tag, "event loop");
    esp_netif_config_t config = ESP_NETIF_DEFAULT_ETH();
    netif = esp_netif_new(&config);
    ESP_RETURN_ON_FALSE(netif, ESP_ERR_NO_MEM, tag, "Ethernet netif");
    eth_mac_config_t mac_config = ETH_MAC_DEFAULT_CONFIG();
    eth_phy_config_t phy_config = ETH_PHY_DEFAULT_CONFIG();
    phy_config.autonego_timeout_ms = 100;
    auto *mac = esp_eth_mac_new_openeth(&mac_config);
    auto *phy = esp_eth_phy_new_dp83848(&phy_config);
    ESP_RETURN_ON_FALSE(mac && phy, ESP_ERR_NO_MEM, tag, "MAC/PHY");
    esp_eth_config_t eth = ETH_DEFAULT_CONFIG(mac, phy);
    esp_eth_handle_t handle = nullptr;
    ESP_RETURN_ON_ERROR(esp_eth_driver_install(&eth, &handle), tag, "Ethernet driver");
    uint8_t address[]{0x52, 0x54, 0x00, 0x12, 0x34, 0x56};
    ESP_RETURN_ON_ERROR(esp_eth_ioctl(handle, ETH_CMD_S_MAC_ADDR, address), tag, "MAC address");
    auto glue = esp_eth_new_netif_glue(handle);
    ESP_RETURN_ON_FALSE(glue, ESP_ERR_NO_MEM, tag, "Ethernet netif glue");
    ESP_RETURN_ON_ERROR(esp_netif_attach(netif, glue), tag, "attach");
    return esp_eth_start(handle);
}
}

bool mount_card() {
    esp_vfs_fat_mount_config_t config{};
    config.max_files = 6;
    config.format_if_mount_failed = true; // Partição exclusiva da bancada virtual.
    static wl_handle_t handle;
    const auto err = esp_vfs_fat_spiflash_mount_rw_wl(board::sd_mount, "card", &config, &handle);
    if (err != ESP_OK) ESP_LOGE(tag, "FAT virtual: %s", esp_err_to_name(err));
    return err == ESP_OK;
}

bool init_audio() { return true; }

bool write_audio(uint32_t rate, const int16_t *stereo, size_t frames) {
    if (!Format{rate, 2}.valid() || !stereo || !frames) return false;
    int64_t sum = 0;
    bool dual_mono = true;
    for (size_t i = 0; i < frames; ++i) {
        sum += stereo[2 * i] + stereo[2 * i + 1];
        dual_mono &= stereo[2 * i] == stereo[2 * i + 1];
    }
    {
        std::lock_guard lock(stats_mutex);
        stats.frames += frames;
        stats.total += sum;
        stats.rate = rate;
        stats.dual_mono &= dual_mono;
    }
    const auto duration_ms = static_cast<TickType_t>((frames * 1000 + rate - 1) / rate);
    vTaskDelay(std::max<TickType_t>(1, pdMS_TO_TICKS(duration_ms)));
    return true;
}

esp_lcd_panel_handle_t init_panel() {
    const esp_lcd_rgb_qemu_config_t config{board::lcd_width, board::lcd_height, RGB_QEMU_BPP_32};
    esp_lcd_panel_handle_t panel = nullptr;
    void *framebuffer = nullptr;
    auto err = esp_lcd_new_rgb_qemu(&config, &panel);
    if (err == ESP_OK) err = esp_lcd_panel_init(panel);
    if (err == ESP_OK) err = esp_lcd_rgb_qemu_get_frame_buffer(panel, &framebuffer);
    if (err == ESP_OK && framebuffer) {
        video_ram = static_cast<uint32_t *>(framebuffer);
        return panel;
    }
    if (panel) esp_lcd_panel_del(panel);
    ESP_LOGE(tag, "LCD virtual: %s", esp_err_to_name(err));
    return nullptr;
}

void draw_panel(esp_lcd_panel_handle_t panel, int x1, int y1, int x2, int y2, const void *pixels) {
    // O controlador virtual lê da própria VRAM. O buffer RGB565 da LVGL está na PSRAM.
    const auto size = static_cast<size_t>((x2 - x1) * (y2 - y1));
    const auto *colors = static_cast<const lv_color_t *>(pixels);
    for (size_t i = 0; i < size; ++i) video_ram[i] = lv_color_to32(colors[i]);
    esp_lcd_panel_draw_bitmap(panel, x1, y1, x2, y2, video_ram);
}

void enable_backlight() {}
bool init_touch() { return console_ready; }
bool touch_position(int &x, int &y) {
    x = touch_x;
    y = touch_y;
    // Preserve the press until LVGL polls it, then release on its next poll.
    const bool down = touch == Touch::press;
    touch = down ? Touch::release : Touch::idle;
    return down;
}

bool init_network() {
    console_ready = uart_driver_install(console, 256, 0, 0, nullptr, 0) == ESP_OK;
    const auto err = start_ethernet();
    if (err != ESP_OK) ESP_LOGE(tag, "Ethernet virtual: %s", esp_err_to_name(err));
    return err == ESP_OK;
}

bool start_wifi_scan() { return true; }

WifiScan wifi_scan_result(std::vector<WifiNetwork> &results) {
    results = {{"Wi-Fi de teste", -41, true, true}, {"Rede aberta de teste", -63, false, true}};
    return WifiScan::virtual_network;
}

bool save_network(const std::string &, const std::string &) { return false; }
WifiJoin wifi_join_state() { return WifiJoin::idle; }

void tick_network() {
    if (!console_ready) return;
    static char line[64];
    static size_t used = 0;
    static bool overflow = false;
    uint8_t bytes[32];
    const auto size = uart_read_bytes(console, bytes, sizeof(bytes), 0);
    for (int i = 0; i < size; ++i) {
        const char c = bytes[i];
        if (c == '\n' || c == '\r') {
            if (!overflow) {
                line[used] = '\0';
                console_command(line);
            }
            used = 0;
            overflow = false;
        } else if (used < sizeof(line) - 1) {
            line[used++] = c;
        } else {
            overflow = true;
        }
    }
}

std::string local_ip() {
    esp_netif_ip_info_t info{};
    if (!netif || esp_netif_get_ip_info(netif, &info) != ESP_OK || !info.ip.addr) return {};
    char ip[16];
    std::snprintf(ip, sizeof(ip), IPSTR, IP2STR(&info.ip));
    return ip;
}
} // namespace box
