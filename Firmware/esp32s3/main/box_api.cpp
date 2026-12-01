#include "box_api.hpp"
#include "board.hpp"
#include "hardware.hpp"

#include <algorithm>
#include <cerrno>
#include <cmath>
#include <cstdlib>
#include <cstdio>
#include <cstring>
#include <memory>
#include <new>
#include <utility>
#include "cJSON.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "mbedtls/base64.h"
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>

namespace box {
uint64_t now_ms() { return uint64_t(esp_timer_get_time()) / 1000; }
size_t prefill_bytes(Format format) { return format.rate * format.frame_bytes() * 3; }
Runtime::Runtime() : store(board::audio_directory), content(board::audio_directory) {}
Runtime &runtime() { static Runtime instance; return instance; }

bool Runtime::live() const { return last_phone && now_ms() - last_phone < heartbeat_timeout_ms; }
void Runtime::queue_search(std::string query) {
    query = clean_text(query, 100);
    const auto key = search_key(query);
    if (key.empty()) return;
    if (request.type == RequestType::search) {
        notice = "Aguarde o pedido atual."; return;
    }
    if (content.search(key, results)) {
        ++results_version;
        notice = results.empty() ? "Nenhuma música na busca salva." : "Resultados da busca salva.";
        return;
    }
    if (!live()) { notice = phone_unavailable; return; }
    if (request.type != RequestType::none || store.upload().active) {
        notice = "Aguarde o envio atual."; return;
    }
    if (++sequence > 0x7fffffffU) sequence = 1;
    request = {RequestType::search, sequence, {}, std::move(query)};
    request_started = now_ms();
    results.clear();
    ++results_version;
    notice = "Buscando no celular...";
}
bool Runtime::queue_track(const Track &track) {
    if (const auto *cached = store.find(track.id)) {
        autoplay_id.clear();
        play(*cached, false);
        return audio_ready;
    }
    if (!live()) { notice = phone_unavailable; return false; }
    if (request.type != RequestType::none || store.upload().active) {
        notice = "Aguarde o envio atual."; return false;
    }
    if (++sequence > 0x7fffffffU) sequence = 1;
    request = {RequestType::play, sequence, track, {}};
    request_started = now_ms();
    notice = "Preparando o áudio no celular...";
    return true;
}
void Runtime::seek(unsigned percent) {
    const auto *cached = player.incoming ? nullptr : store.find(player.track.id);
    const size_t frame = player.format.frame_bytes();
    if (!cached || !frame || cached->bytes < frame) return;
    const size_t position = cached->bytes * uint64_t(std::min(percent, 100U)) / 100U / frame * frame;
    player.position = std::min(position, cached->bytes - frame);
    ++player.generation;  // Descarte a atualização de posição do bloco I²S anterior.
}
void Runtime::stop(bool cancel_autoplay) {
    const uint32_t generation = player.generation + 1;
    player = {};
    player.generation = generation;
    active_lyrics.reset();
    active_cover.reset();
    active_recommendations.reset();
    lyrics_unavailable = false;
    if (cancel_autoplay) autoplay_id.clear();
}
void Runtime::play(const StoredTrack &item, bool incoming) {
    if (!audio_ready) { notice = "Saída de áudio indisponível."; return; }
    if (player.track.id != item.track.id) {
        active_lyrics = content.lyrics(item.track.id);
        active_cover = content.cover(item.track.id);
        active_recommendations = content.recommendations(item.track.id);
        lyrics_unavailable = false;
    }
    player = {item.track, item.format, player.generation + 1, 0, incoming, false, false};
    notice.clear();
}
void Runtime::recycle_transfer() {
    const auto &upload = store.upload();
    const bool has_buffered_playback = player.incoming && !player.paused &&
        player.track.id == upload.media.track.id && player.position < upload.media.bytes;
    if (upload.active && now_ms() - upload.last_write_ms > upload_timeout_ms && !has_buffered_playback) {
        if (player.incoming && player.track.id == upload.media.track.id) stop();
        store.discard();
        autoplay_id.clear();
        if (request.type == RequestType::play) request = {};
        notice = "Envio interrompido. Tente enviar a faixa novamente.";
    }
    if (request.type != RequestType::none && !upload.active &&
        now_ms() - request_started > 120000) {
        request = {};
        notice = live() ? "O celular demorou a responder." : phone_unavailable;
    }
}
void Runtime::open_pairing() {
    char buffer[7];
    snprintf(buffer, sizeof(buffer), "%06lu", static_cast<unsigned long>(esp_random() % 1000000));
    pin = buffer;
    pin_until = now_ms() + 120000;
    pin_attempts = 0;
    phone_pin.clear();
    phone_ticket.clear();
    phone_pair_key.clear();
    phone_pair_until = 0;
}

namespace {
using Json = std::unique_ptr<cJSON, decltype(&cJSON_Delete)>;
Json object() { return Json(cJSON_CreateObject(), cJSON_Delete); }
std::string str(cJSON *json, const char *key) {
    const char *value = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(json, key));
    return value ? value : "";
}
bool number(cJSON *json, const char *key, uint32_t max, uint32_t &result) {
    const auto *value = cJSON_GetObjectItemCaseSensitive(json, key);
    if (!cJSON_IsNumber(value)) return false;
    double n = value->valuedouble;
    if (!std::isfinite(n) || n < 0 || n > max || std::floor(n) != n) return false;
    result = static_cast<uint32_t>(n);
    return true;
}
esp_err_t respond(httpd_req_t *req, Json json, const char *status = "200 OK") {
    if (!json) return ESP_FAIL;
    char *body = cJSON_PrintUnformatted(json.get());
    if (!body) return ESP_FAIL;
    httpd_resp_set_status(req, status);
    httpd_resp_set_type(req, "application/json");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    esp_err_t result = httpd_resp_sendstr(req, body);
    cJSON_free(body);
    return result;
}
esp_err_t error(httpd_req_t *req, const char *status, const char *message, bool close = false) {
    if (close) httpd_resp_set_hdr(req, "Connection", "close");
    auto json = object();
    cJSON_AddStringToObject(json.get(), "error", message);
    const auto sent = respond(req, std::move(json), status);
    return close ? ESP_FAIL : sent;
}
esp_err_t ok(httpd_req_t *req) {
    auto json = object();
    cJSON_AddBoolToObject(json.get(), "ok", true);
    return respond(req, std::move(json));
}
esp_err_t store_error(httpd_req_t *req, StoreError failure) {
    switch (failure) {
        case StoreError::no_card: return error(req, "503 Service Unavailable", "Insira um microSD FAT32 e reinicie a caixa.");
        case StoreError::invalid: return error(req, "400 Bad Request", "Formato ou tamanho do bloco inválido.");
        case StoreError::offset: return error(req, "409 Conflict", "Outro envio está aberto ou o deslocamento não confere.");
        case StoreError::limit: return error(req, "507 Insufficient Storage", "Limite de arquivo ou biblioteca do microSD atingido.");
        case StoreError::io: return error(req, "507 Insufficient Storage", "Erro ao gravar no microSD. Verifique o espaço e o cartão.");
        case StoreError::missing: return error(req, "404 Not Found", "Envio não encontrado.");
        default: return ok(req);
    }
}

bool receive(httpd_req_t *req, void *out, size_t bytes) {
    auto *buffer = static_cast<char *>(out);
    const uint64_t deadline = now_ms() + 5000;
    size_t received = 0;
    while (received < bytes && now_ms() < deadline) {
        const int read = httpd_req_recv(req, buffer + received, bytes - received);
        if (read == HTTPD_SOCK_ERR_TIMEOUT) continue;
        if (read <= 0) return false;
        received += read;
    }
    return received == bytes;
}
Json body_json(httpd_req_t *req, size_t max) {
    if (!req->content_len || req->content_len > max) return Json(nullptr, cJSON_Delete);
    std::string data(req->content_len, '\0');
    if (!receive(req, data.data(), data.size())) return Json(nullptr, cJSON_Delete);
    return Json(cJSON_ParseWithOpts(data.c_str(), nullptr, true), cJSON_Delete);
}
bool secure_equal(const std::string &expected, const char *value) {
    if (expected.empty() || expected.size() != strlen(value)) return false;
    unsigned mismatch = 0;
    for (size_t i = 0; i < expected.size(); ++i) mismatch |= expected[i] ^ value[i];
    return mismatch == 0;
}
bool authorize(httpd_req_t *req) {
    char token[33]{};
    if (httpd_req_get_hdr_value_str(req, "X-Box-Key", token, sizeof(token)) != ESP_OK) return false;
    auto &box = runtime();
    std::lock_guard lock(box.mutex);
    if (!secure_equal(box.token, token)) return false;
    box.last_phone = now_ms();
    return true;
}

std::string save_pairing(Runtime &box) {
    uint8_t bytes[16];
    esp_fill_random(bytes, sizeof(bytes));
    char text[33]{};
    for (size_t i = 0; i < sizeof(bytes); ++i) snprintf(text + 2 * i, 3, "%02x", bytes[i]);
    const std::string key(text);
    if (!save_token(key)) return {};
    box.token = key;
    box.content.clear_catalog();
    box.request = {};
    box.store.discard();
    if (box.player.incoming) box.stop();
    box.autoplay_id.clear();
    box.pin.clear();
    box.pin_until = 0;
    box.last_phone = now_ms();
    return key;
}

esp_err_t pair(httpd_req_t *req) {
    auto json = body_json(req, 160);
    if (!json) return error(req, "400 Bad Request", "Código inválido.", true);
    const auto mode = str(json.get(), "mode");
    const auto pin = str(json.get(), "pin");
    const auto ticket = str(json.get(), "ticket");
    auto &box = runtime();
    auto answer = object();
    std::string key;
    bool pending = false;
    bool allowed = false;
    {
        std::lock_guard lock(box.mutex);
        const auto now = now_ms();
        const bool window = now < box.pin_until && box.pin_attempts < 5;
        if (mode == "status") {
            if (secure_equal(box.phone_ticket, ticket.c_str()) && !box.phone_ticket.empty()) {
                pending = window && !box.phone_pin.empty();
                if (now < box.phone_pair_until) key = box.phone_pair_key;
            }
        } else if (mode == "phone") {
            if (window && box.phone_ticket.empty() && pin.size() == 6 &&
                pin.find_first_not_of("0123456789") == std::string::npos &&
                ticket.size() == 32 && ticket.find_first_not_of("0123456789abcdef") == std::string::npos) {
                box.phone_pin = pin;
                box.phone_ticket = ticket;
                pending = true;
            }
        } else if (mode.empty() && window && box.phone_ticket.empty()) {
            ++box.pin_attempts;
            allowed = secure_equal(box.pin, pin.c_str());
            if (allowed) key = save_pairing(box);
        }
    }
    if (mode == "status" || (mode == "phone" && pending)) {
        cJSON_AddBoolToObject(answer.get(), "pending", pending);
    } else if (!allowed) {
        return error(req, "403 Forbidden", "Abra um novo pareamento na caixa e confira o código.");
    } else if (key.empty()) {
        return error(req, "500 Internal Server Error", "A caixa não salvou o pareamento.");
    }
    if (!key.empty()) cJSON_AddStringToObject(answer.get(), "key", key.c_str());
    return respond(req, std::move(answer));
}
esp_err_t state(httpd_req_t *req) {
    auto answer = object();
    auto &box = runtime();
    {
        std::lock_guard lock(box.mutex);
        cJSON_AddNumberToObject(answer.get(), "version", 1);
        cJSON_AddNumberToObject(answer.get(), "content", 1);
        const auto &catalog = box.content.catalog();
        cJSON_AddStringToObject(answer.get(), "catalogRevision", catalog ? catalog->revision.c_str() : "");
        if (!box.player.track.id.empty() && !box.active_lyrics && !box.lyrics_unavailable) {
            cJSON_AddItemToObject(answer.get(), "lyricsFor", track_to_json(box.player.track));
        }
        if (!box.player.track.id.empty() && !box.active_recommendations)
            cJSON_AddItemToObject(answer.get(), "recommendationsFor", track_to_json(box.player.track));
        if (!box.player.track.id.empty() && !box.active_cover)
            cJSON_AddStringToObject(answer.get(), "coverFor", box.player.track.id.c_str());
        cJSON_AddBoolToObject(answer.get(), "sd", box.store.ready());
        cJSON_AddBoolToObject(answer.get(), "audio", box.audio_ready);
        cJSON_AddStringToObject(answer.get(), "notice", box.notice.c_str());
        if (box.request.type == RequestType::none) cJSON_AddNullToObject(answer.get(), "request");
        else {
            auto *pending = cJSON_AddObjectToObject(answer.get(), "request");
            cJSON_AddNumberToObject(pending, "seq", box.request.seq);
            if (box.request.type == RequestType::search) {
                cJSON_AddStringToObject(pending, "type", "search");
                cJSON_AddStringToObject(pending, "query", box.request.query.c_str());
            } else {
                cJSON_AddStringToObject(pending, "type", "play");
                cJSON_AddItemToObject(pending, "track", track_to_json(box.request.track));
            }
        }
    }
    return respond(req, std::move(answer));
}
esp_err_t complete_request(httpd_req_t *req, cJSON *payload) {
    uint32_t seq;
    if (!number(payload, "seq", 0x7fffffffU, seq))
        return error(req, "400 Bad Request", "Pedido inválido.");
    std::vector<Track> tracks;
    auto *items = cJSON_GetObjectItemCaseSensitive(payload, "tracks");
    if (!cJSON_IsArray(items)) items = nullptr;
    cJSON *item = nullptr;
    cJSON_ArrayForEach(item, items) {
        Track track = track_from_json(item);
        if (valid_id(track.id) && !track.title.empty()) tracks.push_back(std::move(track));
        if (tracks.size() == max_search_results) break;
    }
    auto &box = runtime();
    {
        std::lock_guard lock(box.mutex);
        if (box.request.type == RequestType::none || box.request.seq != seq) return ok(req);
        const auto message = clean_text(str(payload, "error"), 180);
        if (box.request.type == RequestType::search) {
            box.notice = !message.empty() ? message : tracks.empty() ? "Nenhuma música encontrada." : "";
            if (message.empty() && cJSON_IsArray(items)) {
                box.content.remember_search(search_key(box.request.query), tracks);
            }
            box.results = std::move(tracks);
            ++box.results_version;
        } else if (!message.empty()) {
            box.notice = message;
            if (box.store.upload().active && box.store.upload().media.track.id == box.request.track.id) {
                // O que já chegou continua disponível ao player até acabar o buffer.
                box.autoplay_id.clear();
            }
        }
        box.request = {};
    }
    return ok(req);
}
esp_err_t play_local(httpd_req_t *req, cJSON *payload) {
    const auto id = str(payload, "id");
    if (!valid_id(id)) return error(req, "400 Bad Request", "Faixa inválida.");
    auto answer = object();
    auto &box = runtime();
    {
        std::lock_guard lock(box.mutex);
        const auto *item = box.store.find(id);
        if (item) box.queue_track(item->track);
        cJSON_AddBoolToObject(answer.get(), "cached", item != nullptr);
    }
    return respond(req, std::move(answer));
}
esp_err_t begin(httpd_req_t *req, cJSON *payload) {
    Track track = track_from_json(payload);
    uint32_t rate, channels;
    if (!valid_id(track.id) || !number(payload, "rate", 48000, rate) ||
        !number(payload, "channels", 2, channels)) return store_error(req, StoreError::invalid);
    const std::string id = track.id;
    auto answer = object();
    auto &box = runtime();
    StoreError result = StoreError::none;
    {
        std::lock_guard lock(box.mutex);
        if (const auto *cached = box.store.find(id)) {
            box.play(*cached, false);
            cJSON_AddBoolToObject(answer.get(), "cached", true);
        } else {
            const bool resuming = box.store.upload().active;
            result = box.store.begin(std::move(track), {rate, uint16_t(channels)}, now_ms());
            if (result == StoreError::none) {
                if (!resuming) box.autoplay_id = id;
                if (box.player.track.id.empty()) box.notice = "Carregando áudio...";
                cJSON_AddBoolToObject(answer.get(), "cached", false);
                cJSON_AddNumberToObject(answer.get(), "offset", box.store.upload().media.bytes);
            }
        }
    }
    return result == StoreError::none ? respond(req, std::move(answer)) : store_error(req, result);
}
esp_err_t chunk(httpd_req_t *req) {
    char id[12], offset[12];
    if (req->content_len == 0 || req->content_len > max_chunk_bytes ||
        httpd_req_get_hdr_value_str(req, "X-Track", id, sizeof(id)) != ESP_OK || !valid_id(id) ||
        httpd_req_get_hdr_value_str(req, "X-Offset", offset, sizeof(offset)) != ESP_OK ||
        offset[0] == '\0' || strspn(offset, "0123456789") != strlen(offset))
        return error(req, "400 Bad Request", "Bloco de áudio inválido.", true);
    errno = 0;
    const auto start = strtoul(offset, nullptr, 10);
    if (errno || start > max_audio_bytes) return error(req, "400 Bad Request", "Deslocamento inválido.", true);
    auto free_buffer = [](uint8_t *p) { heap_caps_free(p); };
    std::unique_ptr<uint8_t, decltype(free_buffer)> buffer(
        static_cast<uint8_t *>(heap_caps_malloc(req->content_len, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)), free_buffer);
    if (!buffer) return error(req, "503 Service Unavailable", "Buffer indisponível.", true);
    if (!receive(req, buffer.get(), req->content_len))
        return error(req, "408 Request Timeout", "Bloco incompleto.", true);

    auto &box = runtime();
    StoreError result = StoreError::missing;
    size_t written = 0;
    {
        std::lock_guard lock(box.mutex);
        const auto &upload = box.store.upload();
        if (upload.active && upload.media.track.id == id) {
            result = box.store.append(start, buffer.get(), req->content_len, now_ms());
            written = upload.media.bytes;
            if (result == StoreError::none && box.autoplay_id == id && written >= prefill_bytes(upload.media.format)) {
                box.play(upload.media, true);
                box.autoplay_id.clear();
            }
        }
    }
    if (result != StoreError::none) return store_error(req, result);
    auto answer = object();
    cJSON_AddNumberToObject(answer.get(), "offset", written);
    return respond(req, std::move(answer));
}
esp_err_t finish(httpd_req_t *req, cJSON *payload) {
    const auto id = str(payload, "id");
    uint32_t bytes;
    if (!valid_id(id) || !number(payload, "bytes", max_audio_bytes, bytes))
        return store_error(req, StoreError::invalid);
    auto &box = runtime();
    StoreError result = StoreError::missing;
    {
        std::lock_guard lock(box.mutex);
        if (const auto *existing = box.store.find(id)) {
            result = existing->bytes == bytes ? StoreError::none : StoreError::offset;
        } else if (box.store.upload().active && box.store.upload().media.track.id == id) {
            result = box.store.finish(bytes);
            if (result == StoreError::none) {
                if (box.player.track.id == id && box.player.incoming) {
                    box.player.incoming = false;
                    if (box.active_cover) box.content.save_cover(id, *box.active_cover);
                    if (box.active_recommendations && !box.active_recommendations->empty())
                        box.content.save_recommendations(id, *box.active_recommendations);
                }
                if (box.autoplay_id == id) box.play(*box.store.find(id), false);
                box.autoplay_id.clear();
                box.notice = "Faixa salva no microSD.";
            }
        }
    }
    return store_error(req, result);
}

esp_err_t catalog_update(httpd_req_t *req, const cJSON *payload) {
    auto &box = runtime();
    auto catalog = box.content.read_catalog(payload);
    if (!catalog) return error(req, "400 Bad Request", "Catálogo inválido.");
    std::lock_guard lock(box.mutex);
    if (!box.content.save_catalog(payload, std::move(catalog))) return store_error(req, StoreError::io);
    return ok(req);
}
esp_err_t lyrics_update(httpd_req_t *req, cJSON *payload) {
    const auto id = str(payload, "id");
    if (!valid_id(id)) return error(req, "400 Bad Request", "Faixa inválida.");
    auto lyrics = lyrics_from_json(payload);
    const bool unavailable = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(payload, "unavailable"));
    if (!lyrics && !unavailable) return error(req, "400 Bad Request", "Letra inválida.");
    auto &box = runtime();
    std::lock_guard lock(box.mutex);
    const bool current = box.player.track.id == id;
    if (lyrics && (current || box.store.find(id))) {
        if (current) {
            box.active_lyrics = std::move(lyrics);
            box.lyrics_unavailable = false;
        }
        if (!box.content.save_lyrics(id, payload)) return store_error(req, StoreError::io);
    } else if (unavailable && current && !box.active_lyrics) {
        box.lyrics_unavailable = true;
    }
    return ok(req);
}

esp_err_t cover_update(httpd_req_t *req, cJSON *payload) {
    const auto id = str(payload, "id");
    const char *encoded = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(payload, "rgb"));
    if (!valid_id(id) || !encoded) return error(req, "400 Bad Request", "Capa inválida.");
    auto image = std::make_shared<Cover>();
    size_t written{};
    if (mbedtls_base64_decode(reinterpret_cast<uint8_t *>(image->data()), sizeof(Cover), &written,
                             reinterpret_cast<const uint8_t *>(encoded), strlen(encoded)) != 0 ||
        written != sizeof(Cover)) return error(req, "400 Bad Request", "Capa inválida.");

    auto &box = runtime();
    std::lock_guard lock(box.mutex);
    if (box.player.track.id == id) box.active_cover = image;
    if (box.store.find(id) && !box.content.save_cover(id, *image)) return store_error(req, StoreError::io);
    return ok(req);
}

esp_err_t recommendations_update(httpd_req_t *req, cJSON *payload) {
    const auto id = str(payload, "id");
    const auto *items = cJSON_GetObjectItemCaseSensitive(payload, "tracks");
    if (!valid_id(id) || !cJSON_IsArray(items))
        return error(req, "400 Bad Request", "Recomendações inválidas.");
    auto tracks = std::make_shared<std::vector<Track>>(recommendations_from_json(items, id));
    auto &box = runtime();
    std::lock_guard lock(box.mutex);
    if (box.player.track.id == id) box.active_recommendations = tracks;
    if (!tracks->empty() && box.store.find(id) && !box.content.save_recommendations(id, *tracks))
        return store_error(req, StoreError::io);
    return ok(req);
}

esp_err_t post(httpd_req_t *req) {
    if (!strcmp(req->uri, "/v1/pair")) return pair(req);
    if (!authorize(req)) return error(req, "401 Unauthorized", "Pareie o celular com a caixa.", true);
    if (!strcmp(req->uri, "/v1/audio/chunk")) return chunk(req);
    const char *uri = req->uri;
    const bool catalog = !strcmp(uri, "/v1/catalog");
    const bool lyrics = !strcmp(uri, "/v1/lyrics");
    const bool cover = !strcmp(uri, "/v1/cover");
    auto payload = body_json(req, catalog ? max_catalog_json : lyrics ? max_lyrics_json : cover ? max_cover_json : 8192);
    if (!payload) return error(req, "400 Bad Request", "Corpo JSON inválido.", true);
    if (catalog) return catalog_update(req, payload.get());
    if (lyrics) return lyrics_update(req, payload.get());
    if (cover) return cover_update(req, payload.get());
    if (!strcmp(uri, "/v1/recommendations")) return recommendations_update(req, payload.get());
    if (!strcmp(uri, "/v1/results")) return complete_request(req, payload.get());
    if (!strcmp(uri, "/v1/play")) return play_local(req, payload.get());
    if (!strcmp(uri, "/v1/audio/begin")) return begin(req, payload.get());
    if (!strcmp(uri, "/v1/audio/end")) return finish(req, payload.get());
    return error(req, "404 Not Found", "Rota desconhecida.");
}
esp_err_t get(httpd_req_t *req) {
    if (!authorize(req)) return error(req, "401 Unauthorized", "Pareie o celular com a caixa.");
    return state(req);
}

void audio_task(void *) {
    static int16_t input[2048], output[4096];
    auto &box = runtime();
    while (true) {
        Format format;
        uint32_t generation = 0;
        size_t bytes = 0;
        int volume = 0;
        bool test = false;
        {
            std::lock_guard lock(box.mutex);
            box.recycle_transfer();
            auto &p = box.player;
            test = box.audio_test && box.audio_ready && p.track.id.empty();
            box.audio_test = false;
            if (!p.paused && !p.track.id.empty()) {
                const auto &incoming = box.store.upload();
                format = p.format;
                generation = p.generation;
                volume = box.volume;
                const bool waiting = p.incoming && p.buffering &&
                    now_ms() - incoming.last_write_ms <= upload_timeout_ms &&
                    incoming.media.bytes < p.position + prefill_bytes(format);
                if (!waiting) bytes = box.store.read(p.track.id, p.incoming, p.position,
                    reinterpret_cast<uint8_t *>(input), sizeof(input));
                if (bytes) p.buffering = false;
                else if (p.incoming) p.buffering = true;
                else box.stop(false);
            }
        }
        if (test) {
            // 400 Hz, ganho baixo e duração limitada. Mesmo caminho I²S do áudio.
            constexpr size_t frames = 480;
            for (size_t i = 0; i < frames; ++i) {
                auto sample = static_cast<int16_t>(1800 * std::sin(6.283185307 * double(i) / 120.0));
                output[2 * i] = output[2 * i + 1] = sample;
            }
            for (int i = 0; i < 30; ++i) {
                if (!write_audio(48000, output, frames)) break;
            }
            continue;
        }
        if (!bytes) {
            vTaskDelay(pdMS_TO_TICKS(15));
            continue;
        }
        const size_t frames = bytes / format.frame_bytes();
        for (size_t i = 0; i < frames; ++i) {
            int value = input[i * format.channels];
            if (format.channels == 2) value = (value + input[i * 2 + 1]) / 2;
            output[2 * i] = output[2 * i + 1] = int16_t(value * volume / 100);
        }
        const bool written = write_audio(format.rate, output, frames);
        {
            std::lock_guard lock(box.mutex);
            if (box.player.generation == generation) {
                if (written) box.player.position += bytes;
                else { box.stop(); box.notice = "Falha na saída de áudio I²S."; }
            }
        }
    }
}
} // namespace

bool Runtime::confirm_phone_pairing(const std::string &code) {
    std::lock_guard lock(mutex);
    if (phone_pin.empty() || now_ms() >= pin_until || pin_attempts >= 5) return false;
    ++pin_attempts;
    if (!secure_equal(phone_pin, code.c_str())) return false;
    phone_pair_key = save_pairing(*this);
    if (phone_pair_key.empty()) return false;
    phone_pin.clear();
    phone_pair_until = now_ms() + 30000;
    return true;
}

bool start_audio_task() { return xTaskCreate(audio_task, "loma_audio", 6144, nullptr, 7, nullptr) == pdPASS; }
bool start_api() {
    httpd_handle_t server = nullptr;
    httpd_config_t cfg = HTTPD_DEFAULT_CONFIG();
    cfg.max_uri_handlers = 12;
    cfg.max_open_sockets = 4;
    cfg.lru_purge_enable = true;
    cfg.recv_wait_timeout = 2;
    cfg.send_wait_timeout = 2;
    cfg.stack_size = 8192;
    if (httpd_start(&server, &cfg) != ESP_OK) return false;
    const httpd_uri_t status{.uri = "/v1/state", .method = HTTP_GET, .handler = get, .user_ctx = nullptr};
    if (httpd_register_uri_handler(server, &status) != ESP_OK) { httpd_stop(server); return false; }
    for (const char *uri : {"/v1/pair", "/v1/results", "/v1/play", "/v1/audio/begin", "/v1/audio/chunk", "/v1/audio/end", "/v1/catalog", "/v1/lyrics", "/v1/cover", "/v1/recommendations"}) {
        const httpd_uri_t route{.uri = uri, .method = HTTP_POST, .handler = post, .user_ctx = nullptr};
        if (httpd_register_uri_handler(server, &route) != ESP_OK) { httpd_stop(server); return false; }
    }
    return true;
}
} // namespace box
