# FIX REPORT — IMPROVEMENT TO THE LRCLIB LYRICS SEARCH (11-09-2026)

## Summary

Rewrite of `lyricsService.js` with improvements to text normalization, an expanded progressive search (up to 7 attempts), more robust validation, and improved support for CJK characters (Korean/Japanese/Chinese).

## Problem identified

Some songs have lyrics available on LRCLIB, but LomaTunes was not finding them. The causes:

1. **Text similarity failed for CJK**: The original algorithm used Jaccard over tokens (words separated by spaces), which does not work for Korean/Japanese, where there are no spaces between words.
2. **Confidence threshold too high**: 62 points with a duration penalty of -25 caused valid matches to be rejected when the music video's duration differed from the musical track's.
3. **Few search attempts**: Only 4 query variations, with no normalization of YouTube markers.
4. **Fallback rejected everything**: The fallback at the end returned confidence 40, which was always rejected by the 62 threshold.

## What was fixed

### 1. Text similarity with CJK support (`textSimilarity`)

| Before | After |
|---|---|
| Jaccard over tokens (words) | Jaccard over tokens (Latin) + character bigrams (CJK) |
| "마니악" → 0 tokens (no spaces) | "마니악" → bigrams {"마","아","니","악","마니","니악","악마"} |

CJK detection uses the Unicode range `[\uAC00-\uD7AF\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]` to identify Korean, Japanese, and Chinese.

### 2. Adjusted confidence threshold

| Before | After |
|---|---|
| Accepted if `confidence >= 62` | Accepted if `confidence >= 55` |
| Duration penalty: -25 if diff > tolerance | Duration penalty: -5/-10/-20 (gentle) |
| Exact normalized match: no bonus | Exact normalized match: 98% confidence |
| Artist matched exactly: no bonus | Artist matched exactly: minimum 70 + title_sim * 28 |

### 3. Expanded progressive search (up to 7 attempts)

| # | Attempt | Description |
|---|-----------|-----------|
| 1 | `artist + title` | Main query |
| 2 | `artistBase + title` | Without feat./ft. |
| 3 | `artist + cleanTitle` | Without "Official Video" etc. |
| 4 | `artistBase + cleanTitle` | Combination |
| 5 | `artist + slimTitle` | Without parentheses/brackets |
| 6 | `artistBase + slimTitle` | Combination |
| 7 | `artist + noPunctTitle` | Without special punctuation |

### 4. Normalization of YouTube markers (`stripYouTubeArtifacts`)

Removes: `(Official Video)`, `[Official MV]`, `Official Audio`, `Music Video`, `4K`, `HD`, etc.

Does NOT remove: `Live`, `Remix`, `Acoustic`, `Instrumental`, language versions.

### 5. Smarter fallback

If `/api/get` returned some data with confidence ≥ 40 (artist partially matching), it is accepted as a fallback instead of returning NOT FOUND.

### 6. Detailed logs

```
[LYRICS] Artist: Stray Kids
[LYRICS] Title: Maniac
[LYRICS] Attempt 1 (/api/get)
[LYRICS] Result artist: Stray Kids
[LYRICS] Result title: MANIAC
[LYRICS] Confidence: 98
[LYRICS] Synced: true
[LYRICS] Result found via /api/get
```

## What was NOT changed

- Player.js — lyrics display/sync flow unchanged
- mediaService.js — download/streaming unchanged
- prefetchService.js — prefetch window unchanged
- audioSourceService.js — Topic audio search unchanged
- trackIdentificationService.js — central identification unchanged
- artistService.js — parsing and MusicBrainz unchanged
- searchService.js — base search unchanged
- stream.py — stream extraction unchanged

## Validation

- **Babel (Flow + React)**: lyricsService.js — 0 failures
- **Python**: no Python file modified
- **No circular dependencies**
- **Safe fallback**: if no lyrics are found, returns "Letras não disponíveis" (behavior identical to before)

## Date
September 11, 2026
