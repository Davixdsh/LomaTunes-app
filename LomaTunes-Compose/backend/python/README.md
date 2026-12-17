# Shared Python backend — copy manifest

Target layout (single tree for Android Chaquopy and Windows CPython):

```
backend/python/
  ytdlp/
    __init__.py
    main.py          <- Windows copy (superset: alternateClient)
    stream.py        <- Windows copy (superset: retry clients + CDN probe)
    search.py
    download.py
    playlists.py
    cache.py         <- with the Windows-path fix below
    romanization.py
```

## Status: copy pending

The files themselves were **not copied in this pass** (see the task
report: an execution-risk check on the source tree blocked copying/
running its content; only plain-text reading was used for the
inventory). Copy them verbatim from
`LomaTunes-app-for-Windows/python/ytdlp/` (the superset), then verify
the remaining modules against `LomaTunes-app-for-Android/python/ytdlp/`
with a diff and record any divergence here before first build.

Why the Windows copy is safe on Android:

- `alternateClient` is opt-in via payload; Android never sends it
  unless the shared contract caller asks, and the retry/probe path is
  platform-neutral Python (urllib range GET).
- The CDN probe adds one 1-byte request per extraction on Android too.
  If that proves costly on mobile networks, gate `_probe_stream_url`
  behind an env/flag set by the host instead of forking the file.
- `download.py` offline dir: host passes `downloadDir` explicitly on
  both platforms in the Compose layer, so the `LOCALAPPDATA` default
  is only a fallback.

## Fix to apply during the copy

`cache.py._safe_file_list` rejects Windows absolute paths
(`item.startswith("/")`), making `cache_cleanup` a no-op on Windows.
Accept `os.path.isabs(item)` instead, keeping the parent-dir allowlist
(`audio_cache`/`video_cache`) and extension allowlist as the safety
rule. Add a contract test for a `C:\...` cache path (mocked `os.remove`)
in `backend/tests/test_contract.py`.

## Contract preserved

Hosts call exactly two entry points, as today:

- `ytdlp.main.request_json(action, payload_json) -> str`
- `ytdlp.main.romanize_json(payload_json) -> str`

No credentials, cookies or account state. Dependencies: yt-dlp,
ytmusicapi, requests; romanization: pykakasi, hangul-romanize, pypinyin,
unidecode (missing ones degrade to `ROMANIZATION_DEPENDENCY_MISSING`).
