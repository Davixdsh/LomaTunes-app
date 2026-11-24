#include "audio_store.hpp"

#include <algorithm>
#include <cstdio>
#include <cstring>
#include <dirent.h>
#include <sys/stat.h>
#include <unistd.h>
#include <utility>

namespace box {
namespace {
void put16(uint8_t *p, uint16_t value) {
    p[0] = value & 255;
    p[1] = value >> 8;
}
void put32(uint8_t *p, uint32_t value) {
    put16(p, value & 65535);
    put16(p + 2, value >> 16);
}
uint16_t get16(const uint8_t *p) { return p[0] | (uint16_t(p[1]) << 8); }
uint32_t get32(const uint8_t *p) { return get16(p) | (uint32_t(get16(p + 2)) << 16); }
bool sync_close(FILE *file, bool ok) {
    if (ok) ok = fflush(file) == 0 && fsync(fileno(file)) == 0;
    return fclose(file) == 0 && ok;
}
} // namespace

bool Format::valid() const {
    return (rate == 44100 || rate == 48000 || rate == 32000 || rate == 24000 ||
            rate == 22050 || rate == 16000 || rate == 12000 || rate == 11025 || rate == 8000)
        && (channels == 1 || channels == 2);
}

bool valid_id(const std::string &id) {
    return id.size() == 11 && std::all_of(id.begin(), id.end(), [](unsigned char c) {
        return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
               (c >= '0' && c <= '9') || c == '-' || c == '_';
    });
}

std::string clean_text(const std::string &text, size_t max_bytes) {
    std::string output;
    for (size_t i = 0; i < text.size() && output.size() < max_bytes;) {
        unsigned char c = text[i];
        size_t count = c < 0x80 ? 1 : c < 0xe0 ? 2 : c < 0xf0 ? 3 : 4;
        if ((c >= 0x80 && c < 0xc2) || c > 0xf4 || i + count > text.size()) break;
        if (output.size() + count > max_bytes) break;
        if (c < 0x20 || c == 0x7f) output += ' ';
        else output.append(text, i, count);
        i += count;
    }
    return output;
}

std::array<uint8_t, wav_header_bytes> wav_header(Format format, uint32_t bytes) {
    std::array<uint8_t, wav_header_bytes> header{};
    auto *p = header.data();
    memcpy(p, "RIFF", 4);
    put32(p + 4, 36 + bytes);
    memcpy(p + 8, "WAVEfmt ", 8);
    put32(p + 16, 16);
    put16(p + 20, 1);
    put16(p + 22, format.channels);
    put32(p + 24, format.rate);
    put32(p + 28, format.rate * format.frame_bytes());
    put16(p + 32, format.frame_bytes());
    put16(p + 34, 16);
    memcpy(p + 36, "data", 4);
    put32(p + 40, bytes);
    return header;
}

AudioStore::AudioStore(std::string directory) : directory_(std::move(directory)) {}
std::string track_file_stem(const std::string &id) {
    // FAT preserva a escrita do nome, mas compara sem diferenciar caixa. O ID
    // codificado em hexadecimal evita colisão entre IDs do YouTube com caixa diferente.
    static constexpr char hex[] = "0123456789abcdef";
    std::string path;
    path.reserve(id.size() * 2);
    for (unsigned char c : id) {
        path += hex[c >> 4];
        path += hex[c & 15];
    }
    return path;
}

std::string AudioStore::file(const std::string &id, const char *extension) const {
    return directory_ + '/' + track_file_stem(id) + extension;
}

bool AudioStore::init() {
    mkdir(directory_.c_str(), 0775);
    DIR *dir = opendir(directory_.c_str());
    if (!dir) return false;
    library_.clear();
    while (const dirent *entry = readdir(dir)) {
        const std::string name(entry->d_name);
        if (name.size() != 26) continue;
        std::string id;
        for (size_t i = 0; i < 22; i += 2) {
            const auto digit = [](char c) { return c >= '0' && c <= '9' ? c - '0' :
                c >= 'a' && c <= 'f' ? c - 'a' + 10 : -1; };
            const int a = digit(name[i]), b = digit(name[i + 1]);
            if (a < 0 || b < 0) break;
            id += static_cast<char>(a * 16 + b);
        }
        if (!valid_id(id)) continue;
        if (name.compare(22, 4, ".tmp") == 0) unlink(file(id, ".tmp").c_str());
        if (name.compare(22, 4, ".wav") == 0 && library_.size() < max_catalog_items) index(id);
    }
    closedir(dir);
    ready_ = true;
    return true;
}

bool AudioStore::index(const std::string &id) {
    const std::string path = file(id, ".wav");
    FILE *stream = fopen(path.c_str(), "rb");
    if (!stream) return false;
    std::array<uint8_t, wav_header_bytes> header{};
    const bool read_header = fread(header.data(), 1, header.size(), stream) == header.size();
    fclose(stream);
    const Format fmt{get32(header.data() + 24), get16(header.data() + 22)};
    const uint32_t bytes = get32(header.data() + 40);
    struct stat info{};
    if (!read_header || !fmt.valid() || bytes == 0 || bytes > max_audio_bytes ||
        bytes % fmt.frame_bytes() != 0 || header != wav_header(fmt, bytes) ||
        stat(path.c_str(), &info) != 0 || size_t(info.st_size) != bytes + wav_header_bytes) return false;
    Track track{id, id, ""};
    if (FILE *meta = fopen(file(id, ".txt").c_str(), "r")) {
        char line[162];
        const auto read_line = [&] {
            if (!fgets(line, sizeof(line), meta)) return std::string{};
            line[strcspn(line, "\r\n")] = '\0';
            return std::string(line);
        };
        track.title = read_line();
        track.artist = read_line();
        fclose(meta);
        if (track.title.empty()) track.title = id;
    }
    library_.push_back({std::move(track), fmt, bytes});
    return true;
}

const StoredTrack *AudioStore::find(const std::string &id) const {
    const auto at = std::find_if(library_.begin(), library_.end(),
        [&id](const StoredTrack &item) { return item.track.id == id; });
    return at == library_.end() ? nullptr : &*at;
}

StoreError AudioStore::begin(Track track, Format fmt, uint64_t now) {
    if (!ready_) return StoreError::no_card;
    if (!valid_id(track.id) || !fmt.valid() || find(track.id)) return StoreError::invalid;
    if (upload_.active) {
        const auto &old = upload_.media;
        if (old.track.id != track.id || old.format.rate != fmt.rate || old.format.channels != fmt.channels)
            return StoreError::offset;
        upload_.last_write_ms = now;
        return StoreError::none;
    }
    if (library_.size() >= max_catalog_items) return StoreError::limit;
    track.title = clean_text(track.title, 150);
    track.artist = clean_text(track.artist, 150);
    if (track.title.empty()) track.title = track.id;
    FILE *out = fopen(file(track.id, ".tmp").c_str(), "wb");
    if (!out) return StoreError::io;
    const auto header = wav_header(fmt, 0);
    const bool ok = fwrite(header.data(), 1, header.size(), out) == header.size();
    if (fclose(out) != 0 || !ok) return StoreError::io;
    upload_ = {{std::move(track), fmt, 0}, true, now};
    return StoreError::none;
}

StoreError AudioStore::append(size_t offset, const uint8_t *data, size_t bytes, uint64_t now) {
    if (!upload_.active) return StoreError::missing;
    auto &media = upload_.media;
    if (bytes == 0 || bytes > max_chunk_bytes || offset % media.format.frame_bytes() ||
        bytes % media.format.frame_bytes()) return StoreError::invalid;
    if (offset > max_audio_bytes || bytes > max_audio_bytes - offset) return StoreError::limit;
    if (offset > media.bytes || (offset < media.bytes && offset + bytes > media.bytes)) return StoreError::offset;
    if (offset < media.bytes) {
        upload_.last_write_ms = now;
        return StoreError::none; // A resposta pode ter se perdido após a gravação.
    }
    FILE *out = fopen(file(media.track.id, ".tmp").c_str(), "r+b");
    if (!out) return StoreError::io;
    bool ok = fseek(out, long(wav_header_bytes + offset), SEEK_SET) == 0 &&
              fwrite(data, 1, bytes, out) == bytes && fflush(out) == 0;
    ok = fclose(out) == 0 && ok;
    if (!ok) return StoreError::io;
    media.bytes += bytes;
    upload_.last_write_ms = now;
    return StoreError::none;
}

StoreError AudioStore::finish(size_t expected) {
    if (!upload_.active) return StoreError::missing;
    const auto &item = upload_.media;
    if (expected == 0 || expected != item.bytes) return StoreError::offset;
    const auto &id = item.track.id;
    const std::string temp = file(id, ".tmp");
    FILE *out = fopen(temp.c_str(), "r+b");
    if (!out) return StoreError::io;
    const auto header = wav_header(item.format, item.bytes);
    if (!sync_close(out, fwrite(header.data(), 1, header.size(), out) == header.size())) return StoreError::io;
    const std::string metadata = file(id, ".txt");
    out = fopen(metadata.c_str(), "w");
    if (!out) return StoreError::io;
    if (!sync_close(out, fprintf(out, "%s\n%s\n", item.track.title.c_str(), item.track.artist.c_str()) >= 0) ||
        rename(temp.c_str(), file(id, ".wav").c_str()) != 0) {
        unlink(metadata.c_str());
        return StoreError::io;
    }
    library_.push_back(item);
    upload_ = {};
    return StoreError::none;
}

size_t AudioStore::read(const std::string &id, bool incoming, size_t offset,
                        uint8_t *buffer, size_t size) const {
    const auto *item = incoming ? (upload_.active && upload_.media.track.id == id ? &upload_.media : nullptr) : find(id);
    if (!item || offset >= item->bytes) return 0;
    size = std::min(size, item->bytes - offset);
    FILE *in = fopen(file(id, incoming ? ".tmp" : ".wav").c_str(), "rb");
    if (!in) return 0;
    const size_t read = fseek(in, long(wav_header_bytes + offset), SEEK_SET) == 0 ? fread(buffer, 1, size, in) : 0;
    fclose(in);
    return read - read % item->format.frame_bytes();
}

bool AudioStore::erase(const std::string &id) {
    if (!find(id) || unlink(file(id, ".wav").c_str()) != 0) return false;
    unlink(file(id, ".txt").c_str());
    library_.erase(std::remove_if(library_.begin(), library_.end(),
        [&id](const StoredTrack &item) { return item.track.id == id; }), library_.end());
    return true;
}

void AudioStore::discard() {
    if (!upload_.active) return;
    unlink(file(upload_.media.track.id, ".tmp").c_str());
    upload_ = {};
}
} // namespace box
