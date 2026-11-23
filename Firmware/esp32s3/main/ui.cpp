#include "ui.hpp"
#include "board.hpp"
#include "box_api.hpp"
#include "hardware.hpp"

#include <algorithm>
#include <cstring>
#include <string>
#include <vector>
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "lvgl.h"

extern "C" {
extern const lv_font_t loma_latin_14, loma_latin_20, loma_latin_28, loma_latin_36;
}

namespace box {
namespace {
constexpr uint32_t ink = 0x101619, surface = 0x1b2426, edge = 0x2e3b3c;
constexpr uint32_t accent = 0x75e0b3, light = 0xf3fbf6, muted = 0xaac0b9;
constexpr uint32_t warm = 0xf2bb78;
lv_font_t font_14, font_20, font_28, font_36;
constexpr int width = board::lcd_width, height = board::lcd_height;
esp_lcd_panel_handle_t panel;
bool touch_ready;
lv_obj_t *screen, *tabs, *phone_status, *now_title, *now_artist, *now_status, *progress;
lv_obj_t *pause_label, *volume_label, *results_list, *library_list, *query, *keyboard, *search_status;
lv_obj_t *ssid_field, *pass_field, *network_status, *pair_status, *hardware_status, *library_caption;
constexpr size_t tracks_per_page = 10;
size_t library_page = 0;
size_t library_count = 0;
bool reload_library = true;
std::vector<Track> rendered_tracks;
uint32_t rendered_results = UINT32_MAX;
std::vector<std::string> rendered_library;
std::string pending_removal;

void set_text(lv_obj_t *label, const std::string &text) {
    if (text != lv_label_get_text(label)) lv_label_set_text(label, text.c_str());
}

lv_obj_t *label(lv_obj_t *parent, const char *text, const lv_font_t *font, uint32_t color) {
    auto *object = lv_label_create(parent);
    lv_obj_set_style_text_font(object, font, 0);
    lv_obj_set_style_text_color(object, lv_color_hex(color), 0);
    lv_label_set_text(object, text);
    return object;
}

lv_obj_t *button(lv_obj_t *parent, const char *text, int w, lv_event_cb_t action,
                 void *user = nullptr, bool primary = false) {
    auto *object = lv_btn_create(parent);
    lv_obj_set_size(object, w, 44);
    lv_obj_set_style_radius(object, 10, 0);
    lv_obj_set_style_shadow_width(object, 0, 0);
    lv_obj_set_style_bg_color(object, lv_color_hex(primary ? accent : surface), 0);
    lv_obj_set_style_border_width(object, primary ? 0 : 1, 0);
    lv_obj_set_style_border_color(object, lv_color_hex(edge), 0);
    lv_obj_center(label(object, text, &font_20, primary ? ink : light));
    lv_obj_add_event_cb(object, action, LV_EVENT_CLICKED, user);
    return object;
}

void flush(lv_disp_drv_t *driver, const lv_area_t *area, lv_color_t *colors) {
    esp_lcd_panel_draw_bitmap(panel, area->x1, area->y1, area->x2 + 1, area->y2 + 1, colors);
    lv_disp_flush_ready(driver);
}

void pointer(lv_indev_drv_t *, lv_indev_data_t *data) {
    int x{}, y{};
    const bool down = touch_position(x, y);
    data->state = down ? LV_INDEV_STATE_PRESSED : LV_INDEV_STATE_RELEASED;
    if (down) { data->point.x = x; data->point.y = y; }
}

void hide_keyboard() {
    lv_keyboard_set_textarea(keyboard, nullptr);
    lv_obj_add_flag(keyboard, LV_OBJ_FLAG_HIDDEN);
}
lv_obj_t *field(lv_obj_t *parent, const char *placeholder, int x, int y, int w, int max_size, bool password = false) {
    auto *object = lv_textarea_create(parent);
    lv_obj_set_pos(object, x, y);
    lv_obj_set_size(object, w, 54);
    lv_obj_set_style_bg_color(object, lv_color_hex(surface), 0);
    lv_obj_set_style_border_color(object, lv_color_hex(edge), 0);
    lv_obj_set_style_text_color(object, lv_color_hex(light), 0);
    lv_obj_set_style_text_font(object, &font_20, 0);
    lv_textarea_set_one_line(object, true);
    lv_textarea_set_max_length(object, max_size);
    lv_textarea_set_password_mode(object, password);
    lv_textarea_set_placeholder_text(object, placeholder);
    lv_obj_add_event_cb(object, [](lv_event_t *e) {
        lv_keyboard_set_textarea(keyboard, lv_event_get_target(e));
        lv_obj_clear_flag(keyboard, LV_OBJ_FLAG_HIDDEN);
        lv_obj_move_foreground(keyboard);
    }, LV_EVENT_CLICKED, nullptr);
    return object;
}
void search() {
    hide_keyboard();
    auto &box = runtime();
    std::lock_guard lock(box.mutex);
    box.queue_search(lv_textarea_get_text(query));
}

lv_obj_t *new_list(lv_obj_t *parent, int y, int h) {
    auto *list = lv_obj_create(parent);
    lv_obj_set_pos(list, 0, y);
    lv_obj_set_size(list, LV_PCT(100), h);
    lv_obj_set_style_bg_opa(list, LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_width(list, 0, 0);
    lv_obj_set_style_pad_all(list, 0, 0);
    lv_obj_set_style_pad_row(list, 8, 0);
    lv_obj_set_flex_flow(list, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_scroll_dir(list, LV_DIR_VER);
    return list;
}

void add_track_row(lv_obj_t *list, const Track &track, size_t index, lv_event_cb_t action) {
    auto *row = lv_btn_create(list);
    lv_obj_set_size(row, LV_PCT(98), 55);
    lv_obj_set_style_radius(row, 8, 0);
    lv_obj_set_style_shadow_width(row, 0, 0);
    lv_obj_set_style_bg_color(row, lv_color_hex(surface), 0);
    auto *title = label(row, track.title.c_str(), &font_20, light);
    lv_label_set_long_mode(title, LV_LABEL_LONG_DOT);
    lv_obj_set_width(title, LV_PCT(95));
    lv_obj_align(title, LV_ALIGN_TOP_LEFT, 0, 1);
    auto *artist = label(row, track.artist.c_str(), &font_14, muted);
    lv_label_set_long_mode(artist, LV_LABEL_LONG_DOT);
    lv_obj_set_width(artist, LV_PCT(95));
    lv_obj_align(artist, LV_ALIGN_BOTTOM_LEFT, 0, -1);
    lv_obj_add_event_cb(row, action, LV_EVENT_CLICKED, reinterpret_cast<void *>(index + 1));
}

void play_result(lv_event_t *e) {
    const auto index = reinterpret_cast<size_t>(lv_event_get_user_data(e)) - 1;
    auto &box = runtime();
    std::lock_guard lock(box.mutex);
    if (index >= rendered_tracks.size()) return;
    box.queue_track(rendered_tracks[index]);
    if (box.notice != phone_unavailable) lv_tabview_set_act(tabs, 0, LV_ANIM_OFF);
}
void play_saved(lv_event_t *e) {
    const auto index = reinterpret_cast<size_t>(lv_event_get_user_data(e)) - 1;
    if (index >= rendered_library.size()) return;
    auto &box = runtime();
    std::lock_guard lock(box.mutex);
    if (const auto *item = box.store.find(rendered_library[index])) {
        box.play(*item, false);
        lv_tabview_set_act(tabs, 0, LV_ANIM_OFF);
    }
}
void confirm_erase(lv_event_t *e) {
    const auto index = reinterpret_cast<size_t>(lv_event_get_user_data(e)) - 1;
    if (index >= rendered_library.size()) return;
    pending_removal = rendered_library[index];
    static const char *buttons[] = {"Cancelar", "Apagar", ""};
    auto *dialog = lv_msgbox_create(nullptr, "Apagar faixa?", "Remover esta faixa do microSD.", buttons, false);
    lv_obj_center(dialog);
    lv_obj_add_event_cb(lv_msgbox_get_btns(dialog), [](lv_event_t *event) {
        auto *matrix = lv_event_get_target(event);
        auto *box_dialog = static_cast<lv_obj_t *>(lv_event_get_user_data(event));
        if (lv_btnmatrix_get_selected_btn(matrix) == 1) {
            auto &box = runtime();
            std::lock_guard lock(box.mutex);
            if (box.store.erase(pending_removal) && box.player.track.id == pending_removal) box.stop();
        }
        pending_removal.clear();
        lv_msgbox_close_async(box_dialog);
    }, LV_EVENT_VALUE_CHANGED, dialog);
}

void setup_now(lv_obj_t *tab) {
    now_title = label(tab, "Escolha uma música", &font_36, light);
    lv_obj_set_width(now_title, 720);
    lv_label_set_long_mode(now_title, LV_LABEL_LONG_DOT);
    now_artist = label(tab, "", &font_20, muted);
    lv_obj_set_pos(now_artist, 0, 50);
    lv_obj_set_width(now_artist, 720);
    lv_label_set_long_mode(now_artist, LV_LABEL_LONG_DOT);
    now_status = label(tab, "", &font_20, warm);
    lv_obj_set_pos(now_status, 0, 91);
    lv_obj_set_width(now_status, 720);
    progress = lv_bar_create(tab);
    lv_obj_set_pos(progress, 0, 144);
    lv_obj_set_size(progress, 720, 8);
    lv_obj_set_style_bg_color(progress, lv_color_hex(edge), LV_PART_MAIN);
    lv_obj_set_style_bg_color(progress, lv_color_hex(accent), LV_PART_INDICATOR);

    auto *pause = button(tab, "Pausar", 140, [](lv_event_t *) {
        auto &box = runtime();
        std::lock_guard lock(box.mutex);
        if (!box.player.track.id.empty()) box.player.paused = !box.player.paused;
    }, nullptr, true);
    pause_label = lv_obj_get_child(pause, 0);
    lv_obj_set_pos(pause, 0, 176);
    auto *stop = button(tab, "Parar", 115, [](lv_event_t *) {
        auto &box = runtime();
        std::lock_guard lock(box.mutex);
        box.stop();
        box.notice.clear();
    });
    lv_obj_set_pos(stop, 154, 176);
    volume_label = label(tab, "Volume 55%", &font_20, light);
    lv_obj_set_pos(volume_label, 400, 169);
    auto *volume = lv_slider_create(tab);
    lv_obj_set_pos(volume, 400, 207);
    lv_obj_set_size(volume, 302, 8);
    lv_slider_set_value(volume, 55, LV_ANIM_OFF);
    lv_obj_set_style_bg_color(volume, lv_color_hex(accent), LV_PART_INDICATOR);
    lv_obj_set_style_bg_color(volume, lv_color_hex(accent), LV_PART_KNOB);
    lv_obj_add_event_cb(volume, [](lv_event_t *e) {
        const auto value = lv_slider_get_value(lv_event_get_target(e));
        auto &box = runtime();
        std::lock_guard lock(box.mutex);
        box.volume = value;
        set_text(volume_label, "Volume " + std::to_string(value) + "%");
    }, LV_EVENT_VALUE_CHANGED, nullptr);
}

void setup_search(lv_obj_t *tab) {
    query = field(tab, "Nome da música no YouTube Music", 0, 0, 558, 100);
    lv_obj_set_pos(button(tab, "Buscar", 140, [](lv_event_t *) { search(); }, nullptr, true), 578, 4);
    search_status = label(tab, "", &font_14, muted);
    lv_obj_set_pos(search_status, 1, 64);
    lv_obj_set_width(search_status, 715);
    lv_label_set_long_mode(search_status, LV_LABEL_LONG_DOT);
    results_list = new_list(tab, 92, 229);
}

void setup_library(lv_obj_t *tab) {
    library_caption = label(tab, "", &font_20, muted);
    library_list = new_list(tab, 34, 236);
    auto *previous = button(tab, "Anterior", 130, [](lv_event_t *) {
        if (library_page) { --library_page; reload_library = true; }
    });
    lv_obj_set_pos(previous, 0, 273);
    auto *next = button(tab, "Próxima", 130, [](lv_event_t *) {
        if ((library_page + 1) * tracks_per_page < library_count) {
            ++library_page;
            reload_library = true;
        }
    });
    lv_obj_set_pos(next, 145, 273);
}

void setup_settings(lv_obj_t *tab) {
    ssid_field = field(tab, "Nome da rede Wi-Fi", 0, 0, 345, 32);
    pass_field = field(tab, "Senha da rede Wi-Fi", 360, 0, 355, 63, true);
    auto *join = button(tab, "Conectar ao Wi-Fi", 220, [](lv_event_t *) {
        hide_keyboard();
        const bool saved = save_network(lv_textarea_get_text(ssid_field), lv_textarea_get_text(pass_field));
        const auto message = saved ? "Conectando ao Wi-Fi..." : "Confira o nome e a senha do Wi-Fi.";
        auto &box = runtime();
        std::lock_guard lock(box.mutex);
        box.notice = message;
        if (saved) lv_textarea_set_text(pass_field, "");
    }, nullptr, true);
    lv_obj_set_pos(join, 0, 70);
    network_status = label(tab, "", &font_20, muted);
    lv_obj_set_pos(network_status, 240, 80);
    lv_obj_set_width(network_status, 476);
    auto *pair = button(tab, "Parear celular", 220, [](lv_event_t *) {
        auto &box = runtime();
        std::lock_guard lock(box.mutex);
        if (!local_ip().empty()) box.open_pairing();
    });
    lv_obj_set_pos(pair, 0, 136);
    pair_status = label(tab, "", &font_20, accent);
    lv_obj_set_pos(pair_status, 240, 147);
    lv_obj_set_width(pair_status, 476);
    hardware_status = label(tab, "", &font_14, muted);
    lv_obj_set_pos(hardware_status, 0, 205);
    lv_obj_set_width(hardware_status, 714);
    auto *test = button(tab, "Teste de tela e som", 245, [](lv_event_t *) {
        {
            auto &box = runtime();
            std::lock_guard lock(box.mutex);
            if (box.player.track.id.empty()) box.audio_test = true;
        }
        auto *preview = lv_obj_create(lv_layer_top());
        lv_obj_set_size(preview, width, height);
        lv_obj_set_pos(preview, 0, 0);
        lv_obj_set_style_pad_all(preview, 0, 0);
        lv_obj_set_style_border_width(preview, 0, 0);
        lv_obj_clear_flag(preview, LV_OBJ_FLAG_SCROLLABLE);
        constexpr uint32_t colors[]{0xff0000, 0x00ff00, 0x0000ff, 0xffffff, 0x000000};
        for (int i = 0; i < 5; ++i) {
            auto *bar = lv_obj_create(preview);
            lv_obj_set_size(bar, width / 5, height - 62);
            lv_obj_set_pos(bar, i * width / 5, 0);
            lv_obj_set_style_radius(bar, 0, 0);
            lv_obj_set_style_border_width(bar, 0, 0);
            lv_obj_set_style_bg_color(bar, lv_color_hex(colors[i]), 0);
        }
        auto *close = button(preview, "Fechar teste", 180, [](lv_event_t *e) {
            lv_obj_del_async(static_cast<lv_obj_t *>(lv_event_get_user_data(e)));
        }, preview);
        lv_obj_align(close, LV_ALIGN_BOTTOM_MID, 0, -8);
    });
    lv_obj_set_pos(test, 0, 238);
}

void refresh() {
    auto &box = runtime();
    bool live, mounted, audio, paused;
    uint32_t version;
    int percent = 0;
    std::string title, artist, notice, pair_code;
    std::vector<Track> results, saved;
    std::vector<std::string> ids;
    {
        std::lock_guard lock(box.mutex);
        live = box.live();
        mounted = box.store.ready();
        audio = box.audio_ready;
        notice = box.notice;
        paused = box.player.paused;
        if (box.player.buffering && notice.empty()) notice = "Aguardando mais áudio do celular...";
        title = box.player.track.title;
        artist = box.player.track.artist;
        const auto *item = box.store.find(box.player.track.id);
        if (item && item->bytes) percent = static_cast<int>(100ULL * box.player.position / item->bytes);
        if (now_ms() < box.pin_until && box.pin_attempts < 5) pair_code = box.pin;
        version = box.results_version;
        if (version != rendered_results) results = box.results;
        const auto &all = box.store.library();
        library_count = all.size();
        if (library_page > 0 && library_page * tracks_per_page >= all.size()) --library_page;
        const size_t first = library_page * tracks_per_page;
        const size_t end = std::min(first + tracks_per_page, all.size());
        for (size_t i = first; i < end; ++i) ids.push_back(all[i].track.id);
        if (reload_library || ids != rendered_library) {
            for (size_t i = first; i < end; ++i) saved.push_back(all[i].track);
        }
    }
    const std::string ip = local_ip();
    set_text(phone_status, live ? "Celular conectado" : "Celular indisponível");
    lv_obj_set_style_text_color(phone_status, lv_color_hex(live ? accent : warm), 0);
    set_text(now_title, title.empty() ? "Escolha uma música" : title);
    set_text(now_artist, artist);
    set_text(now_status, notice.empty() && !live ? phone_unavailable : notice);
    set_text(search_status, !live ? phone_unavailable : notice);
    set_text(pause_label, paused ? "Continuar" : "Pausar");
    lv_bar_set_value(progress, std::clamp(percent, 0, 100), LV_ANIM_OFF);
    set_text(network_status, ip.empty() ? "Wi-Fi sem endereço. Confira a rede." : "IP da caixa  " + ip);
    set_text(pair_status, pair_code.empty() ? "Abra um código para o app Android." : "Código  " + pair_code);
    set_text(hardware_status, std::string(mounted ? "microSD OK" : "microSD ausente ou inválido") +
        (touch_ready ? "    |    Toque detectado" : "    |    Toque indisponível") +
        (audio ? "    |    I²S inicializado" : "    |    I²S indisponível"));

    if (version != rendered_results) {
        lv_obj_clean(results_list);
        rendered_tracks = std::move(results);
        for (size_t i = 0; i < rendered_tracks.size(); ++i) add_track_row(results_list, rendered_tracks[i], i, play_result);
        rendered_results = version;
    }
    if (reload_library || ids != rendered_library) {
        const size_t pages = std::max<size_t>(1, (library_count + tracks_per_page - 1) / tracks_per_page);
        set_text(library_caption, "MicroSD  " + std::to_string(library_page + 1) + "/" + std::to_string(pages) +
            "  ·  Segure uma faixa para apagar.");
        reload_library = false;
        lv_obj_clean(library_list);
        for (size_t i = 0; i < saved.size(); ++i) {
            add_track_row(library_list, saved[i], i, play_saved);
            lv_obj_add_event_cb(lv_obj_get_child(library_list, -1), confirm_erase,
                LV_EVENT_LONG_PRESSED, reinterpret_cast<void *>(i + 1));
        }
        if (ids.empty()) label(library_list, "Nenhuma faixa salva.", &font_20, muted);
        rendered_library = std::move(ids);
    }
}
} // namespace

bool init_ui() {
    panel = init_panel();
    if (!panel) return false;
    touch_ready = init_touch();
    if (!touch_ready) ESP_LOGW("ui", "GT911 ou TCA9534 indisponível.");
    static_assert(LV_COLOR_DEPTH == 16 && LV_COLOR_16_SWAP == 0, "A interface requer RGB565 nativo.");
    lv_init();
    font_14 = lv_font_montserrat_14; font_14.fallback = &loma_latin_14;
    font_20 = lv_font_montserrat_20; font_20.fallback = &loma_latin_20;
    font_28 = lv_font_montserrat_28; font_28.fallback = &loma_latin_28;
    font_36 = lv_font_montserrat_36; font_36.fallback = &loma_latin_36;
    constexpr size_t pixels = width * 24;
    auto *buffer = static_cast<lv_color_t *>(heap_caps_malloc(pixels * sizeof(lv_color_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (!buffer) return false;
    static lv_disp_draw_buf_t draw;
    static lv_disp_drv_t driver;
    lv_disp_draw_buf_init(&draw, buffer, nullptr, pixels);
    lv_disp_drv_init(&driver);
    driver.hor_res = width;
    driver.ver_res = height;
    driver.draw_buf = &draw;
    driver.flush_cb = flush;
    if (!lv_disp_drv_register(&driver)) return false;
    if (touch_ready) {
        static lv_indev_drv_t touch_driver;
        lv_indev_drv_init(&touch_driver);
        touch_driver.type = LV_INDEV_TYPE_POINTER;
        touch_driver.read_cb = pointer;
        lv_indev_drv_register(&touch_driver);
    }

    screen = lv_scr_act();
    lv_obj_set_style_bg_color(screen, lv_color_hex(ink), 0);
    auto *name = label(screen, "LomaTunesBox", &font_28, accent);
    lv_obj_set_pos(name, 24, 14);
    phone_status = label(screen, "", &font_20, muted);
    lv_obj_align(phone_status, LV_ALIGN_TOP_RIGHT, -24, 20);
    tabs = lv_tabview_create(screen, LV_DIR_TOP, 49);
    lv_obj_set_pos(tabs, 0, 60);
    lv_obj_set_size(tabs, width, height - 60);
    lv_obj_set_style_bg_color(tabs, lv_color_hex(ink), 0);
    auto *buttons = lv_tabview_get_tab_btns(tabs);
    lv_obj_set_style_bg_color(buttons, lv_color_hex(surface), 0);
    lv_obj_set_style_text_color(buttons, lv_color_hex(light), LV_PART_ITEMS);
    lv_obj_set_style_text_font(buttons, &font_20, LV_PART_ITEMS);
    constexpr auto selected = lv_style_selector_t(LV_PART_ITEMS) | lv_style_selector_t(LV_STATE_CHECKED);
    lv_obj_set_style_text_color(buttons, lv_color_hex(accent), selected);
    lv_obj_set_style_border_color(buttons, lv_color_hex(accent), selected);
    for (const char *title : {"Tocando", "Buscar", "Salvas", "Configurações"}) {
        auto *tab = lv_tabview_add_tab(tabs, title);
        lv_obj_set_style_pad_all(tab, 24, 0);
        lv_obj_set_style_bg_color(tab, lv_color_hex(ink), 0);
        lv_obj_set_scroll_dir(tab, LV_DIR_NONE);
        if (!strcmp(title, "Tocando")) setup_now(tab);
        else if (!strcmp(title, "Buscar")) setup_search(tab);
        else if (!strcmp(title, "Salvas")) setup_library(tab);
        else setup_settings(tab);
    }
    keyboard = lv_keyboard_create(lv_layer_top());
    lv_obj_set_size(keyboard, width, 218);
    lv_obj_align(keyboard, LV_ALIGN_BOTTOM_MID, 0, 0);
    lv_obj_add_flag(keyboard, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_event_cb(keyboard, [](lv_event_t *) { hide_keyboard(); }, LV_EVENT_READY, nullptr);
    lv_obj_add_event_cb(keyboard, [](lv_event_t *) { hide_keyboard(); }, LV_EVENT_CANCEL, nullptr);
    refresh();
    lv_timer_handler();
    enable_backlight();
    return true;
}

void tick_ui() {
    static uint64_t last = now_ms(), refresh_at = 0;
    const uint64_t now = now_ms();
    lv_tick_inc(now - last);
    last = now;
    if (now >= refresh_at) { refresh(); refresh_at = now + 300; }
    lv_timer_handler();
}
} // namespace box
