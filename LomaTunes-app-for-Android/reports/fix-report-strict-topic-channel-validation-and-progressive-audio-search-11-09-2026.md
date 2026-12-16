# FIX REPORT — STRICT TOPIC CHANNEL VALIDATION AND PROGRESSIVE AUDIO SEARCH (11-09-2026)

## Summary

Complete rewrite of `audioSourceService.js` with strict Topic channel validation, a progressive multi-stage search, and robust rejection of invalid results (performances, covers, fancams, non-Topic channels).

## Problem identified

The previous `audioSourceService.js` searched for `Artista - Música` (without `"Topic"`) and used a scoring system that allowed non-Topic results to win the selection. This made the audio search pick performances, lyric videos, or fan channels as the "official audio source", generating errors in yt-dlp and low-quality audio.

## Root cause

1. **Search without "Topic"**: The original query was `Artista - Música` (without `"Topic"`), which returned generic videos instead of Topic channels.
2. **Weak channel validation**: The previous `isTopicChannel()` function accepted any result with "topic" in the name, without validating the `Artista - Topic` pattern.
3. **Scoring allowed non-Topic**: The scoring system awarded points for "official channel" and "Official Audio" even when the channel was not a Topic channel, allowing performances to win.
4. **No rejection of unsuitable results**: Results such as live, cover, and fancam were not explicitly rejected.

## What was fixed

### 1. Strict Topic channel validation (`isStrictTopicChannel`)

New function that validates whether the channel follows **exactly** the `Artista - Topic` pattern:

```
✅ Stray Kids - Topic
✅ Enhypen - Topic
✅ ILLIT - Topic
✅ Stray Kids - Topic (1)    (with numeric suffix)

❌ Stray Kids                (without "- Topic")
❌ Stray Kids Official       (not Topic)
❌ JYP Entertainment         (record label)
❌ Music Bank                (TV show)
❌ fan channel               (not the artist)
```

The validation includes:
- Checking the regex pattern `^(.+?)\s*-\s*topic(?:\s*\(\d+\))?$`
- Matching the channel's artist against the expected artist (exact, or similarity >70%)
- Rejecting Topic channels belonging to a different artist

### 2. Progressive search (`progressiveSearch`)

Multiple search strategies, in order of priority:

| # | Query | Description |
|---|-------|-----------|
| 1 | `Artista "Título" "Topic"` | Main search with quotes |
| 2 | `Artista Título - Topic` | Variation without quotes around the title |
| 3 | `Artista Título Official Audio Topic` | Reinforcement with a marker |
| 4 | `Artista Título limpo "Topic"` | Title without "Official Video" etc. |
| 5 | `Artista Título Topic` | Broader search |

Each attempt analyzes **ALL** results (not just the first one) and validates each one individually.

### 3. Rejection of unsuitable results (`isUnsuitableForAudio`)

Explicitly rejects:
- Live / performance / concert / show
- Fan cam / fancam
- Cover
- Reaction / compilation / mix
- TV show channels (Music Bank, Mnet, etc.)

### 4. Detailed logs for diagnosis

Each result is logged with:
```
[AUDIO SEARCH] Result #1
[AUDIO SEARCH] Title: ...
[AUDIO SEARCH] Channel: ...
[AUDIO SEARCH] Topic: true/false
[AUDIO SEARCH] ACCEPTED / REJECTED — reason
```

## What was NOT changed

- `mediaService.js` — download/streaming flow unchanged
- `prefetchService.js` — 8-media window unchanged
- `lyricsService.js` — LRCLIB search unchanged
- `trackIdentificationService.js` — central identification unchanged
- `artistService.js` — parsing and MusicBrainz unchanged
- `searchService.js` — base search unchanged
- `Player.js` — playback flow unchanged
- `stream.py` — stream extraction unchanged
- `main.py` — Python dispatch unchanged

## Validation

- **Babel (Flow + React)**: 7 JS files — 0 failures
- **Python (py_compile)**: 5 files — 0 failures
- **No circular dependencies**
- **Safe fallback**: if no Topic channel is found, returns a fallback to the original video's audio (behavior identical to before, when Topic was not mandatory)

## Expected flow

```
Song selected
    ↓
Central identification: Artist + Title
    ↓
Search: Artista "Título" "Topic"
    ↓
Analyze ALL results
    ↓
Valid Topic channel? → YES → accept
    ↓ NO
Next result
    ↓ (all rejected)
Next search attempt
    ↓ (all failed)
Fallback: original video's audio
```

## Modified files

| File | Change |
|---------|-----------|
| `src/services/audioSourceService.js` | **REWRITTEN** — strict Topic validation, progressive search, robust rejection |

## Date
September 11, 2026
