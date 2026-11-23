#include "audio_store.hpp"
#include "board.hpp"

#include <cassert>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <vector>

int main() {
    char dir[] = "/tmp/lomatunesbox.XXXXXX";
    assert(mkdtemp(dir));
    using namespace box;
    const Track song{"TestAbc-123", "Música com acento", "Artista"};
    const Track another{"testAbc-123", "Outro ID", "Artista"};
    const Format stereo{48000, 2};
    const Format mono{44100, 1};
    const std::vector<uint8_t> chunk(4096, 0x71);
    const std::vector<uint8_t> next(4096, 0x34);

    assert(board::valid_pins());
    assert(valid_id(song.id) && !valid_id("../foo.wav"));
    assert(stereo.valid() && mono.valid() && !(Format{96000, 8}).valid());
    assert(clean_text("coração\na", 6) == "coraç");

    AudioStore store(dir);
    assert(store.init());
    assert(store.begin(song, stereo, 1000) == StoreError::none);
    assert(store.append(4, chunk.data(), chunk.size(), 1001) == StoreError::offset);
    assert(store.append(0, chunk.data(), chunk.size() - 1, 1002) == StoreError::invalid);
    assert(store.append(0, chunk.data(), chunk.size(), 1003) == StoreError::none);
    assert(store.append(0, chunk.data(), chunk.size(), 1004) == StoreError::none);
    assert(store.upload().media.bytes == chunk.size() && !store.find(song.id));

    std::vector<uint8_t> heard(chunk.size());
    assert(store.read(song.id, true, 0, heard.data(), heard.size()) == chunk.size());
    assert(heard == chunk);
    assert(store.finish(chunk.size() + next.size()) == StoreError::offset);
    assert(store.begin(another, mono, 1010) == StoreError::offset);
    assert(store.begin(song, stereo, 1011) == StoreError::none);
    assert(store.upload().media.bytes == chunk.size());
    assert(store.append(chunk.size(), next.data(), next.size(), 1012) == StoreError::none);
    assert(store.finish(chunk.size() + next.size()) == StoreError::none);
    assert(store.find(song.id)->bytes == chunk.size() + next.size());
    assert(!store.upload().active);
    assert(store.read(song.id, false, chunk.size(), heard.data(), heard.size()) == next.size());
    assert(heard == next);

    assert(store.begin(another, mono, 1013) == StoreError::none);
    assert(store.append(0, next.data(), next.size(), 1014) == StoreError::none);
    AudioStore reboot(dir);
    assert(reboot.init() && reboot.find(song.id) && !reboot.find(another.id));
    assert(reboot.find(song.id)->track.title == song.title);
    assert(reboot.begin(another, mono, 1020) == StoreError::none);
    assert(reboot.append(0, next.data(), next.size(), 1021) == StoreError::none);
    assert(reboot.finish(next.size()) == StoreError::none);
    assert(reboot.find(song.id) && reboot.find(another.id));

    for (const auto &entry : std::filesystem::directory_iterator(dir)) {
        if (entry.path().extension() != ".wav") continue;
        const bool first = std::filesystem::file_size(entry) == wav_header_bytes + chunk.size() + next.size();
        const auto expected = wav_header(first ? stereo : mono, first ? chunk.size() + next.size() : next.size());
        std::array<uint8_t, wav_header_bytes> actual{};
        std::ifstream file(entry.path(), std::ios::binary);
        file.read(reinterpret_cast<char *>(actual.data()), actual.size());
        assert(file && actual == expected);
    }
    assert(reboot.erase(song.id) && !reboot.find(song.id) && reboot.find(another.id));
    std::filesystem::remove_all(dir);
    std::puts("WAV, envio incremental, repetição de bloco e biblioteca offline: OK");
}
