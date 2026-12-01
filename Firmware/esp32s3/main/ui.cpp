#include "ui.hpp"
#include "board.hpp"
#include "box_api.hpp"
#include "hardware.hpp"

#include <algorithm>
#include <cstdio>
#include <cstdlib>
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
constexpr uint32_t ink = 0x121212, surface = 0x222222, edge = 0x333333;
constexpr uint32_t accent = 0x1db954, light = 0xf5f5f5, muted = 0xb3b3b3;
constexpr uint32_t warm = 0xf2bb78, card_surface = 0x282828;
lv_font_t font_14, font_20, font_28, font_36;
constexpr int width = board::lcd_width, height = board::lcd_height;
esp_lcd_panel_handle_t panel;
bool touch_ready;
lv_obj_t *screen, *tabs, *phone_status, *now_title, *now_artist, *now_status, *progress;
lv_obj_t *play_elapsed, *play_duration, *cover_image, *cover_placeholder;
lv_obj_t *profile_initial, *profile_counts[3], *previous_track, *next_track;
lv_obj_t *player_queue_list, *suggestion_list, *suggestion_hint, *player_details, *lyrics_touch_hint;
lv_obj_t *controls_to_hide[12];
std::shared_ptr<const std::vector<Track>> shown_recommendations;
enum class PlayerView { lyrics, queue, recommendations };
PlayerView player_view = PlayerView::lyrics;
bool lyrics_focus, reveal_requested, keyboard_dismissed;
uint64_t controls_touched, playback_started;
uint32_t playback_generation;
lv_obj_t *networks_panel, *networks_list, *scan_message, *password_panel, *password_network, *password_error;
bool waiting_scan, virtual_wifi, waiting_join;
std::vector<WifiNetwork> nearby_networks;
std::string selected_network;
std::shared_ptr<const Cover> shown_cover;
lv_img_dsc_t cover_descriptor{};
std::vector<Track> play_queue;
size_t play_queue_index = SIZE_MAX;
lv_obj_t *pause_label, *volume_label, *results_list, *library_list, *query, *keyboard, *search_status;
lv_obj_t *pass_field, *network_status, *pair_status, *hardware_status, *library_caption;
lv_obj_t *phone_pin_field, *phone_pair_button;
lv_obj_t *home, *profile_name, *profile_status, *settings, *player_panel, *mini_title;
lv_obj_t *lyrics_list, *lyrics_hint, *library_previous, *library_next;
std::shared_ptr<const Catalog> current_catalog;
std::shared_ptr<const Lyrics> rendered_lyrics;
std::vector<lv_obj_t *> lyric_labels;
int highlighted_lyric = -1;
enum class LibraryView { saved, history, playlists };
LibraryView library_view = LibraryView::saved;
size_t playlist_index = SIZE_MAX;
constexpr size_t tracks_per_page = 10;
size_t library_page = 0;
size_t library_count = 0;
bool reload_library = true;
std::vector<Track> rendered_tracks, rendered_home, rendered_catalog_tracks;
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
    draw_panel(panel, area->x1, area->y1, area->x2 + 1, area->y2 + 1, colors);
    lv_disp_flush_ready(driver);
}

void hide_keyboard();
void set_lyrics_focus(bool focus);

void pointer(lv_indev_drv_t *, lv_indev_data_t *data) {
    static bool was_down;
    static int first_x, first_y, last_x, last_y;
    int x{}, y{};
    const bool down = touch_position(x, y);
    data->state = down ? LV_INDEV_STATE_PRESSED : LV_INDEV_STATE_RELEASED;
    if (down) {
        data->point.x = last_x = x;
        data->point.y = last_y = y;
        if (!was_down) {
            first_x = x;
            first_y = y;
            keyboard_dismissed = false;
            if (keyboard && !lv_obj_has_flag(keyboard, LV_OBJ_FLAG_HIDDEN)) {
                lv_area_t bounds{};
                lv_obj_get_coords(keyboard, &bounds);
                if (x < bounds.x1 || x > bounds.x2 || y < bounds.y1 || y > bounds.y2) {
                    keyboard_dismissed = true;
                    hide_keyboard();
                }
            }
            if (player_panel && !lv_obj_has_flag(player_panel, LV_OBJ_FLAG_HIDDEN))
                controls_touched = now_ms();
        }
    } else if (was_down && lyrics_focus && !lv_obj_has_flag(player_panel, LV_OBJ_FLAG_HIDDEN) &&
               std::abs(last_x - first_x) < 12 && std::abs(last_y - first_y) < 12) {
        reveal_requested = true;
    }
    was_down = down;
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
        if (keyboard_dismissed) return;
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

void add_track_row(lv_obj_t *list, const Track &track, size_t index, lv_event_cb_t action,
                   bool card = false) {
    auto *row = lv_btn_create(list);
    lv_obj_set_size(row, card ? 224 : LV_PCT(98), card ? 98 : 55);
    if (!card) lv_obj_set_style_pad_ver(row, 5, 0);
    lv_obj_set_style_radius(row, 8, 0);
    lv_obj_set_style_shadow_width(row, 0, 0);
    lv_obj_set_style_bg_color(row, lv_color_hex(card ? card_surface : surface), 0);
    auto *title = label(row, track.title.c_str(), &font_20, light);
    lv_label_set_long_mode(title, LV_LABEL_LONG_DOT);
    lv_obj_set_width(title, LV_PCT(95));
    lv_obj_align(title, LV_ALIGN_TOP_LEFT, 0, card ? 24 : 1);
    if (card) {
        auto *icon = label(row, LV_SYMBOL_AUDIO, &font_14, accent);
        lv_obj_align(icon, LV_ALIGN_TOP_LEFT, 0, 0);
    }
    auto *artist = label(row, track.artist.c_str(), &font_14, muted);
    lv_label_set_long_mode(artist, LV_LABEL_LONG_DOT);
    lv_obj_set_width(artist, LV_PCT(95));
    lv_obj_align(artist, LV_ALIGN_BOTTOM_LEFT, 0, -1);
    lv_obj_add_event_cb(row, action, LV_EVENT_SHORT_CLICKED, reinterpret_cast<void *>(index + 1));
}

size_t index_of(lv_event_t *event) {
    return reinterpret_cast<size_t>(lv_event_get_user_data(event)) - 1;
}

void show_player() {
    controls_touched = now_ms();
    set_lyrics_focus(false);
    lv_obj_clear_flag(player_panel, LV_OBJ_FLAG_HIDDEN);
    lv_obj_move_foreground(player_panel);
}

void play_queued(size_t index) {
    if (index >= play_queue.size()) return;
    auto &box = runtime();
    std::lock_guard lock(box.mutex);
    if (box.queue_track(play_queue[index])) play_queue_index = index;
}

void load_player_queue(std::vector<Track> tracks, size_t index) {
    if (index >= tracks.size()) return;
    {
        auto &box = runtime();
        std::lock_guard lock(box.mutex);
        if (box.queue_track(tracks[index])) {
            play_queue = std::move(tracks);
            play_queue_index = index;
        }
    }
    lv_obj_clean(player_queue_list);
    for (size_t i = 0; i < play_queue.size(); ++i) {
        add_track_row(player_queue_list, play_queue[i], i, [](lv_event_t *event) {
            play_queued(index_of(event));
        });
    }
    show_player();
}
void play_result(lv_event_t *e) { load_player_queue(rendered_tracks, index_of(e)); }
void play_home(lv_event_t *e) { load_player_queue(rendered_home, index_of(e)); }
void play_catalog(lv_event_t *e) { load_player_queue(rendered_catalog_tracks, index_of(e)); }
void play_saved(lv_event_t *e) {
    const auto index = index_of(e);
    if (index >= rendered_library.size()) return;
    std::vector<Track> tracks;
    {
        auto &box = runtime();
        std::lock_guard lock(box.mutex);
        const auto &library = box.store.library();
        const size_t first = library_page * tracks_per_page;
        for (size_t i = first; i < library.size() && i < first + tracks_per_page; ++i)
            tracks.push_back(library[i].track);
    }
    load_player_queue(std::move(tracks), index);
}
void confirm_erase(lv_event_t *e) {
    const auto index = index_of(e);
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
            if (box.player.track.id == pending_removal) box.stop();
            if (box.store.erase(pending_removal)) {
                box.content.erase_lyrics(pending_removal);
                box.content.erase_cover(pending_removal);
                box.content.erase_recommendations(pending_removal);
            }
        }
        pending_removal.clear();
        lv_msgbox_close_async(box_dialog);
    }, LV_EVENT_VALUE_CHANGED, dialog);
}

lv_obj_t *card(lv_obj_t *parent, int x, int y, int w, int h) {
    auto *object = lv_obj_create(parent);
    lv_obj_set_pos(object, x, y);
    lv_obj_set_size(object, w, h);
    lv_obj_set_style_bg_color(object, lv_color_hex(card_surface), 0);
    lv_obj_set_style_border_width(object, 0, 0);
    lv_obj_set_style_radius(object, 14, 0);
    lv_obj_set_style_pad_all(object, 0, 0);
    lv_obj_clear_flag(object, LV_OBJ_FLAG_SCROLLABLE);
    return object;
}

void set_player_view(PlayerView view) {
    player_view = view;
    lv_obj_add_flag(lyrics_list, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(lyrics_hint, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(player_queue_list, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(suggestion_list, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(suggestion_hint, LV_OBJ_FLAG_HIDDEN);
    if (lyrics_focus || view == PlayerView::lyrics) {
        lv_obj_clear_flag(lyrics_list, LV_OBJ_FLAG_HIDDEN);
        lv_obj_clear_flag(lyrics_hint, LV_OBJ_FLAG_HIDDEN);
    } else if (view == PlayerView::queue) lv_obj_clear_flag(player_queue_list, LV_OBJ_FLAG_HIDDEN);
    else {
        lv_obj_clear_flag(suggestion_list, LV_OBJ_FLAG_HIDDEN);
        lv_obj_clear_flag(suggestion_hint, LV_OBJ_FLAG_HIDDEN);
    }
}

void set_lyrics_focus(bool focus) {
    if (lyrics_focus == focus) return;
    lyrics_focus = focus;
    if (focus) lv_obj_clear_flag(lyrics_touch_hint, LV_OBJ_FLAG_HIDDEN);
    else lv_obj_add_flag(lyrics_touch_hint, LV_OBJ_FLAG_HIDDEN);
    for (auto *control : controls_to_hide) {
        if (focus) lv_obj_add_flag(control, LV_OBJ_FLAG_HIDDEN);
        else lv_obj_clear_flag(control, LV_OBJ_FLAG_HIDDEN);
    }
    lv_obj_set_y(player_details, focus ? 127 : 233);
    lv_obj_set_height(player_details, focus ? 287 : 174);
    lv_obj_set_y(lyrics_list, focus ? 37 : 58);
    lv_obj_set_height(lyrics_list, focus ? 243 : 108);
    lv_obj_set_pos(lyrics_hint, focus ? 14 : 359, focus ? 12 : 19);
    for (auto *verse : lyric_labels) {
        lv_obj_set_style_text_font(verse, focus ? &font_28 : &font_20, 0);
    }
    set_player_view(player_view);
    if (highlighted_lyric >= 0) lv_obj_scroll_to_view(lyric_labels[highlighted_lyric], LV_ANIM_OFF);
}

void setup_now(lv_obj_t *tab) {
    constexpr int right = 258;
    constexpr int column = 494;
    auto *art = card(tab, 0, 46, 224, 224);
    lv_obj_set_style_clip_corner(art, true, 0);
    cover_placeholder = label(art, LV_SYMBOL_AUDIO, &font_36, muted);
    lv_obj_center(cover_placeholder);
    cover_image = lv_img_create(art);
    lv_img_set_zoom(cover_image, 512);
    lv_obj_add_flag(cover_image, LV_OBJ_FLAG_HIDDEN);

    lv_obj_set_pos(label(tab, "TOCANDO AGORA", &font_14, accent), 0, 13);
    lv_obj_set_pos(button(tab, LV_SYMBOL_LEFT "  Voltar", 114, [](lv_event_t *) {
        lv_obj_add_flag(player_panel, LV_OBJ_FLAG_HIDDEN);
    }), 636, 0);

    now_title = label(tab, "Escolha uma música", &font_28, light);
    lv_obj_set_pos(now_title, right, 50);
    lv_obj_set_width(now_title, column);
    lv_label_set_long_mode(now_title, LV_LABEL_LONG_DOT);
    now_artist = label(tab, "", &font_20, muted);
    lv_obj_set_pos(now_artist, right, 91);
    lv_obj_set_width(now_artist, column);
    lv_label_set_long_mode(now_artist, LV_LABEL_LONG_DOT);

    play_elapsed = label(tab, "0:00", &font_14, muted);
    lv_obj_set_pos(play_elapsed, right, 127);
    play_duration = label(tab, "—", &font_14, muted);
    lv_obj_set_width(play_duration, 53);
    lv_obj_set_style_text_align(play_duration, LV_TEXT_ALIGN_RIGHT, 0);
    lv_obj_set_pos(play_duration, 699, 127);
    progress = lv_slider_create(tab);
    lv_obj_set_pos(progress, right + 53, 133);
    lv_obj_set_size(progress, column - 118, 7);
    lv_obj_set_style_bg_color(progress, lv_color_hex(0x3d3d3d), LV_PART_MAIN);
    lv_obj_set_style_bg_opa(progress, LV_OPA_COVER, LV_PART_MAIN);
    lv_obj_set_style_bg_color(progress, lv_color_hex(accent), LV_PART_INDICATOR);
    lv_obj_set_style_bg_color(progress, lv_color_hex(accent), LV_PART_KNOB);
    lv_obj_set_style_pad_all(progress, 4, LV_PART_KNOB);
    lv_obj_set_ext_click_area(progress, 8);
    lv_obj_add_event_cb(progress, [](lv_event_t *e) {
        auto &box = runtime();
        std::lock_guard lock(box.mutex);
        box.seek(lv_slider_get_value(lv_event_get_target(e)));
    }, LV_EVENT_RELEASED, nullptr);

    previous_track = button(tab, LV_SYMBOL_PREV, 64, [](lv_event_t *) {
        if (play_queue_index != 0 && play_queue_index < play_queue.size()) play_queued(play_queue_index - 1);
    });
    lv_obj_set_pos(previous_track, right + 56, 165);
    auto *pause = button(tab, LV_SYMBOL_PLAY, 66, [](lv_event_t *) {
        auto &box = runtime();
        std::lock_guard lock(box.mutex);
        if (!box.player.track.id.empty()) box.player.paused = !box.player.paused;
        else if (box.request.type == RequestType::none && play_queue_index < play_queue.size())
            box.queue_track(play_queue[play_queue_index]);
    }, nullptr, true);
    pause_label = lv_obj_get_child(pause, 0);
    lv_obj_set_style_text_font(pause_label, &font_28, 0);
    lv_obj_set_height(pause, 66);
    lv_obj_set_style_radius(pause, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_pos(pause, right + 136, 154);
    next_track = button(tab, LV_SYMBOL_NEXT, 64, [](lv_event_t *) {
        if (play_queue_index < play_queue.size() && play_queue_index + 1 < play_queue.size())
            play_queued(play_queue_index + 1);
    });
    lv_obj_set_pos(next_track, right + 218, 165);
    for (auto *control : {previous_track, next_track}) {
        lv_obj_set_style_bg_color(control, lv_color_hex(surface), LV_STATE_DISABLED);
        lv_obj_set_style_opa(control, LV_OPA_40, LV_STATE_DISABLED);
    }
    auto *stop = button(tab, LV_SYMBOL_STOP, 64, [](lv_event_t *) {
        auto &box = runtime();
        std::lock_guard lock(box.mutex);
        box.stop();
        box.notice.clear();
    });
    lv_obj_set_pos(stop, right + 298, 165);

    volume_label = label(tab, LV_SYMBOL_VOLUME_MAX "  Volume 55%", &font_14, muted);
    lv_obj_set_pos(volume_label, 0, 293);
    auto *volume = lv_slider_create(tab);
    lv_obj_set_pos(volume, 9, 327);
    lv_obj_set_size(volume, 203, 6);
    lv_slider_set_value(volume, 55, LV_ANIM_OFF);
    lv_obj_set_style_bg_color(volume, lv_color_hex(0x3d3d3d), LV_PART_MAIN);
    lv_obj_set_style_bg_opa(volume, LV_OPA_COVER, LV_PART_MAIN);
    lv_obj_set_style_bg_color(volume, lv_color_hex(accent), LV_PART_INDICATOR);
    lv_obj_set_style_bg_color(volume, lv_color_hex(accent), LV_PART_KNOB);
    lv_obj_set_style_pad_all(volume, 4, LV_PART_KNOB);
    lv_obj_set_ext_click_area(volume, 8);
    lv_obj_add_event_cb(volume, [](lv_event_t *e) {
        const auto value = lv_slider_get_value(lv_event_get_target(e));
        auto &box = runtime();
        std::lock_guard lock(box.mutex);
        box.volume = value;
        set_text(volume_label, LV_SYMBOL_VOLUME_MAX "  Volume " + std::to_string(value) + "%");
    }, LV_EVENT_VALUE_CHANGED, nullptr);

    player_details = card(tab, right, 233, column, 174);
    auto *lyrics_button = button(player_details, "Letra", 80, [](lv_event_t *) {
        set_player_view(PlayerView::lyrics);
    });
    lv_obj_set_pos(lyrics_button, 10, 6);
    auto *queue_button = button(player_details, "Fila", 70, [](lv_event_t *) {
        set_player_view(PlayerView::queue);
    });
    lv_obj_set_pos(queue_button, 98, 6);
    auto *recommendations_button = button(player_details, "Recomendações", 174, [](lv_event_t *) {
        set_player_view(PlayerView::recommendations);
    });
    lv_obj_set_pos(recommendations_button, 176, 6);
    lyrics_hint = label(player_details, "", &font_14, accent);
    lv_obj_set_pos(lyrics_hint, 359, 19);
    lyrics_list = new_list(player_details, 58, 108);
    player_queue_list = new_list(player_details, 58, 108);
    suggestion_list = new_list(player_details, 58, 108);
    for (auto *list : {lyrics_list, player_queue_list, suggestion_list}) {
        lv_obj_set_x(list, 13);
        lv_obj_set_width(list, column - 26);
    }
    suggestion_hint = label(player_details, "", &font_14, muted);
    lv_obj_set_width(suggestion_hint, column - 26);
    lv_label_set_long_mode(suggestion_hint, LV_LABEL_LONG_DOT);
    lv_obj_set_pos(suggestion_hint, 13, 60);
    lyrics_touch_hint = label(tab, "Toque para mostrar os controles", &font_14, muted);
    lv_obj_set_pos(lyrics_touch_hint, 258, 421);
    lv_obj_add_flag(lyrics_touch_hint, LV_OBJ_FLAG_HIDDEN);
    const std::array items{play_elapsed, play_duration, progress, previous_track, pause, next_track,
                          stop, volume_label, volume, lyrics_button, queue_button, recommendations_button};
    std::copy(items.begin(), items.end(), controls_to_hide);
    set_player_view(PlayerView::lyrics);
    now_status = label(tab, "", &font_14, warm);
    lv_obj_set_pos(now_status, 0, 418);
    lv_obj_set_width(now_status, 750);
    lv_label_set_long_mode(now_status, LV_LABEL_LONG_DOT);
}

void setup_search(lv_obj_t *tab) {
    query = field(tab, "Nome da música no YouTube Music", 0, 0, 558, 100);
    lv_obj_set_pos(button(tab, "Buscar", 140, [](lv_event_t *) { search(); }, nullptr, true), 578, 4);
    search_status = label(tab, "", &font_14, muted);
    lv_obj_set_pos(search_status, 1, 64);
    lv_obj_set_width(search_status, 715);
    lv_label_set_long_mode(search_status, LV_LABEL_LONG_DOT);
    results_list = new_list(tab, 92, 194);
}

void select_library(LibraryView view) {
    library_view = view;
    playlist_index = SIZE_MAX;
    reload_library = true;
}

void setup_library(lv_obj_t *tab) {
    lv_obj_set_pos(button(tab, "No microSD", 148, [](lv_event_t *) { select_library(LibraryView::saved); }), 0, 0);
    lv_obj_set_pos(button(tab, "Histórico", 137, [](lv_event_t *) { select_library(LibraryView::history); }), 158, 0);
    lv_obj_set_pos(button(tab, "Playlists", 140, [](lv_event_t *) { select_library(LibraryView::playlists); }), 305, 0);
    library_caption = label(tab, "", &font_14, muted);
    lv_obj_set_width(library_caption, 715);
    lv_label_set_long_mode(library_caption, LV_LABEL_LONG_DOT);
    lv_obj_set_pos(library_caption, 0, 54);
    library_list = new_list(tab, 77, 162);
    library_previous = button(tab, "Anterior", 130, [](lv_event_t *) {
        if (library_page) { --library_page; reload_library = true; }
    });
    lv_obj_set_pos(library_previous, 0, 246);
    library_next = button(tab, "Próxima", 130, [](lv_event_t *) {
        if ((library_page + 1) * tracks_per_page < library_count) {
            ++library_page;
            reload_library = true;
        }
    });
    lv_obj_set_pos(library_next, 146, 246);
}

void setup_profile(lv_obj_t *tab) {
    auto *badge = card(tab, 338, 0, 76, 76);
    lv_obj_set_style_bg_color(badge, lv_color_hex(accent), 0);
    lv_obj_set_style_radius(badge, LV_RADIUS_CIRCLE, 0);
    profile_initial = label(badge, "L", &font_36, light);
    lv_obj_center(profile_initial);
    profile_name = label(tab, "Perfil", &font_28, light);
    lv_obj_set_width(profile_name, 752);
    lv_obj_set_style_text_align(profile_name, LV_TEXT_ALIGN_CENTER, 0);
    lv_label_set_long_mode(profile_name, LV_LABEL_LONG_DOT);
    lv_obj_set_pos(profile_name, 0, 83);
    profile_status = label(tab, "", &font_14, muted);
    lv_obj_set_width(profile_status, 752);
    lv_obj_set_style_text_align(profile_status, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_pos(profile_status, 0, 117);

    auto *statistics = card(tab, 0, 146, 752, 70);
    const char *names[] = {"Reproduções", "Mais tocadas", "No histórico"};
    for (int i = 0; i < 3; ++i) {
        auto *column = card(statistics, i * 250, 0, 250, 70);
        profile_counts[i] = label(column, "—", &font_28, accent);
        lv_obj_align(profile_counts[i], LV_ALIGN_TOP_MID, 0, 6);
        lv_obj_align(label(column, names[i], &font_14, muted), LV_ALIGN_BOTTOM_MID, 0, -11);
    }
    auto *config = button(tab, "Rede, pareamento e diagnóstico", 752, [](lv_event_t *) {
        lv_obj_clear_flag(settings, LV_OBJ_FLAG_HIDDEN);
        lv_obj_move_foreground(settings);
    }, nullptr, true);
    lv_obj_set_style_radius(config, 22, 0);
    lv_obj_set_pos(config, 0, 227);
}

void scan_networks() {
    if (waiting_join) return;
    lv_obj_clean(networks_list);
    nearby_networks.clear();
    waiting_scan = start_wifi_scan();
    set_text(scan_message, waiting_scan ? "Procurando redes próximas..." : "Wi-Fi ocupado. Toque em Atualizar.");
}

void choose_network(size_t index) {
    if (waiting_join || index >= nearby_networks.size()) return;
    const auto &network = nearby_networks[index];
    if (!network.supported) {
        set_text(scan_message, "Esta rede exige um tipo de autenticação que o Box não aceita.");
        return;
    }
    if (!network.secured) {
        if (virtual_wifi) set_text(scan_message, "Rede aberta de teste selecionada. O QEMU usa a rede do PC.");
        else {
            waiting_join = save_network(network.ssid, "");
            set_text(scan_message, waiting_join ? "Conectando..." : "Não foi possível conectar.");
        }
        return;
    }
    selected_network = network.ssid;
    set_text(password_network, clean_text(selected_network, 32));
    set_text(password_error, "");
    lv_textarea_set_text(pass_field, "");
    lv_obj_clear_flag(password_panel, LV_OBJ_FLAG_HIDDEN);
    lv_obj_move_foreground(password_panel);
}

void refresh_networks() {
    if (waiting_join) {
        const auto state = wifi_join_state();
        if (state == WifiJoin::connecting) return;
        waiting_join = false;
        set_text(scan_message, state == WifiJoin::connected ? "Wi-Fi conectado."
            : "A conexão não foi confirmada. Confira a rede e a senha.");
    }
    if (waiting_scan) {
        std::vector<WifiNetwork> results;
        const auto state = wifi_scan_result(results);
        if (state == WifiScan::pending) return;
        waiting_scan = false;
        virtual_wifi = state == WifiScan::virtual_network;
        nearby_networks = std::move(results);
        set_text(scan_message, state == WifiScan::failed ? "Falha na busca. Toque em Atualizar."
            : virtual_wifi ? "Redes de teste · o QEMU usa a rede do PC."
            : nearby_networks.empty() ? "Nenhuma rede encontrada." : "Escolha uma rede de 2,4 GHz.");
        for (size_t i = 0; i < nearby_networks.size(); ++i) {
            const auto &network = nearby_networks[i];
            const char *security = network.supported ? (network.secured ? "Protegida" : "Aberta") : "Não compatível";
            const std::string title = std::string(LV_SYMBOL_WIFI "   ") +
                clean_text(network.ssid, 32);
            const std::string description = std::string(security) + "   ·   " + std::to_string(network.rssi) + " dBm";
            add_track_row(networks_list, {"", title, description}, i, [](lv_event_t *event) {
                choose_network(index_of(event));
            });
        }
    }
}

void setup_networks(lv_obj_t *panel) {
    lv_obj_set_pos(label(panel, "Redes Wi-Fi", &font_28, light), 0, 6);
    lv_obj_set_pos(button(panel, LV_SYMBOL_REFRESH "  Atualizar", 152, [](lv_event_t *) {
        scan_networks();
    }), 459, 0);
    lv_obj_set_pos(button(panel, "Voltar", 125, [](lv_event_t *) {
        lv_obj_add_flag(networks_panel, LV_OBJ_FLAG_HIDDEN);
    }), 627, 0);
    scan_message = label(panel, "", &font_20, muted);
    lv_obj_set_pos(scan_message, 0, 61);
    lv_obj_set_width(scan_message, 752);
    lv_label_set_long_mode(scan_message, LV_LABEL_LONG_DOT);
    networks_list = new_list(panel, 105, 320);
}

void setup_password(lv_obj_t *panel) {
    lv_obj_set_pos(label(panel, "Conectar ao Wi-Fi", &font_28, light), 0, 6);
    lv_obj_set_pos(button(panel, "Voltar", 125, [](lv_event_t *) {
        hide_keyboard();
        lv_textarea_set_text(pass_field, "");
        lv_obj_add_flag(password_panel, LV_OBJ_FLAG_HIDDEN);
    }), 627, 0);
    password_network = label(panel, "", &font_20, accent);
    lv_obj_set_pos(password_network, 0, 63);
    lv_obj_set_width(password_network, 752);
    lv_label_set_long_mode(password_network, LV_LABEL_LONG_DOT);
    pass_field = field(panel, "Senha da rede", 0, 101, 541, 63, true);
    lv_obj_set_pos(button(panel, "Conectar", 182, [](lv_event_t *) {
        hide_keyboard();
        const std::string password = lv_textarea_get_text(pass_field);
        if (password.size() < 8 || password.size() > 63) {
            set_text(password_error, "Digite uma senha de 8 a 63 caracteres.");
            return;
        }
        if (!virtual_wifi && !save_network(selected_network, password)) {
            set_text(password_error, "Não foi possível conectar. Confira a senha e tente novamente.");
            return;
        }
        waiting_join = !virtual_wifi;
        lv_textarea_set_text(pass_field, "");
        set_text(scan_message, virtual_wifi ? "Senha de teste recebida. O QEMU segue na rede do PC." : "Conectando...");
        lv_obj_add_flag(password_panel, LV_OBJ_FLAG_HIDDEN);
    }, nullptr, true), 565, 106);
    password_error = label(panel, "", &font_14, warm);
    lv_obj_set_pos(password_error, 0, 172);
}

void setup_settings(lv_obj_t *tab) {
    lv_obj_set_pos(button(tab, LV_SYMBOL_WIFI "  Redes Wi-Fi", 220, [](lv_event_t *) {
        lv_obj_clear_flag(networks_panel, LV_OBJ_FLAG_HIDDEN);
        lv_obj_move_foreground(networks_panel);
        scan_networks();
    }, nullptr, true), 0, 27);
    network_status = label(tab, "", &font_20, muted);
    lv_obj_set_pos(network_status, 240, 38);
    lv_obj_set_width(network_status, 476);
    auto *pair = button(tab, "Parear celular", 220, [](lv_event_t *) {
        auto &box = runtime();
        std::lock_guard lock(box.mutex);
        if (!local_ip().empty()) box.open_pairing();
        lv_textarea_set_text(phone_pin_field, "");
    });
    lv_obj_set_pos(pair, 0, 136);
    pair_status = label(tab, "", &font_20, accent);
    lv_obj_set_pos(pair_status, 240, 147);
    lv_obj_set_width(pair_status, 476);
    phone_pin_field = field(tab, "Código do app", 240, 175, 214, 6);
    lv_textarea_set_accepted_chars(phone_pin_field, "0123456789");
    phone_pair_button = button(tab, "Confirmar", 178, [](lv_event_t *) {
        const std::string code = lv_textarea_get_text(phone_pin_field);
        if (code.size() != 6) return;
        hide_keyboard();
        lv_textarea_set_text(phone_pin_field, "");
        runtime().confirm_phone_pairing(code);
    });
    lv_obj_set_pos(phone_pair_button, 472, 175);
    lv_obj_add_flag(phone_pin_field, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(phone_pair_button, LV_OBJ_FLAG_HIDDEN);
    hardware_status = label(tab, "", &font_14, muted);
    lv_obj_set_pos(hardware_status, 0, 245);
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
    lv_obj_set_pos(test, 0, 275);
}

void render_home() {
    lv_obj_clean(home);
    lv_obj_scroll_to_y(home, 0, LV_ANIM_OFF);
    rendered_home.clear();
    const auto &catalog = current_catalog;
    auto *greeting = label(home, catalog && !catalog->name.empty() && !catalog->guest
        ? ("Olá, " + catalog->name + ".").c_str() : "Sua música, na caixa", &font_36, light);
    lv_obj_set_width(greeting, LV_PCT(98));
    lv_label_set_long_mode(greeting, LV_LABEL_LONG_DOT);
    label(home, "Descubra sua música.", &font_14, muted);
    if (!catalog) {
        label(home, "Pareie o Android para carregar a página inicial.", &font_20, muted);
        return;
    }
    const auto tracks_section = [](const char *title, const std::vector<Track> &tracks) {
        label(home, title, &font_20, light);
        if (tracks.empty()) {
            label(home, "Nenhuma faixa disponível nesta seção.", &font_14, muted);
            return;
        }
        auto *row = lv_obj_create(home);
        lv_obj_set_size(row, LV_PCT(100), 106);
        lv_obj_set_style_bg_opa(row, LV_OPA_TRANSP, 0);
        lv_obj_set_style_border_width(row, 0, 0);
        lv_obj_set_style_pad_all(row, 0, 0);
        lv_obj_set_style_pad_column(row, 10, 0);
        lv_obj_set_flex_flow(row, LV_FLEX_FLOW_ROW);
        lv_obj_set_scroll_dir(row, LV_DIR_HOR);
        for (const auto &track : tracks) {
            add_track_row(row, track, rendered_home.size(), play_home, true);
            rendered_home.push_back(track);
        }
    };
    tracks_section("Suas mais tocadas", catalog->most_played);
    tracks_section("Tocadas recentemente", catalog->history);
    if (!catalog->mix.empty()) {
        label(home, "Meu mix", &font_20, light);
        for (const auto &name : catalog->mix) {
            auto *artist = label(home, name.c_str(), &font_20, muted);
            lv_obj_set_width(artist, LV_PCT(98));
            lv_label_set_long_mode(artist, LV_LABEL_LONG_DOT);
        }
    }
}

void render_library(const std::vector<Track> &saved) {
    reload_library = false;
    rendered_catalog_tracks.clear();
    lv_obj_clean(library_list);
    lv_obj_scroll_to_y(library_list, 0, LV_ANIM_OFF);
    for (auto *control : {library_previous, library_next}) {
        if (library_view == LibraryView::saved && library_count > tracks_per_page)
            lv_obj_clear_flag(control, LV_OBJ_FLAG_HIDDEN);
        else lv_obj_add_flag(control, LV_OBJ_FLAG_HIDDEN);
    }
    if (library_view == LibraryView::saved) {
        const auto pages = std::max<size_t>(1, (library_count + tracks_per_page - 1) / tracks_per_page);
        set_text(library_caption, "MicroSD  " + std::to_string(library_page + 1) + "/" + std::to_string(pages) +
            "  ·  Segure uma faixa para apagar.");
        for (size_t i = 0; i < saved.size(); ++i) {
            add_track_row(library_list, saved[i], i, play_saved);
            lv_obj_add_event_cb(lv_obj_get_child(library_list, -1), confirm_erase,
                LV_EVENT_LONG_PRESSED, reinterpret_cast<void *>(i + 1));
        }
        if (saved.empty()) label(library_list, "Nenhuma faixa salva.", &font_20, muted);
        return;
    }
    if (!current_catalog) {
        set_text(library_caption, "Aguardando sincronização.");
        return;
    }
    const auto &playlists = current_catalog->playlists;
    if (library_view == LibraryView::history) {
        set_text(library_caption, "Histórico sincronizado");
        rendered_catalog_tracks = current_catalog->history;
    } else if (playlist_index < playlists.size()) {
        set_text(library_caption, playlists[playlist_index].name);
        rendered_catalog_tracks = playlists[playlist_index].tracks;
    } else {
        set_text(library_caption, "Suas playlists");
        if (playlists.empty()) label(library_list, "Nenhuma playlist disponível.", &font_20, muted);
        for (size_t i = 0; i < playlists.size(); ++i) {
            add_track_row(library_list, {"", playlists[i].name, std::to_string(playlists[i].tracks.size()) + " faixas"},
                i, [](lv_event_t *e) { playlist_index = index_of(e); reload_library = true; });
        }
        return;
    }
    if (rendered_catalog_tracks.empty()) label(library_list, "Nenhuma faixa disponível.", &font_20, muted);
    for (size_t i = 0; i < rendered_catalog_tracks.size(); ++i)
        add_track_row(library_list, rendered_catalog_tracks[i], i, play_catalog);
}

void refresh_lyrics(std::shared_ptr<const Lyrics> lyrics, uint64_t ms) {
    if (rendered_lyrics != lyrics) {
        lv_obj_clean(lyrics_list);
        lv_obj_scroll_to_y(lyrics_list, 0, LV_ANIM_OFF);
        lyric_labels.clear();
        highlighted_lyric = -1;
        rendered_lyrics = std::move(lyrics);
        if (rendered_lyrics) for (const auto &line : rendered_lyrics->lines) {
            auto *verse = label(lyrics_list, line.text.c_str(), lyrics_focus ? &font_28 : &font_20, rendered_lyrics->timed ? muted : light);
            lv_obj_set_width(verse, LV_PCT(98));
            lyric_labels.push_back(verse);
        }
    }
    if (!rendered_lyrics || !rendered_lyrics->timed) return;
    const auto &lines = rendered_lyrics->lines;
    const auto next = std::upper_bound(lines.begin(), lines.end(), ms,
        [](uint64_t time, const LyricLine &line) { return time < line.ms; });
    const int index = int(next - lines.begin()) - 1;
    if (index == highlighted_lyric) return;
    if (highlighted_lyric >= 0)
        lv_obj_set_style_text_color(lyric_labels[highlighted_lyric], lv_color_hex(muted), 0);
    highlighted_lyric = index;
    if (index >= 0) {
        lv_obj_set_style_text_color(lyric_labels[index], lv_color_hex(accent), 0);
        if (!lv_obj_has_flag(player_panel, LV_OBJ_FLAG_HIDDEN))
            lv_obj_scroll_to_view(lyric_labels[index], LV_ANIM_ON);
    }
}

void refresh() {
    auto &box = runtime();
    bool live, mounted, audio, paused, no_lyrics, playing;
    uint32_t generation;
    std::shared_ptr<const std::vector<Track>> recommendations;
    uint32_t version;
    int percent = 0;
    uint64_t played_ms = 0, duration_ms = 0;
    std::string title, artist, notice, pair_code;
    bool phone_pending = false, phone_confirmed = false;
    unsigned phone_attempts = 0;
    std::vector<Track> results, saved;
    std::vector<std::string> ids;
    std::shared_ptr<const Cover> cover;
    std::shared_ptr<const Catalog> catalog;
    std::shared_ptr<const Lyrics> lyrics;
    {
        std::lock_guard lock(box.mutex);
        live = box.live();
        mounted = box.store.ready();
        audio = box.audio_ready;
        notice = box.notice;
        paused = box.player.paused;
        generation = box.player.generation;
        playing = !paused && !box.player.buffering && !box.player.track.id.empty() && box.player.position != 0;
        recommendations = box.active_recommendations;
        if (box.player.buffering && notice.empty()) notice = "Aguardando mais áudio do celular...";
        title = box.player.track.title;
        artist = box.player.track.artist;
        const auto *item = box.store.find(box.player.track.id);
        if (item && item->bytes) percent = static_cast<int>(100ULL * box.player.position / item->bytes);
        const auto bytes_per_second = box.player.format.frame_bytes() * box.player.format.rate;
        if (bytes_per_second) {
            played_ms = 1000ULL * box.player.position / bytes_per_second;
            if (item) duration_ms = 1000ULL * item->bytes / bytes_per_second;
        }
        cover = box.active_cover;
        if (now_ms() < box.pin_until && box.pin_attempts < 5) {
            pair_code = box.pin;
            phone_pending = !box.phone_pin.empty();
            phone_attempts = box.pin_attempts;
        }
        phone_confirmed = now_ms() < box.phone_pair_until;
        version = box.results_version;
        if (version != rendered_results) results = box.results;
        catalog = box.content.catalog();
        lyrics = box.active_lyrics;
        no_lyrics = box.lyrics_unavailable;
        const auto &all = box.store.library();
        library_count = all.size();
        if (library_page > 0 && library_page * tracks_per_page >= all.size()) --library_page;
        const size_t first = library_page * tracks_per_page;
        const size_t end = std::min(first + tracks_per_page, all.size());
        for (size_t i = first; i < end; ++i) ids.push_back(all[i].track.id);
        if (reload_library || ids != rendered_library || current_catalog != catalog)
            for (size_t i = first; i < end; ++i) saved.push_back(all[i].track);
    }
    const uint64_t now = now_ms();
    if (!playing || generation != playback_generation) {
        playback_generation = generation;
        playback_started = playing ? now : 0;
        set_lyrics_focus(false);
    }
    if (playing) {
        if (!playback_started) playback_started = now;
        if (now - std::max(controls_touched, playback_started) >= 3000)
            set_lyrics_focus(true);
    }
    if (recommendations != shown_recommendations) {
        shown_recommendations = std::move(recommendations);
        lv_obj_clean(suggestion_list);
        lv_obj_scroll_to_y(suggestion_list, 0, LV_ANIM_OFF);
        if (shown_recommendations) for (size_t i = 0; i < shown_recommendations->size(); ++i) {
            add_track_row(suggestion_list, (*shown_recommendations)[i], i, [](lv_event_t *event) {
                if (shown_recommendations) load_player_queue(*shown_recommendations, index_of(event));
            });
        }
    }
    set_text(suggestion_hint, shown_recommendations
        ? (shown_recommendations->empty() ? "Nenhuma recomendação disponível." : "")
        : title.empty() ? "Escolha uma música." : live
          ? "Buscando recomendações no celular..." : "Conecte o celular para buscar recomendações.");
    const std::string ip = local_ip();
    set_text(phone_status, live ? "Celular conectado" : "Celular indisponível");
    const auto connection_color = lv_color_hex(live ? accent : warm);
    if (lv_obj_get_style_text_color(phone_status, LV_PART_MAIN).full != connection_color.full)
        lv_obj_set_style_text_color(phone_status, connection_color, LV_PART_MAIN);
    set_text(now_title, title.empty() ? "Escolha uma música" : title);
    set_text(now_artist, artist);
    set_text(mini_title, title.empty() ? "Tocando agora" : artist.empty() ? title : title + "  ·  " + artist);
    set_text(now_status, lyrics_focus ? "" : notice.empty() && title.empty() && !live ? phone_unavailable : notice);
    set_text(search_status, notice.empty() && !live ? phone_unavailable : notice);
    set_text(pause_label, paused || title.empty() ? LV_SYMBOL_PLAY : LV_SYMBOL_PAUSE);
    const auto set_enabled = [](lv_obj_t *object, bool enabled) {
        if (enabled && lv_obj_has_state(object, LV_STATE_DISABLED)) lv_obj_clear_state(object, LV_STATE_DISABLED);
        else if (!enabled && !lv_obj_has_state(object, LV_STATE_DISABLED)) lv_obj_add_state(object, LV_STATE_DISABLED);
    };
    set_enabled(previous_track, play_queue_index > 0 && play_queue_index < play_queue.size());
    set_enabled(next_track, play_queue_index < play_queue.size() && play_queue_index + 1 < play_queue.size());
    set_enabled(progress, duration_ms != 0);
    if (!lv_obj_has_state(progress, LV_STATE_PRESSED))
        lv_slider_set_value(progress, std::clamp(percent, 0, 100), LV_ANIM_OFF);
    const auto clock = [](uint64_t ms) {
        char value[18];
        const auto seconds = static_cast<unsigned>(ms / 1000);
        std::snprintf(value, sizeof(value), "%u:%02u", seconds / 60, seconds % 60);
        return std::string(value);
    };
    set_text(play_elapsed, clock(played_ms));
    set_text(play_duration, duration_ms ? clock(duration_ms) : "—");
    if (cover != shown_cover) {
        lv_img_cache_invalidate_src(&cover_descriptor);
        shown_cover = std::move(cover);
        if (shown_cover) {
            cover_descriptor.header.cf = LV_IMG_CF_TRUE_COLOR;
            cover_descriptor.header.w = cover_descriptor.header.h = cover_side;
            cover_descriptor.data_size = sizeof(Cover);
            cover_descriptor.data = reinterpret_cast<const uint8_t *>(shown_cover->data());
            lv_img_set_src(cover_image, &cover_descriptor);
            lv_img_set_pivot(cover_image, 0, 0);
            lv_obj_invalidate(cover_image);
            lv_obj_clear_flag(cover_image, LV_OBJ_FLAG_HIDDEN);
            lv_obj_add_flag(cover_placeholder, LV_OBJ_FLAG_HIDDEN);
        } else {
            lv_obj_add_flag(cover_image, LV_OBJ_FLAG_HIDDEN);
            lv_obj_clear_flag(cover_placeholder, LV_OBJ_FLAG_HIDDEN);
        }
    }
    set_text(lyrics_hint, lyrics ? (lyrics->timed ? "Sincronizada" : "Texto completo") : title.empty()
        ? "" : no_lyrics ? "Letra indisponível" : live ? "Buscando no celular..." : "Letra ainda não salva");
    refresh_lyrics(std::move(lyrics), played_ms);
    set_text(network_status, ip.empty() ? "Wi-Fi sem endereço. Confira a rede." : "IP da caixa  " + ip);
    set_text(pair_status, phone_confirmed ? "Código confirmado." : phone_pending
        ? phone_attempts ? "Código incorreto. Confira no app." : "Digite o código gerado no app."
        : pair_code.empty() ? "Abra o pareamento para usar o app Android." : "Código da caixa  " + pair_code);
    if (phone_pending) {
        lv_obj_clear_flag(phone_pin_field, LV_OBJ_FLAG_HIDDEN);
        lv_obj_clear_flag(phone_pair_button, LV_OBJ_FLAG_HIDDEN);
    } else {
        if (lv_keyboard_get_textarea(keyboard) == phone_pin_field) hide_keyboard();
        lv_obj_add_flag(phone_pin_field, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(phone_pair_button, LV_OBJ_FLAG_HIDDEN);
    }
    set_text(hardware_status, std::string(mounted ? "microSD OK" : "microSD ausente ou inválido") +
        (touch_ready ? "    |    Toque detectado" : "    |    Toque indisponível") +
        (audio ? "    |    I²S inicializado" : "    |    I²S indisponível"));

    if (version != rendered_results) {
        lv_obj_clean(results_list);
        lv_obj_scroll_to_y(results_list, 0, LV_ANIM_OFF);
        rendered_tracks = std::move(results);
        for (size_t i = 0; i < rendered_tracks.size(); ++i) add_track_row(results_list, rendered_tracks[i], i, play_result);
        rendered_results = version;
    }
    if (catalog != current_catalog || !lv_obj_get_child_cnt(home)) {
        current_catalog = std::move(catalog);
        if (playlist_index != SIZE_MAX) playlist_index = SIZE_MAX;
        reload_library = true;
        render_home();
        const std::string name = current_catalog
            ? (current_catalog->guest ? "Convidado" : current_catalog->name) : "Perfil";
        set_text(profile_name, name);
        const auto first = !name.empty() ? static_cast<unsigned char>(name.front()) : 'L';
        const size_t initial_bytes = first < 0x80 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
        auto initial = name.empty() ? "L" : name.substr(0, initial_bytes);
        if (first >= 'a' && first <= 'z') initial.front() = char(first - 'a' + 'A');
        set_text(profile_initial, initial);
        const int counters[] = {current_catalog ? current_catalog->plays : -1,
                                current_catalog ? current_catalog->most_played_count : -1,
                                current_catalog ? current_catalog->history_count : -1};
        for (int i = 0; i < 3; ++i)
            set_text(profile_counts[i], counters[i] >= 0 ? std::to_string(counters[i]) : "—");
    }
    set_text(profile_status, current_catalog
        ? (current_catalog->guest ? "Anônimo" : live ? "Conta LomaTunes" : "Conta LomaTunes · salva no Box")
        : "Aguardando o Android");
    if (reload_library || ids != rendered_library) {
        rendered_library = std::move(ids);
        render_library(saved);
    }
}

lv_obj_t *overlay() {
    auto *object = lv_obj_create(lv_layer_top());
    lv_obj_set_size(object, width, height);
    lv_obj_set_style_pad_all(object, 24, 0);
    lv_obj_set_style_bg_color(object, lv_color_hex(ink), 0);
    lv_obj_set_style_border_width(object, 0, 0);
    lv_obj_set_style_radius(object, 0, 0);
    lv_obj_clear_flag(object, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_add_flag(object, LV_OBJ_FLAG_HIDDEN);
    return object;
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
    auto *badge = label(screen, LV_SYMBOL_AUDIO, &font_20, ink);
    lv_obj_set_style_bg_color(badge, lv_color_hex(accent), 0);
    lv_obj_set_style_bg_opa(badge, LV_OPA_COVER, 0);
    lv_obj_set_style_radius(badge, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_pad_all(badge, 9, 0);
    lv_obj_set_pos(badge, 24, 9);
    auto *name = label(screen, "LomaTunesBox", &font_28, light);
    lv_obj_set_pos(name, 76, 14);
    phone_status = label(screen, "", &font_20, muted);
    lv_obj_align(phone_status, LV_ALIGN_TOP_RIGHT, -24, 20);
    tabs = lv_tabview_create(screen, LV_DIR_TOP, 49);
    lv_obj_set_pos(tabs, 0, 60);
    lv_obj_set_size(tabs, width, height - 114);
    lv_obj_set_style_bg_color(tabs, lv_color_hex(ink), 0);
    auto *buttons = lv_tabview_get_tab_btns(tabs);
    lv_obj_set_style_bg_color(buttons, lv_color_hex(surface), 0);
    lv_obj_set_style_text_color(buttons, lv_color_hex(light), LV_PART_ITEMS);
    lv_obj_set_style_text_font(buttons, &font_20, LV_PART_ITEMS);
    constexpr auto selected = lv_style_selector_t(LV_PART_ITEMS) | lv_style_selector_t(LV_STATE_CHECKED);
    lv_obj_set_style_bg_color(buttons, lv_color_hex(0x163522), selected);
    lv_obj_set_style_text_color(buttons, lv_color_hex(accent), selected);
    lv_obj_set_style_border_color(buttons, lv_color_hex(accent), selected);
    auto *home_tab = lv_tabview_add_tab(tabs, "Início");
    auto *search_tab = lv_tabview_add_tab(tabs, "Busca");
    auto *library_tab = lv_tabview_add_tab(tabs, "Biblioteca");
    auto *profile_tab = lv_tabview_add_tab(tabs, "Perfil");
    for (auto *tab : {home_tab, search_tab, library_tab, profile_tab}) {
        lv_obj_set_style_pad_all(tab, 24, 0);
        lv_obj_set_style_bg_color(tab, lv_color_hex(ink), 0);
        lv_obj_set_scroll_dir(tab, LV_DIR_NONE);
    }
    home = new_list(home_tab, 0, 290);
    setup_search(search_tab);
    setup_library(library_tab);
    setup_profile(profile_tab);
    lv_obj_add_event_cb(tabs, [](lv_event_t *) { hide_keyboard(); }, LV_EVENT_VALUE_CHANGED, nullptr);

    player_panel = overlay();
    setup_now(player_panel);
    settings = overlay();
    lv_obj_set_pos(label(settings, "Conexão e diagnóstico", &font_28, light), 0, 32);
    lv_obj_set_pos(button(settings, "Voltar", 124, [](lv_event_t *) {
        hide_keyboard();
        lv_obj_add_flag(settings, LV_OBJ_FLAG_HIDDEN);
    }), 628, 29);
    auto *controls = lv_obj_create(settings);
    lv_obj_set_pos(controls, 0, 109);
    lv_obj_set_size(controls, 752, 302);
    lv_obj_set_style_bg_opa(controls, LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_width(controls, 0, 0);
    lv_obj_set_style_pad_all(controls, 0, 0);
    lv_obj_clear_flag(controls, LV_OBJ_FLAG_SCROLLABLE);
    setup_settings(controls);
    networks_panel = overlay();
    setup_networks(networks_panel);
    password_panel = overlay();
    setup_password(password_panel);

    auto *mini = button(screen, "", 752, [](lv_event_t *) { show_player(); });
    lv_obj_set_pos(mini, 24, 428);
    mini_title = lv_obj_get_child(mini, 0);
    lv_obj_align(mini_title, LV_ALIGN_LEFT_MID, 32, 0);
    lv_obj_set_width(mini_title, 650);
    lv_label_set_long_mode(mini_title, LV_LABEL_LONG_DOT);
    lv_obj_align(label(mini, LV_SYMBOL_AUDIO, &font_20, accent), LV_ALIGN_LEFT_MID, 0, 0);
    keyboard = lv_keyboard_create(lv_layer_top());
    lv_obj_set_style_bg_color(keyboard, lv_color_hex(ink), LV_PART_MAIN);
    lv_obj_set_style_border_width(keyboard, 0, LV_PART_MAIN);
    lv_obj_set_style_bg_opa(keyboard, LV_OPA_COVER, LV_PART_ITEMS);
    lv_obj_set_style_bg_color(keyboard, lv_color_hex(surface), LV_PART_ITEMS);
    lv_obj_set_style_text_color(keyboard, lv_color_hex(accent), LV_PART_ITEMS);
    lv_obj_set_style_text_font(keyboard, &font_20, LV_PART_ITEMS);
    lv_obj_set_style_border_width(keyboard, 0, LV_PART_ITEMS);
    lv_obj_set_style_radius(keyboard, 7, LV_PART_ITEMS);
    constexpr auto checked_key = lv_style_selector_t(LV_PART_ITEMS) | lv_style_selector_t(LV_STATE_CHECKED);
    constexpr auto pressed_key = lv_style_selector_t(LV_PART_ITEMS) | lv_style_selector_t(LV_STATE_PRESSED);
    // O teclado marca as teclas de função como checked no mapa de botões.
    lv_obj_set_style_bg_color(keyboard, lv_color_hex(surface), checked_key);
    lv_obj_set_style_text_color(keyboard, lv_color_hex(accent), checked_key);
    for (const auto state : {pressed_key, lv_style_selector_t(pressed_key | checked_key)}) {
        lv_obj_set_style_bg_color(keyboard, lv_color_hex(accent), state);
        lv_obj_set_style_text_color(keyboard, lv_color_hex(ink), state);
    }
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
    if (now >= refresh_at) {
        refresh();
        refresh_networks();
        refresh_at = now + 200;
    }
    lv_timer_handler();
    if (reveal_requested) {
        reveal_requested = false;
        controls_touched = now;
        set_lyrics_focus(false);
    }
}
} // namespace box
