#pragma once

#include "audio_store.hpp"
#include <memory>

struct cJSON;

namespace box {
constexpr size_t max_catalog_json = 64 * 1024;
constexpr size_t max_lyrics_json = 32 * 1024;

constexpr size_t cover_side = 112;
using Cover = std::array<uint16_t, cover_side * cover_side>;
constexpr size_t max_cover_json = 36 * 1024;

struct Playlist {
    std::string name;
    std::vector<Track> tracks;
};

struct Catalog {
    std::string revision, name;
    bool guest = true;
    // -1 indica um catálogo antigo, anterior à sincronização dos contadores.
    int plays = -1, most_played_count = -1, history_count = -1;
    std::vector<Track> most_played, history;
    std::vector<std::string> mix;
    std::vector<Playlist> playlists;
};

struct LyricLine {
    uint32_t ms{};
    std::string text;
};

struct Lyrics {
    bool timed{};
    std::vector<LyricLine> lines;
};

Track track_from_json(const cJSON *value);
cJSON *track_to_json(const Track &track);
std::string search_key(const std::string &query);

// As operações são serializadas pelo mutex do Runtime.
class ContentStore {
public:
    explicit ContentStore(std::string directory);
    bool init();
    const std::shared_ptr<const Catalog> &catalog() const { return catalog_; }
    std::shared_ptr<const Catalog> read_catalog(const cJSON *value) const;
    bool save_catalog(const cJSON *packet, std::shared_ptr<const Catalog> value);
    void clear_catalog();

    bool search(const std::string &key, std::vector<Track> &tracks) const;
    bool remember_search(std::string key, const std::vector<Track> &tracks);
    std::shared_ptr<const Lyrics> lyrics(const std::string &id) const;
    bool save_lyrics(const std::string &id, const cJSON *packet);
    void erase_lyrics(const std::string &id);
    std::shared_ptr<const Cover> cover(const std::string &id) const;
    bool save_cover(const std::string &id, const Cover &image);
    std::shared_ptr<const std::vector<Track>> recommendations(const std::string &id) const;
    bool save_recommendations(const std::string &id, const std::vector<Track> &tracks);
    void erase_recommendations(const std::string &id);
    void erase_cover(const std::string &id);
private:
    struct Search {
        std::string key;
        std::vector<Track> tracks;
    };
    std::string directory_;
    bool mounted_{};
    std::shared_ptr<const Catalog> catalog_;
    std::vector<Search> searches_;
};

std::vector<Track> recommendations_from_json(const cJSON *array, const std::string &id);
std::shared_ptr<const Lyrics> lyrics_from_json(const cJSON *value);
}
