# runtime/ (generated, not committed)

`scripts/prepare-python-runtime.ps1` fills this folder at build time:

- `python/` — official CPython 3.12 x64 embeddable distribution
  (`python312.dll`, stdlib zip) + an empty `Lib/site-packages`
  (standard library only; no third-party packages).
- `python-app/` — build-time copy of `shared/python` at the
  repository root (the shared `ytdlp` package, also embedded in
  Android with Chaquopy). Source of truth is `shared/python`.
