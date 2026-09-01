#!/bin/bash
# ==========================================================
# LomaTunes - Baixa os binários ffmpeg para Android
#
# Fonte: github.com/Khang-NT/ffmpeg-binary-android
#   Binários estáticos (linkados apenas com libdl/libm/libz do
#   sistema) por ABI: arm64-v8a, armeabi-v7a (armv7-a), x86_64.
#   Necessários para o yt-dlp local fazer o MUX (bestvideo+bestaudio)
#   em um único MP4 tocável pelo expo-av/ExoPlayer.
# ==========================================================

set -e

BASE_URL="https://github.com/Khang-NT/ffmpeg-binary-android/releases/download/2018-07-31"
DEST="android/app/src/main/assets/ffmpeg"

# abi-android -> asset no release
ABIS=(
  "arm64-v8a:arm64-v8a-full"
  "armeabi-v7a:armv7-a-full"
  "x86_64:x86_64-full"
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