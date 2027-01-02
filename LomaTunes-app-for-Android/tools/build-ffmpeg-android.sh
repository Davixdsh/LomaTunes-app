#!/usr/bin/env bash
# Build the minimal FFmpeg payload for the LomaAudioEngine Android
# Testing build: one PIE executable per supported ABI, staged as
# libffmpegreal.so behind the libffmpeg.so launcher (see
# ffmpeg-launcher.c) under android/app/src/testing/jniLibs.
#
# Why this shape: the engine spawns FFmpeg as a process; Android
# only allows exec of bundled binaries from nativeLibraryDir, so
# the payload rides as .so files and Testing builds extract
# native libraries (useLegacyPackaging). The build is the audio
# decode set only (same decoders/demuxers as the Windows payload).
# mbedTLS 3 (Apache-2.0) for https makes the combined binary
# LGPL-3.0-or-later (--enable-version3), because
# Android has no SChannel and OpenSSL would make the result
# nonfree. Pins live in ffmpeg-android-payload.json.
#
# Usage:
#   ANDROID_NDK_HOME=/path/to/ndk/26.1.10909125 \
#     tools/build-ffmpeg-android.sh [dest-jniLibs-dir]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
PIN="$SCRIPT_DIR/ffmpeg-android-payload.json"
DEST="${1:-$APP_DIR/android/app/src/testing/jniLibs}"
mkdir -p "$DEST"
DEST="$(cd "$DEST" && pwd)"
ASSETS="$(dirname "$DEST")/assets"
WORK="${FFMPEG_ANDROID_WORK:-$(mktemp -d)}"
API=24

NDK="${ANDROID_NDK_HOME:-${ANDROID_NDK_ROOT:-}}"
if [ -z "$NDK" ] || [ ! -d "$NDK/toolchains/llvm" ]; then
  echo "Set ANDROID_NDK_HOME to the pinned NDK (see $PIN)." >&2
  exit 1
fi
case "$(uname -s)" in
  Linux) HOST_TAG=linux-x86_64 ;;
  Darwin) HOST_TAG=darwin-x86_64 ;;
  *) echo "Unsupported host $(uname -s)" >&2; exit 1 ;;
esac
TOOLCHAIN="$NDK/toolchains/llvm/prebuilt/$HOST_TAG"
READELF="$TOOLCHAIN/bin/llvm-readelf"
STRIP="$TOOLCHAIN/bin/llvm-strip"

pin() { python3 -c "import json,sys; d=json.load(open('$PIN')); print(eval(sys.argv[1]))" "$1"; }
FFMPEG_VERSION="$(pin "d['version']")"
FFMPEG_URL="$(pin "d['sourceUrl']")"
FFMPEG_SHA="$(pin "d['sha256']")"
MBEDTLS_VERSION="$(pin "d['mbedtls']['version']")"
MBEDTLS_URL="$(pin "d['mbedtls']['sourceUrl']")"
MBEDTLS_SHA="$(pin "d['mbedtls']['sha256']")"
mapfile -t CONFIGURE_FLAGS < <(pin "'\n'.join(d['configureFlags'])")

fetch() { # url sha256 outfile
  if [ ! -f "$3" ]; then curl -fL --retry 3 -o "$3" "$1"; fi
  echo "$2  $3" | sha256sum -c -
}
mkdir -p "$WORK/src" "$DEST" "$ASSETS"
fetch "$FFMPEG_URL" "$FFMPEG_SHA" "$WORK/ffmpeg.tar.xz"
fetch "$MBEDTLS_URL" "$MBEDTLS_SHA" "$WORK/mbedtls.tar.bz2"
tar -xJf "$WORK/ffmpeg.tar.xz" -C "$WORK/src"
FFMPEG_SRC="$WORK/src/ffmpeg-$FFMPEG_VERSION"

build_abi() { # abi triple arch cpu arch-cflags arch-ldflags machine interp
  local abi="$1" triple="$2" arch="$3" cpu="$4" arch_cflags="$5" \
        arch_ldflags="$6" machine="$7" interp="$8"
  local cc="$TOOLCHAIN/bin/${triple}${API}-clang"
  local prefix="$WORK/prefix-$abi"
  echo "== $abi ($triple, API $API) =="

  # mbedTLS, static, threading on (FFmpeg may call from its
  # network threads). Fresh tree per ABI: 3rdparty objects from
  # the previous ABI otherwise leak into the archive.
  local mbedtls_src="$WORK/mbedtls-$abi"
  rm -rf "$mbedtls_src"
  mkdir -p "$mbedtls_src"
  tar -xjf "$WORK/mbedtls.tar.bz2" -C "$mbedtls_src" --strip-components=1
  python3 "$mbedtls_src/scripts/config.py" -f "$mbedtls_src/include/mbedtls/mbedtls_config.h" \
    set MBEDTLS_THREADING_C
  python3 "$mbedtls_src/scripts/config.py" -f "$mbedtls_src/include/mbedtls/mbedtls_config.h" \
    set MBEDTLS_THREADING_PTHREAD
  make -C "$mbedtls_src" -j"$(nproc)" lib \
    CC="$cc" AR="$TOOLCHAIN/bin/llvm-ar" \
    CFLAGS="-O2 $arch_cflags"
  mkdir -p "$prefix/lib" "$prefix/include"
  cp "$mbedtls_src/library/libmbed"*.a "$prefix/lib/"
  cp -r "$mbedtls_src/include/mbedtls" "$mbedtls_src/include/psa" "$prefix/include/"

  # FFmpeg: minimal static PIE executable.
  local build="$WORK/build-$abi"
  mkdir -p "$build"
  (cd "$build" && "$FFMPEG_SRC/configure" \
    --enable-cross-compile --target-os=android \
    --arch="$arch" --cpu="$cpu" \
    --cc="$cc" --ar="$TOOLCHAIN/bin/llvm-ar" \
    --ranlib="$TOOLCHAIN/bin/llvm-ranlib" \
    --strip="$STRIP" --nm="$TOOLCHAIN/bin/llvm-nm" \
    --pkg-config=false \
    --extra-cflags="-I$prefix/include -fPIE $arch_cflags" \
    --extra-ldflags="-L$prefix/lib -pie -Wl,-z,max-page-size=16384 $arch_ldflags" \
    --extra-libs="-lmbedtls -lmbedx509 -lmbedcrypto" \
    "${CONFIGURE_FLAGS[@]}") || {
    echo "FFmpeg configure failed for $abi; config.log tail:" >&2
    tail -40 "$build/ffbuild/config.log" >&2 || true
    exit 1
  }
  make -C "$build" -j"$(nproc)" ffmpeg
  "$STRIP" "$build/ffmpeg"

  mkdir -p "$DEST/$abi"
  cp "$build/ffmpeg" "$DEST/$abi/libffmpegreal.so"
  "$cc" -O2 -fPIE -pie -Wl,-z,max-page-size=16384 $arch_cflags $arch_ldflags \
    -o "$DEST/$abi/libffmpeg.so" "$SCRIPT_DIR/ffmpeg-launcher.c"
  "$STRIP" "$DEST/$abi/libffmpeg.so"

  # Gates: PIE executable for the right machine/interpreter,
  # only system libraries needed, LGPL configuration embedded.
  for lib in libffmpeg.so libffmpegreal.so; do
    local elf="$DEST/$abi/$lib"
    "$READELF" -h "$elf" | grep -q 'Type:.*DYN' || { echo "$elf is not PIE" >&2; exit 1; }
    "$READELF" -h "$elf" | grep -q "Machine:.*$machine" || { echo "$elf wrong machine" >&2; exit 1; }
    "$READELF" -l "$elf" | grep -q "$interp" || { echo "$elf wrong interpreter" >&2; exit 1; }
    local needed
    needed="$("$READELF" -d "$elf" | grep NEEDED | sed 's/.*\[\(.*\)\]/\1/' | sort -u)"
    for dep in $needed; do
      case "$dep" in
        libc.so|libm.so|libdl.so) ;;
        *) echo "$elf needs unexpected library $dep" >&2; exit 1 ;;
      esac
    done
    echo "$abi/$lib: $(stat -c%s "$elf") bytes, needs: $(echo $needed)"
  done
  strings "$DEST/$abi/libffmpegreal.so" | grep -q -- '--enable-mbedtls' \
    || { echo "$abi FFmpeg built without mbedTLS" >&2; exit 1; }
  if strings "$DEST/$abi/libffmpegreal.so" | grep -qE -- '--enable-(gpl|nonfree)'; then
    echo "$abi FFmpeg is a GPL/nonfree build and must not ship" >&2; exit 1
  fi
  # Protocols/muxer the engine actually opens: https input and
  # pipe output ('-' stdout PCM; without pipe every decode dies
  # at output init with PROTOCOL_NOT_FOUND), f32le output format
  # (muxer component pcm_f32le). The ARM binary cannot run on the
  # build host, so prove the components two ways: configure's own
  # detection result (config_components.h) and the configuration
  # string embedded in the shipped binary.
  local components="$build/config_components.h"
  # Every pinned component, not just the protocol/muxer pair: a
  # misspelled component name in the pin (the f32le-muxer class
  # of bug) must fail here, not on Davi's device.
  for macro in CONFIG_PIPE_PROTOCOL CONFIG_HTTPS_PROTOCOL \
               CONFIG_HTTP_PROTOCOL CONFIG_TCP_PROTOCOL \
               CONFIG_TLS_PROTOCOL CONFIG_FILE_PROTOCOL \
               CONFIG_CRYPTO_PROTOCOL CONFIG_UDP_PROTOCOL \
               CONFIG_PCM_F32LE_MUXER CONFIG_PCM_F32LE_ENCODER \
               CONFIG_MOV_DEMUXER CONFIG_MATROSKA_DEMUXER \
               CONFIG_OGG_DEMUXER CONFIG_MP3_DEMUXER \
               CONFIG_FLAC_DEMUXER CONFIG_WAV_DEMUXER \
               CONFIG_AAC_DEMUXER CONFIG_AAC_DECODER \
               CONFIG_MP3FLOAT_DECODER CONFIG_OPUS_DECODER \
               CONFIG_VORBIS_DECODER CONFIG_FLAC_DECODER \
               CONFIG_ALAC_DECODER CONFIG_PCM_S16LE_DECODER \
               CONFIG_PCM_F32LE_DECODER CONFIG_AAC_PARSER \
               CONFIG_OPUS_PARSER CONFIG_VORBIS_PARSER \
               CONFIG_MPEGAUDIO_PARSER CONFIG_FLAC_PARSER \
               CONFIG_EXTRACT_EXTRADATA_BSF CONFIG_NULL_FILTER \
               CONFIG_ANULL_FILTER CONFIG_ARESAMPLE_FILTER \
               CONFIG_AFORMAT_FILTER; do
    grep -q "^#define $macro 1\$" "$components" \
      || { echo "$abi FFmpeg built without $macro" >&2; exit 1; }
  done
  local embedded protocols muxers
  embedded="$(strings "$DEST/$abi/libffmpegreal.so" | grep -m1 -- '--enable-protocol=' || true)"
  protocols=",$(printf '%s' "$embedded" | sed -n "s/.*--enable-protocol='\\{0,1\\}\\([a-z0-9_,]*\\).*/\\1/p"),"
  muxers=",$(printf '%s' "$embedded" | sed -n "s/.*--enable-muxer='\\{0,1\\}\\([a-z0-9_,]*\\).*/\\1/p"),"
  case "$protocols" in
    *,pipe,*) ;;
    *) echo "$abi FFmpeg embedded configuration lacks pipe protocol: $embedded" >&2; exit 1 ;;
  esac
  case "$protocols" in
    *,https,*) ;;
    *) echo "$abi FFmpeg embedded configuration lacks https protocol: $embedded" >&2; exit 1 ;;
  esac
  case "$muxers" in
    *,pcm_f32le,*) ;;
    *) echo "$abi FFmpeg embedded configuration lacks pcm_f32le muxer: $embedded" >&2; exit 1 ;;
  esac
  echo "$abi protocols OK: pipe+https present, pcm_f32le muxer present"
}

build_abi arm64-v8a aarch64-linux-android aarch64 armv8-a "" "" \
  "AArch64" "/system/bin/linker64"
build_abi armeabi-v7a armv7a-linux-androideabi arm armv7-a \
  "-march=armv7-a -mfloat-abi=softfp -mfpu=neon" "-march=armv7-a -mfloat-abi=softfp -mfpu=neon" \
  "ARM" "/system/bin/linker"

# License + notice ship inside the Testing APK as assets.
cp "$FFMPEG_SRC/COPYING.LGPLv3" "$ASSETS/FFMPEG-LICENSE.txt"
cat > "$ASSETS/FFMPEG-NOTICE.txt" <<EOF
FFmpeg $FFMPEG_VERSION (LGPL-3.0-or-later as built: mbedTLS 3
requires --enable-version3) and mbedTLS
$MBEDTLS_VERSION (Apache-2.0), built unmodified from the official
source tarballs:
  $FFMPEG_URL
  SHA-256 $FFMPEG_SHA
  $MBEDTLS_URL
  SHA-256 $MBEDTLS_SHA
with Android NDK $(basename "$NDK") for armeabi-v7a and arm64-v8a
(API $API) by tools/build-ffmpeg-android.sh in the LomaTunes
repository, using these FFmpeg configure flags:
  ${CONFIGURE_FLAGS[*]}
The binaries are staged as libffmpeg.so (launcher, LomaTunes) and
libffmpegreal.so (FFmpeg) in the app native library directory.
FFmpeg license text: FFMPEG-LICENSE.txt beside this file.
EOF
echo "Payload staged in $DEST"
ls -l "$DEST"/*/libffmpeg*.so "$ASSETS"/FFMPEG-*.txt
