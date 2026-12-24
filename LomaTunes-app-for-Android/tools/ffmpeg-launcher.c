/* libffmpeg.so launcher for the LomaAudioEngine Android payload.
 *
 * The engine spawns nativeLibraryDir/libffmpeg.so with the shared
 * Decoder argument vector. FFmpeg's mbedTLS backend has no default
 * trust store on Android, so https inputs need an explicit
 * -ca_file pointing at the device CA bundle the Kotlin module
 * extracted (path passed via LOMA_FFMPEG_CA_FILE). The shared
 * core stays platform-neutral: this launcher inserts -ca_file
 * before -i for https inputs only (a local-file input would
 * reject the unknown option) and execs the real FFmpeg in
 * libffmpegreal.so beside it. Same process, same stdout pipe,
 * same exit code: the engine cannot tell the difference.
 */
#define _GNU_SOURCE
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char** argv) {
  if (argc < 1 || !argv[0]) return 127;

  char real[PATH_MAX];
  const char* slash = strrchr(argv[0], '/');
  if (slash) {
    size_t dirLen = (size_t)(slash - argv[0] + 1);
    if (dirLen + sizeof("libffmpegreal.so") > sizeof(real)) return 127;
    memcpy(real, argv[0], dirLen);
    strcpy(real + dirLen, "libffmpegreal.so");
  } else {
    strcpy(real, "libffmpegreal.so");
  }

  const char* caFile = getenv("LOMA_FFMPEG_CA_FILE");
  int httpsInput = 0;
  int inputIndex = -1;
  for (int i = 1; i + 1 < argc; i++) {
    if (strcmp(argv[i], "-i") == 0) {
      inputIndex = i;
      httpsInput = strncmp(argv[i + 1], "https://", 8) == 0;
      break;
    }
  }

  if (!caFile || !*caFile || !httpsInput || inputIndex < 0 ||
      access(caFile, R_OK) != 0) {
    execv(real, argv);
    return 127;
  }

  char** next = malloc(sizeof(char*) * (size_t)(argc + 3));
  if (!next) return 127;
  int out = 0;
  for (int i = 0; i < argc; i++) {
    if (i == inputIndex) {
      next[out++] = "-ca_file";
      next[out++] = (char*)caFile;
    }
    next[out++] = argv[i];
  }
  next[out] = NULL;
  execv(real, next);
  return 127;
}
