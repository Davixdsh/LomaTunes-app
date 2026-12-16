#!/bin/bash
# ==========================================================
# LomaTunes - Downloads the ffmpeg binaries for Android
#
# Source: github.com/Khang-NT/ffmpeg-binary-android
#   Static binaries (linked only against libdl/libm/libz from the
#   system) per ABI: arm64-v8a, armeabi-v7a (armv7-a).
#   Needed for local yt-dlp to MUX (bestvideo+bestaudio)
#   into a single MP4 playable by expo-av/ExoPlayer.
# ==========================================================

set -e

BASE_URL="https://github.com/Khang-NT/ffmpeg-binary-android/releases/download/2018-07-31"
DEST="android/app/src/main/assets/ffmpeg"

# abi-android -> release asset
ABIS=(
  "arm64-v8a:arm64-v8a-full"
  "armeabi-v7a:armv7-a-full"
)

mkdir -p "$DEST"

for entry in "${ABIS[@]}"; do
  abi="${entry%%:*}"
  asset="${entry##*:}"
  target="$DEST/$abi/ffmpeg"
  if [ -x "$target" ] && [ -s "$target" ]; then
    echo "✅ ffmpeg $abi já presente ($(du -h "$target" | cut -f1))"
    continue
  fi
  echo "⬇️  Baixando ffmpeg $abi ($asset)..."
  tmp="$(mktemp -d)"
  curl -fSL -m 300 -o "$tmp/ffmpeg.tar.bz2" "$BASE_URL/$asset.tar.bz2"
  mkdir -p "$DEST/$abi"
  tar -xjf "$tmp/ffmpeg.tar.bz2" -C "$tmp"
  cp "$tmp/ffmpeg" "$target"
  chmod 755 "$target"
  rm -rf "$tmp"
  echo "✅ ffmpeg $abi -> $(du -h "$target" | cut -f1)"
done

echo ""
echo "ffmpeg pronto em $DEST:"
find "$DEST" -name ffmpeg -type f -exec du -h {} \;
