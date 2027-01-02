# Vendored miniaudio (pinned)

- Upstream: https://github.com/mackron/miniaudio (David Reid)
- Version: v0.11.26 (header banner date 2026-10-31, as vendored)
- File: `miniaudio.h` (single header, unmodified)
- SHA-256: `6b376c7fbb1352ba1e0e432ab66069b335ea9405e45cb6c30b97ef0f3c9c3e0e`
- License: public domain or MIT-0 (choice of the user; full text at
  the end of `miniaudio.h`). No attribution required.

Update procedure: replace `miniaudio.h`, update version + SHA-256
here in the same commit, rebuild and rerun the engine tests on
every platform that ships it. Do not edit the header in place.
