# Build recovery — audit and evidence

> Historical record from the MSIX era. The current distribution is the
> unpackaged EXE installer (`installer/LomaTunes.iss`); see README.

Audit of 2026-12-14 over the full logs of the 14 Windows runs
(`49352507963`–`49370560625`, temporary branch `ci/windows-fase5`) and of the
Android run from PR #5 (`49351939041`). No new build was triggered
before this matrix.

## Cause matrix (Windows)

| ID | Problem | Evidence | Cause | Fix |
|---|---|---|---|---|
| W01 | SDK/toolset | `MSB8036` SDK 22621 missing; `MSB8020` v143 UWP missing (runs 1–2) | Runner `windows-2025-vs2026` only has SDK 10.0.26100.0 and MSVC v145; AsyncStorage 2.2.0/screens required 22621/v143 | AsyncStorage 3.1.1 exact + patch (Fabric/v145/SDK 26100); app/wapproj pinned to SDK 26100; screens out of Windows autolink (old-arch/UWP, rejects `RnwNewArch=true`) |
| W02 | IDL/MIDL | `MIDL2025` changing shape in runs 3, 6, 7, 8 | **Missing NuGet `/restore`**: without restore, CppWinRT/WinAppSDK targets do not load and the `.idl` falls back to classic MIDL | `msbuild /restore` mandatory in the workflow |
| W03 | Lib codegen | `unknown command 'codegen-windows'` (runs 4–5) | Internal AsyncStorage target; `RunCodegenWindows=false` inside `<Choose UseFabric>` evaluated too early | Patch: unconditional `RunCodegenWindows=false` + `UseFabric=true` in `ExperimentalFeatures.props` |
| W04 | Transitive WinAppSDK | Verification error listing 9 packages (run 9) | AsyncStorage library project does not reference the Windows App SDK 1.8 transitives | `WindowsAppSDKVerifyTransitiveDependencies=false` **only in the library project** (patch), not global |
| W05 | C++ Stages 3–4 | 66 errors (run 10) → 6 (run 11) → 0 (run 12) | Codegen namespace `::LomaTunesWindows`, invalid `IAsyncOperation<std::string>`, pch, HTTP headers without typed accessors, `GetSurface` × `Microsoft.UI.Composition` | Native fixes incorporated; video surface remains a **documented stub** (interop pending) |
| W06 | Debug link | `LNK1104 python312_d.lib` (runs 12–13) | Official CPython is Release-only; `pyconfig.h` 3.12 autolinks the debug lib with `_DEBUG`. `Py_NO_LINK_LIB` only exists in 3.14+ | Hide `_DEBUG` when including `Python.h` (mixing the app's Debug CRT × Release `python312.dll` — validate at runtime) |
| W07 | Workflow masks | Tests 19/20 with a green step; upload with quota "success" | `npm test` + bundle in the same step (bundle's exit); silent `continue-on-error` | Separate steps with `$LASTEXITCODE`; upload with `::warning::` notice + summary; runner pinned `windows-2025-vs2026`; manual dispatch by target |
| W08 | Autolink not committed | Empty provider in the repo; diff only in the CI log | Generated output never committed back | Generated files (sln/provider/targets with AsyncStorage) committed |
| W09 | HTTP headers | Test required a nonexistent `HttpRangeHeaderValue` | WinRT `HttpHeaders` has no typed Range/ContentRange accessors | Real contract: `TryAppendWithoutValidation` (preserves User-Agent/Referer/custom), manual `Content-Range` parsing, 403/410 → expired URL; test updated |

Proven in runs 1–13: npm ci, single React, CPython 3.12.10 embeddable +
official headers/`python312.lib` + deps/.pyd, codegen (3 specs, no diff),
autolink, Metro bundle, AsyncStorage DLL and all of the app's C++ up to the link.
Not proven: Debug link, Release, MSIX, bundle in the package, Hermes, window,
real streams, video surface, SMTC.

## Android (PR #5)

Run `49351939041`: Gradle `BUILD SUCCESSFUL` (14m1s), signing and
`apksigner verify` OK; **the only failure was the upload**:
`Artifact storage quota has been hit` (account quota, recalculation 6–12h;
zero artifacts in the repo at audit time). It is not a compilation failure.
Fixes in the PR workflow: concurrency per PR, `paths` filter,
retention 14→3 days, `compression-level: 0`, decoupled upload with a visible
warning, Gradle cache, updated actions.

## Attempt policy

Maximum of **3 real attempts per target** (Windows Debug, Windows
Release, Android APK), independent counters. Cancelled does not count;
an upload-only failure does not count as compilation. The Windows workflow is
manual dispatch with a target (`debug`/`release`/`msix`/`all`) so as not to
burn attempts on push.

| Target | Attempts | Result |
|---|---|---|
| Windows Debug x64 | — | awaiting first attempt after the fixes |
| Windows Release x64 | — | — |
| Android APK | — | compilation+signing already proven in run 49351939041 |
| MSIX | — | after Release |
