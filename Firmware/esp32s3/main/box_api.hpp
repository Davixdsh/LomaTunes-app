#pragma once
#include "content_store.hpp"
#include <mutex>

namespace box {
constexpr char phone_unavailable[] = "Celular indisponível. Conecte o celular para continuar.";
constexpr size_t max_search_results = 10;
constexpr uint64_t heartbeat_timeout_ms = 8000;
constexpr uint64_t upload_timeout_ms = 45000;

struct Player {
    Track track;
    Format format;
    uint32_t generation{};
    size_t position{};
    bool incoming{};
    bool paused{};
    bool buffering{};
};

enum class RequestType { none, search, play };
struct Request {
    RequestType type{};
    uint32_t seq{};
    Track track;
    std::string query;
};

struct Runtime {
    Runtime();
    std::mutex mutex;
    AudioStore store;
    ContentStore content;
    Request request;
    std::vector<Track> results;
    uint32_t results_version{};
    std::string notice;
    std::string pin, token;
    std::string phone_pin, phone_ticket, phone_pair_key;
    uint64_t phone_pair_until{};
    uint64_t pin_until{}, last_phone{}, request_started{};
    unsigned pin_attempts{};
    bool audio_ready{};
    bool audio_test{};
    int volume = 55;
    Player player;
    std::shared_ptr<const Lyrics> active_lyrics;
    bool lyrics_unavailable{};
    std::shared_ptr<const Cover> active_cover;
    std::shared_ptr<const std::vector<Track>> active_recommendations;
    std::string autoplay_id;
    bool live() const;
    void queue_search(std::string query);
    bool queue_track(const Track &track);
    void seek(unsigned percent);
    void stop(bool cancel_autoplay = true);
    void play(const StoredTrack &item, bool incoming);
    void recycle_transfer();
    void open_pairing();
    bool confirm_phone_pairing(const std::string &code);
    uint32_t sequence{};
};

Runtime &runtime();
uint64_t now_ms();
size_t prefill_bytes(Format format);
bool start_api();
bool start_audio_task();
}
