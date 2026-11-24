#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace box {
constexpr size_t max_audio_bytes = 128 * 1024 * 1024;
constexpr size_t max_chunk_bytes = 64 * 1024;
constexpr size_t max_catalog_items = 120;
constexpr size_t wav_header_bytes = 44;

struct Format {
    uint32_t rate{};
    uint16_t channels{};
    size_t frame_bytes() const { return channels * sizeof(int16_t); }
    bool valid() const;
};
struct Track {
    std::string id, title, artist;
};
bool valid_id(const std::string &id);
std::string track_file_stem(const std::string &id);
std::string clean_text(const std::string &text, size_t max_bytes);
std::array<uint8_t, wav_header_bytes> wav_header(Format format, uint32_t bytes);

enum class StoreError { none, no_card, invalid, offset, limit, io, missing };
struct StoredTrack {
    Track track;
    Format format;
    size_t bytes{};
};
struct Upload {
    StoredTrack media;
    bool active{};
    uint64_t last_write_ms{};
};

// O chamador serializa o acesso à instância. Leitura e gravação do mesmo
// arquivo se alternam sob o mesmo mutex. Não há file descriptor aberto na troca de nome.
class AudioStore {
public:
    explicit AudioStore(std::string directory);
    bool init();
    bool ready() const { return ready_; }
    const Upload &upload() const { return upload_; }
    const std::vector<StoredTrack> &library() const { return library_; }
    const StoredTrack *find(const std::string &id) const;
    StoreError begin(Track track, Format format, uint64_t now);
    StoreError append(size_t offset, const uint8_t *buffer, size_t bytes, uint64_t now);
    StoreError finish(size_t expected_bytes);
    size_t read(const std::string &id, bool incoming, size_t offset, uint8_t *buffer, size_t size) const;
    bool erase(const std::string &id);
    void discard();
private:
    std::string file(const std::string &id, const char *extension) const;
    bool index(const std::string &id);
    std::string directory_;
    bool ready_{};
    Upload upload_;
    std::vector<StoredTrack> library_;
};
}
