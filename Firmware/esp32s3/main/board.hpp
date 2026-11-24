#pragma once

#include <array>
#include <cstddef>

namespace board {
// Kingtech PV05034H0140F-CT V1.0, modo DE. Perfil para a primeira bancada.
constexpr int lcd_width = 800;
constexpr int lcd_height = 480;
constexpr int lcd_pixel_clock_hz = 25'000'000;
// Em modo DE, os 8 ciclos/linhas antes da região ativa incluem o pulso interno.
constexpr int lcd_hsync_pulse = 4, lcd_hsync_back = 4, lcd_hsync_front = 8;
constexpr int lcd_vsync_pulse = 4, lcd_vsync_back = 4, lcd_vsync_front = 8;
constexpr bool lcd_clock_negative = false;
constexpr bool lcd_de_active_low = false;
// HSYNC e VSYNC do FPC são ligados ao VSS no modo DE.
constexpr int lcd_pclk = 40, lcd_de = 41, lcd_hsync = -1, lcd_vsync = -1;
constexpr int lcd_backlight = 44;
constexpr int lcd_backlight_delay_ms = 250;
constexpr bool lcd_backlight_active_high = true;
// Índices D0..D15 correspondem a B3..B7, G2..G7, R3..R7.
constexpr std::array<int, 16> lcd_data{4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 21};

constexpr int touch_sda = 1, touch_scl = 2;
constexpr int touch_address = 0x5d, io_expander_address = 0x20;
constexpr int touch_reset_bit = 0, touch_int_bit = 1;
constexpr int lcd_disp_bit = 2;
constexpr bool touch_swap_xy = false, touch_mirror_x = false, touch_mirror_y = false;

constexpr int audio_bclk = 38, audio_ws = 39, audio_dout = 42;
constexpr int sd_clock = 43, sd_cmd = 47, sd_d0 = 48;
constexpr int usb_dm = 19, usb_dp = 20, boot = 0;
constexpr char sd_mount[] = "/sd";
constexpr char audio_directory[] = "/sd/lomatunes";

constexpr bool valid_pins() {
    std::array<bool, 49> used{};
    const auto take = [&used](int pin) {
        if (pin < 0) return true;
        if (pin >= static_cast<int>(used.size()) || used[pin] || pin == 3 ||
            (pin >= 22 && pin <= 37) || pin == 45 || pin == 46) return false;
        used[pin] = true;
        return true;
    };
    for (int pin : lcd_data) if (!take(pin)) return false;
    for (int pin : {lcd_pclk, lcd_de, lcd_hsync, lcd_vsync, lcd_backlight,
                    touch_sda, touch_scl, audio_bclk, audio_ws, audio_dout,
                    sd_clock, sd_cmd, sd_d0, usb_dm, usb_dp, boot}) {
        if (!take(pin)) return false;
    }
    return true;
}
static_assert(valid_pins(), "Perfil com GPIO duplicado ou reservado.");
}
