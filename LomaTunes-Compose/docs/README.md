# Documentation — LomaTunes Compose experiment

Branch `experiment/compose-simpmusic-ui`. SimpMusic visual layer
(GPL-3.0, commit `04b39c5f`) over LomaTunes' own Python backend,
players and lyrics contracts. Not built and no release; Davi accepted
GPL-3.0 for this tree only and authorized publishing the branch
source — see the license decision record.

| Document | Contents |
| --- | --- |
| [`LICENSE_AND_DECISIONS.md`](LICENSE_AND_DECISIONS.md) | GPL-3.0 derivative-work consequences, Davi's decision, open decisions, pending work |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | Layers, modules, data flow, real vs. stub |
| [`UI_MAPPING.md`](UI_MAPPING.md) | File-by-file SimpMusic → LomaTunes UI mapping, original files, what was not taken |
| [`BACKEND_CONTRACT.md`](BACKEND_CONTRACT.md) | Python `ytdlp` actions, payloads, lanes, errors, known `cache_cleanup` bug |
| [`PLATFORM_INTEGRATION.md`](PLATFORM_INTEGRATION.md) | Android/Chaquopy/Media3, Windows/JNI/MediaPlayer, iOS, player contract |
| [`BUILD_AND_TEST.md`](BUILD_AND_TEST.md) | Build/run commands, honest test status (no Java in authoring env), first-build blockers, manual checklist |
| [`FEATURE_INVENTORY.md`](FEATURE_INVENTORY.md) | Production LomaTunes features to preserve and their Compose status |

Attribution and licenses: [`../NOTICE.md`](../NOTICE.md) (per-file
SimpMusic record), [`../THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)
(all third-party components), [`../LICENSE`](../LICENSE) (GPL-3.0).
Backend owner's notes: [`../backend/README.md`](../backend/README.md).
