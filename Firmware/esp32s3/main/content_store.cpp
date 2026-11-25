#include "content_store.hpp"

#include "cJSON.h"
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <sys/stat.h>
#include <unistd.h>
#include <utility>

namespace box {
namespace {
constexpr size_t search_limit = 24;
constexpr size_t search_json_limit = 128 * 1024;
constexpr size_t lines_limit = 200;
using Json = std::unique_ptr<cJSON, decltype(&cJSON_Delete)>;
const cJSON *member(const cJSON *item, const char *key) {
    return cJSON_GetObjectItemCaseSensitive(item, key);
}
const char *string(const cJSON *item, const char *key) {
    const char *value = cJSON_GetStringValue(member(item, key));
    return value ? value : "";
}
std::vector<Track> read_tracks(const cJSON *array, size_t count) {
    std::vector<Track> result;
    for (const cJSON *item = cJSON_IsArray(array) ? array->child : nullptr;
         item && result.size() < count; item = item->next) {
        Track track = track_from_json(item);
        if (valid_id(track.id) && !track.title.empty()) result.push_back(std::move(track));
    }
    return result;
}
cJSON *write_tracks(const std::vector<Track> &tracks) {
    auto *array = cJSON_CreateArray();
    if (array) for (const auto &track : tracks) cJSON_AddItemToArray(array, track_to_json(track));
    return array;
}
Json read_one(const std::string &path, size_t limit) {
    Json empty(nullptr, cJSON_Delete);
    FILE *file = fopen(path.c_str(), "rb");
    if (!file) return empty;
    const bool seek = fseek(file, 0, SEEK_END) == 0;
    const long size = seek ? ftell(file) : -1;
    if (size <= 0 || size_t(size) > limit || fseek(file, 0, SEEK_SET) != 0) {
        fclose(file);
        return empty;
    }
    std::string data(size_t(size), '\0');
    const bool ok = fread(data.data(), 1, data.size(), file) == data.size();
    fclose(file);
    return Json(ok ? cJSON_ParseWithOpts(data.c_str(), nullptr, true) : nullptr, cJSON_Delete);
}
Json read_json(const std::string &path, size_t limit) {
    auto data = read_one(path, limit);
    return data ? std::move(data) : read_one(path + ".bak", limit);
}
bool write_json(const std::string &path, const cJSON *value) {
    std::unique_ptr<char, decltype(&cJSON_free)> body(cJSON_PrintUnformatted(value), cJSON_free);
    if (!body) return false;
    const std::string temp = path + ".tmp", backup = path + ".bak";
    FILE *file = fopen(temp.c_str(), "wb");
    if (!file) return false;
    bool ok = fputs(body.get(), file) >= 0 && fflush(file) == 0 && fsync(fileno(file)) == 0;
    ok = (fclose(file) == 0) && ok;
    if (ok && access(path.c_str(), F_OK) == 0) {
        unlink(backup.c_str());
        ok = rename(path.c_str(), backup.c_str()) == 0;
    }
    if (ok && rename(temp.c_str(), path.c_str()) == 0) {
        unlink(backup.c_str());
        return true;
    }
    unlink(temp.c_str());
    if (access(path.c_str(), F_OK) != 0) rename(backup.c_str(), path.c_str());
    return false;
}
void erase_json(const std::string &path) {
    unlink((path + ".bak").c_str());
    unlink(path.c_str());
}
} // namespace

Track track_from_json(const cJSON *value) {
    return {string(value, "id"), clean_text(string(value, "title"), 112),
                                 clean_text(string(value, "artist"), 112)};
}

cJSON *track_to_json(const Track &track) {
    auto *value = cJSON_CreateObject();
    if (!value) return nullptr;
    cJSON_AddStringToObject(value, "id", track.id.c_str());
    cJSON_AddStringToObject(value, "title", track.title.c_str());
    cJSON_AddStringToObject(value, "artist", track.artist.c_str());
    return value;
}

std::string search_key(const std::string &query) {
    const auto clean = clean_text(query, 100);
    std::string key;
    bool space = false;
    for (size_t i = 0; i < clean.size(); ++i) {
        const auto c = static_cast<unsigned char>(clean[i]);
        // Somente texto latino precisa de tratamento de caixa para este cache.
        if (c == ' ') { space = !key.empty(); continue; }
        if (space) { key += ' '; space = false; }
        if (c >= 'A' && c <= 'Z') key += char(c + ('a' - 'A'));
        else if (c == 0xc3 && i + 1 < clean.size()) {
            auto next = static_cast<unsigned char>(clean[++i]);
            if (next >= 0x80 && next <= 0x9e && next != 0x97) next += 0x20;
            key += char(c);
            key += char(next);
        } else key += char(c);
    }
    return key;
}

ContentStore::ContentStore(std::string directory) : directory_(std::move(directory)) {}
bool ContentStore::init() {
    mkdir(directory_.c_str(), 0775);
    struct stat info{};
    mounted_ = stat(directory_.c_str(), &info) == 0 && S_ISDIR(info.st_mode);
    if (!mounted_) return false;
    catalog_ = read_catalog(read_json(directory_ + "/catalog.json", max_catalog_json).get());
    auto cached = read_json(directory_ + "/searches.json", search_json_limit);
    for (const cJSON *item = cJSON_IsArray(cached.get()) ? cached->child : nullptr;
         item && searches_.size() < search_limit; item = item->next) {
        auto key = search_key(string(item, "key"));
        const auto *tracks = member(item, "tracks");
        if (!key.empty() && cJSON_IsArray(tracks)) searches_.push_back({std::move(key), read_tracks(tracks, 10)});
    }
    return true;
}

std::shared_ptr<const Catalog> ContentStore::read_catalog(const cJSON *value) const {
    const std::string revision = string(value, "revision");
    if (revision.empty() || revision.size() > 40 ||
        revision.find_first_not_of("0123456789abcdef-") != std::string::npos) return {};
    const auto *profile = member(value, "profile");
    const auto *playlists = member(value, "playlists");
    if (!cJSON_IsObject(profile) || !cJSON_IsArray(playlists) ||
        !cJSON_IsArray(member(value, "mostPlayed")) || !cJSON_IsArray(member(value, "history")) ||
        !cJSON_IsArray(member(value, "mix"))) return {};
    auto out = std::make_shared<Catalog>();
    out->revision = revision;
    out->name = clean_text(string(profile, "name"), 80);
    out->guest = cJSON_IsTrue(member(profile, "guest"));
    const auto counter = [&](const char *key) {
        const double n = cJSON_GetNumberValue(member(profile, key));
        return n >= 0 && n <= INT32_MAX && std::floor(n) == n ? static_cast<int>(n) : -1;
    };
    out->plays = counter("plays");
    out->most_played_count = counter("mostPlayedCount");
    out->history_count = counter("historyCount");
    out->most_played = read_tracks(member(value, "mostPlayed"), 10);
    out->history = read_tracks(member(value, "history"), 16);
    for (auto *name = member(value, "mix")->child; name && out->mix.size() < 8; name = name->next) {
        const char *text = cJSON_GetStringValue(name);
        if (text && *text) out->mix.push_back(clean_text(text, 96));
    }
    for (auto *item = playlists->child; item && out->playlists.size() < 12; item = item->next) {
        auto name = clean_text(string(item, "name"), 96);
        if (!name.empty()) out->playlists.push_back({std::move(name), read_tracks(member(item, "tracks"), 15)});
    }
    return out;
}

bool ContentStore::save_catalog(const cJSON *packet, std::shared_ptr<const Catalog> value) {
    if (catalog_ && catalog_->revision == value->revision) return true;
    if (mounted_ && !write_json(directory_ + "/catalog.json", packet)) return false;
    catalog_ = std::move(value);
    return true;
}

void ContentStore::clear_catalog() {
    catalog_.reset();
    if (mounted_) erase_json(directory_ + "/catalog.json");
}

bool ContentStore::search(const std::string &key, std::vector<Track> &tracks) const {
    const auto found = std::find_if(searches_.begin(), searches_.end(),
        [&](const Search &entry) { return entry.key == key; });
    if (found == searches_.end()) return false;
    tracks = found->tracks;
    return true;
}

bool ContentStore::remember_search(std::string key, const std::vector<Track> &tracks) {
    if (key.empty()) return false;
    const auto found = std::find_if(searches_.begin(), searches_.end(),
        [&](const Search &entry) { return entry.key == key; });
    if (found != searches_.end()) searches_.erase(found);
    searches_.insert(searches_.begin(), {std::move(key), tracks});
    if (searches_.size() > search_limit) searches_.pop_back();
    if (!mounted_) return false;
    Json out(cJSON_CreateArray(), cJSON_Delete);
    if (!out) return false;
    for (const auto &search : searches_) {
        auto *item = cJSON_CreateObject();
        if (!item) return false;
        cJSON_AddItemToArray(out.get(), item);
        cJSON_AddStringToObject(item, "key", search.key.c_str());
        cJSON_AddItemToObject(item, "tracks", write_tracks(search.tracks));
    }
    return write_json(directory_ + "/searches.json", out.get());
}

std::shared_ptr<const Lyrics> lyrics_from_json(const cJSON *value) {
    const auto *lines = member(value, "lines");
    if (!cJSON_IsArray(lines)) return {};
    auto result = std::make_shared<Lyrics>();
    result->timed = cJSON_IsTrue(member(value, "timed"));
    for (auto *line = lines->child; line && result->lines.size() < lines_limit; line = line->next) {
        auto text = clean_text(string(line, "text"), 192);
        const auto *time = member(line, "ms");
        const double ms = cJSON_GetNumberValue(time);
        if (text.empty() || (result->timed && (!std::isfinite(ms) || ms < 0 || ms > 7'200'000))) continue;
        result->lines.push_back({result->timed ? static_cast<uint32_t>(ms) : 0, std::move(text)});
    }
    if (result->lines.empty()) return {};
    if (result->timed) std::stable_sort(result->lines.begin(), result->lines.end(),
        [](const LyricLine &lhs, const LyricLine &rhs) { return lhs.ms < rhs.ms; });
    return result;
}

std::shared_ptr<const Lyrics> ContentStore::lyrics(const std::string &id) const {
    if (!mounted_ || !valid_id(id)) return {};
    return lyrics_from_json(read_json(directory_ + "/" + track_file_stem(id) + ".lrc.json", max_lyrics_json).get());
}

bool ContentStore::save_lyrics(const std::string &id, const cJSON *packet) {
    if (!mounted_) return true;
    return write_json(directory_ + "/" + track_file_stem(id) + ".lrc.json", packet);
}

void ContentStore::erase_lyrics(const std::string &id) {
    if (mounted_) erase_json(directory_ + "/" + track_file_stem(id) + ".lrc.json");
}
std::shared_ptr<const Cover> ContentStore::cover(const std::string &id) const {
    if (!mounted_ || !valid_id(id)) return {};
    const std::string path = directory_ + "/" + track_file_stem(id) + ".rgb";
    FILE *file = fopen(path.c_str(), "rb");
    if (!file) return {};
    auto image = std::make_shared<Cover>();
    const bool ok = fread(image->data(), sizeof(uint16_t), image->size(), file) == image->size();
    fclose(file);
    return ok ? image : nullptr;
}

bool ContentStore::save_cover(const std::string &id, const Cover &image) {
    if (!mounted_ || !valid_id(id)) return false;
    const std::string path = directory_ + "/" + track_file_stem(id) + ".rgb";
    const std::string partial = path + ".tmp";
    FILE *file = fopen(partial.c_str(), "wb");
    if (!file) return false;
    const bool written = fwrite(image.data(), sizeof(uint16_t), image.size(), file) == image.size();
    const bool closed = fclose(file) == 0;
    if (written && closed && rename(partial.c_str(), path.c_str()) == 0) return true;
    unlink(partial.c_str());
    return false;
}

void ContentStore::erase_cover(const std::string &id) {
    if (!mounted_ || !valid_id(id)) return;
    unlink((directory_ + "/" + track_file_stem(id) + ".rgb").c_str());
}

std::vector<Track> recommendations_from_json(const cJSON *items, const std::string &id) {
    auto tracks = read_tracks(items, 10);
    std::vector<Track> unique;
    for (auto &track : tracks) {
        if (track.id != id && std::none_of(unique.begin(), unique.end(), [&](const Track &previous) {
            return previous.id == track.id;
        })) unique.push_back(std::move(track));
    }
    return unique;
}

std::shared_ptr<const std::vector<Track>> ContentStore::recommendations(const std::string &id) const {
    if (!mounted_ || !valid_id(id)) return {};
    auto value = read_json(directory_ + "/" + track_file_stem(id) + ".mix.json", 8192);
    if (!cJSON_IsArray(value.get())) return {};
    return std::make_shared<std::vector<Track>>(recommendations_from_json(value.get(), id));
}

bool ContentStore::save_recommendations(const std::string &id, const std::vector<Track> &tracks) {
    if (!mounted_ || !valid_id(id)) return false;
    Json value(write_tracks(tracks), cJSON_Delete);
    return value && write_json(directory_ + "/" + track_file_stem(id) + ".mix.json", value.get());
}

void ContentStore::erase_recommendations(const std::string &id) {
    if (mounted_ && valid_id(id)) erase_json(directory_ + "/" + track_file_stem(id) + ".mix.json");
}

} // namespace box
