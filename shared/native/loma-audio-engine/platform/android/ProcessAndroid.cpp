// Android process: POSIX posix_spawn (API 28+) of the FFmpeg binary
// bundled with the app (path via DecoderConfig::ffmpegPath, e.g.
// nativeLibraryDir/libffmpeg.so). Reuses the POSIX implementation.
// NOT verified: no Android NDK/device in the authoring environment.
// Phase 2 audit (see PHASE_2.md): posix_spawn removes the fork-in-
// multithreaded-RN-process risk, but W^X/targetSdk policy may still
// block exec of bundled binaries; FFmpeg-as-shared-library + JNI is
// the alternative. Decision pending Davi + real-device validation.
#include "../posix/ProcessPosix.cpp"
