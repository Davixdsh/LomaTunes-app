#pragma once
// Hot update ("git pull") — LomaTunes Testing ONLY (Davi 2026-12-24).
//
// The main app never reads or writes any of this: every entry point
// returns early unless the executable is the Testing identity.
// Layout under %LOCALAPPDATA%\LomaTunes Testing\hotupdate\:
//   current\   Bundle\index.windows.bundle, python-app\ytdlp\*.py,
//              manifest.json  (the applied hot update)
//   previous\  the copy before the last apply (rollback target)
//   staging\   download target; swapped into current only when complete
//   state.json {"pending":bool,"attempts":n} boot guard: an applied
//              update must be acked by JS after a successful start;
//              a second unacked launch rolls back automatically.
#include "AppIdentity.h"

#include <shlobj.h>

#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <sstream>
#include <string>
#include <algorithm>
#include <system_error>

namespace lomatunes_hotupdate {

inline std::filesystem::path Root() {
  PWSTR localAppData = nullptr;
  if (FAILED(SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, nullptr,
                                  &localAppData))) {
    return {};
  }
  std::filesystem::path root{localAppData};
  CoTaskMemFree(localAppData);
  return root / L"LomaTunes Testing" / L"hotupdate";
}

inline bool ReadTextFile(std::filesystem::path const& path, std::string& out) {
  std::ifstream in(path, std::ios::binary);
  if (!in) return false;
  std::ostringstream buffer;
  buffer << in.rdbuf();
  out = buffer.str();
  return true;
}

inline bool WriteTextFile(std::filesystem::path const& path,
                          std::string const& content) {
  std::error_code ec;
  std::filesystem::create_directories(path.parent_path(), ec);
  std::ofstream out(path, std::ios::binary | std::ios::trunc);
  if (!out) return false;
  out.write(content.data(), static_cast<std::streamsize>(content.size()));
  return static_cast<bool>(out);
}

// Only the JS bundle, its Metro assets, the shared Python package
// and the manifest may ever be replaced. Mirrors
// isAllowedHotUpdatePath in hotUpdateCore.cjs -- keep in lockstep.
inline bool IsAllowedPath(std::string const& path) {
  if (path == "Bundle/index.windows.bundle" || path == "manifest.json") {
    return true;
  }
  auto isAlnum = [](char c) {
    return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
           (c >= '0' && c <= '9');
  };
  const std::string assetsPrefix = "Bundle/assets/";
  if (path.rfind(assetsPrefix, 0) == 0) {
    std::string rest = path.substr(assetsPrefix.size());
    if (rest.empty() || rest.back() == '/') return false;
    // Safe segments, a real extension on the final segment, and
    // no dot segment anywhere (traversal).
    size_t segmentStart = 0;
    bool lastSegmentHasExtension = false;
    for (size_t i = 0; i <= rest.size(); ++i) {
      if (i == rest.size() || rest[i] == '/') {
        std::string segment = rest.substr(segmentStart, i - segmentStart);
        // '@' is a safe segment character (Metro emits scoped
        // packages, assets/node_modules/@scope/pkg/icon.png, and
        // density suffixes, icon@2x.png): allowed inside a
        // segment, and leading only as a scope marker directly
        // followed by an alphanumeric -- never a bare "@", a
        // dot segment, or a traversal shape.
        bool const safeStart =
            !segment.empty() &&
            (isAlnum(segment.front()) ||
             (segment.front() == '@' && segment.size() > 1 &&
              isAlnum(segment[1])));
        if (segment.empty() || segment == "." || segment == ".." ||
            !safeStart) {
          return false;
        }
        auto const dot = segment.rfind('.');
        lastSegmentHasExtension =
            dot != std::string::npos && dot + 1 < segment.size() &&
            std::all_of(segment.begin() + dot + 1, segment.end(),
                        isAlnum);
        segmentStart = i + 1;
      } else if (!isAlnum(rest[i]) && rest[i] != '.' && rest[i] != '_' &&
                 rest[i] != '-' && rest[i] != '@') {
        return false;
      }
    }
    return lastSegmentHasExtension;
  }
  const std::string prefix = "python-app/ytdlp/";
  if (path.rfind(prefix, 0) != 0) return false;
  std::string name = path.substr(prefix.size());
  if (name.size() < 4 || name.substr(name.size() - 3) != ".py") return false;
  // Identifier segments (subpackages allowed), no empty segment.
  std::string stem = name.substr(0, name.size() - 3);
  if (stem.empty() || stem.front() == '/' || stem.back() == '/' ||
      stem.find("//") != std::string::npos) {
    return false;
  }
  for (char c : stem) {
    bool ok = isAlnum(c) || c == '_' || c == '/';
    if (!ok) return false;
  }
  return true;
}

// Strict RFC 4648 base64 decode for binary payload files (Metro
// assets). Rejects whitespace, bad padding and oversize input;
// the JS side verified the SHA-256 of the decoded bytes before
// sending, this only guarantees the transport is well-formed.
inline bool DecodeBase64(std::string const& input, std::string& out,
                         size_t maxBytes) {
  if (input.empty() || input.size() % 4 != 0) return false;
  auto valueOf = [](char c) -> int {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+') return 62;
    if (c == '/') return 63;
    return -1;
  };
  size_t padding = 0;
  if (input.back() == '=') ++padding;
  if (input.size() > 1 && input[input.size() - 2] == '=') ++padding;
  // Padding only as the final one or two characters.
  for (size_t i = 0; i + padding < input.size(); ++i) {
    if (input[i] == '=') return false;
  }
  size_t decodedSize = input.size() / 4 * 3 - padding;
  if (decodedSize == 0 || decodedSize > maxBytes) return false;
  out.clear();
  out.reserve(decodedSize);
  for (size_t i = 0; i < input.size(); i += 4) {
    int values[4];
    for (int j = 0; j < 4; ++j) {
      char c = input[i + j];
      if (c == '=') {
        if (i + 4 != input.size() || j < 2) return false;
        values[j] = 0;
      } else {
        values[j] = valueOf(c);
        if (values[j] < 0) return false;
      }
    }
    unsigned int triple = (static_cast<unsigned int>(values[0]) << 18) |
                          (static_cast<unsigned int>(values[1]) << 12) |
                          (static_cast<unsigned int>(values[2]) << 6) |
                          static_cast<unsigned int>(values[3]);
    if (out.size() < decodedSize) {
      out += static_cast<char>((triple >> 16) & 0xFF);
    }
    if (out.size() < decodedSize) {
      out += static_cast<char>((triple >> 8) & 0xFF);
    }
    if (out.size() < decodedSize) {
      out += static_cast<char>(triple & 0xFF);
    }
  }
  return out.size() == decodedSize;
}

inline void WriteState(bool pending, int attempts) {
  WriteTextFile(Root() / L"state.json",
                std::string("{\"pending\":") + (pending ? "true" : "false") +
                    ",\"attempts\":" + std::to_string(attempts) + "}");
}

inline bool ReadState(bool& pending, int& attempts) {
  std::string text;
  if (!ReadTextFile(Root() / L"state.json", text)) return false;
  pending = text.find("\"pending\":true") != std::string::npos ||
            text.find("\"pending\": true") != std::string::npos;
  attempts = 0;
  auto pos = text.find("\"attempts\":");
  if (pos != std::string::npos) {
    attempts = std::atoi(text.c_str() + pos + 11);
  }
  return true;
}

// Swap current <-> previous. With no previous, current is removed and
// the app falls back to the files shipped in the installer.
inline bool Rollback() {
  std::error_code ec;
  auto root = Root();
  auto current = root / L"current";
  auto previous = root / L"previous";
  auto trash = root / L"trash";
  std::filesystem::remove_all(trash, ec);
  if (std::filesystem::exists(current)) {
    std::filesystem::rename(current, trash, ec);
    if (ec) return false;
  }
  if (std::filesystem::exists(previous)) {
    std::filesystem::rename(previous, current, ec);
    if (ec) return false;
    if (std::filesystem::exists(trash)) {
      std::filesystem::rename(trash, previous, ec);
    }
  } else {
    std::filesystem::remove_all(trash, ec);
  }
  WriteState(false, 0);
  return true;
}

inline bool JsonStringField(std::string const& json, std::string const& key,
                            std::string& out);

// --- Native fingerprint gate (Davi 0.2.0Testing) -------------------
// The fingerprint the JS download check compares lives INSIDE the
// JS bundle (appIdentity.json), so it cannot vouch for the bundle
// itself: after installing a new native build over an old applied
// hot update, PrepareBundleRoot loaded the stale bundle over the
// new binary with no check at all. The installer therefore also
// ships native-fingerprint.json NEXT TO THE EXE (written by the
// workflow from scripts/hotupdate-manifest.mjs, outside anything a
// hot update can replace), and every hot-update entry point below
// refuses a manifest whose nativeFingerprint differs from the
// installed one. Missing/unreadable installed fingerprint fails
// closed: compatibility cannot be proven, bundled files win.
inline bool IsFingerprint(std::string const& value) {
  if (value.size() != 64) return false;
  for (char c : value) {
    bool ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
    if (!ok) return false;
  }
  return true;
}

inline std::filesystem::path ExeDirectory() {
  std::wstring path = lomatunes_identity::ModulePath();
  if (path.empty()) return {};
  return std::filesystem::path(path).parent_path();
}

inline std::string InstalledFingerprint(
    std::filesystem::path const& appDirectory) {
  std::string text;
  if (!ReadTextFile(appDirectory / L"native-fingerprint.json", text)) {
    return {};
  }
  std::string fingerprint;
  if (!JsonStringField(text, "nativeFingerprint", fingerprint) ||
      !IsFingerprint(fingerprint)) {
    return {};
  }
  return fingerprint;
}

inline std::string ManifestFingerprint(
    std::filesystem::path const& updateDir) {
  std::string text;
  if (!ReadTextFile(updateDir / L"manifest.json", text)) return {};
  std::string fingerprint;
  if (!JsonStringField(text, "nativeFingerprint", fingerprint) ||
      !IsFingerprint(fingerprint)) {
    return {};
  }
  return fingerprint;
}

inline bool MatchesInstalled(std::filesystem::path const& updateDir,
                             std::string const& installed) {
  return !installed.empty() &&
         ManifestFingerprint(updateDir) == installed;
}

// Version gate (Davi 2026-12-26, 0.4.6Testing): fingerprint alone
// cannot retire a hot bundle when an installer ships without a
// native change, and a partial overwrite could leave the old
// fingerprint file beside a new exe. The installed
// native-fingerprint.json and every hot manifest both carry
// versionDisplay; a hot update whose version is not NEWER than
// the installed one is stale by definition (hot versions count
// up from the installer base) and must never load over it.
inline bool ParseVersionParts(std::string const& text, long long parts[3]) {
  parts[0] = parts[1] = parts[2] = 0;
  size_t pos = 0;
  for (int i = 0; i < 3; ++i) {
    if (pos >= text.size() || text[pos] < '0' || text[pos] > '9') {
      return false;
    }
    long long value = 0;
    while (pos < text.size() && text[pos] >= '0' && text[pos] <= '9') {
      value = value * 10 + (text[pos++] - '0');
      if (value > 1000000) return false;
    }
    parts[i] = value;
    if (i < 2) {
      if (pos >= text.size() || text[pos] != '.') return false;
      ++pos;
    }
  }
  return true;
}

inline std::string JsonFileStringField(std::filesystem::path const& file,
                                       std::string const& key) {
  std::string text;
  if (!ReadTextFile(file, text)) return {};
  std::string value;
  return JsonStringField(text, key, value) ? value : std::string{};
}

inline bool IsCommitHash(std::string const& value) {
  if (value.size() != 40) return false;
  for (char c : value) {
    bool ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
    if (!ok) return false;
  }
  return true;
}

// True only when the update is fingerprint-compatible, belongs
// to THIS installer base, and its version is strictly newer
// than the installed version. The base gate is the ancestry
// check: every payload manifest is stamped at publish time
// with baseVersionDisplay + baseCommit (the hotupdate.json
// installer base it was built from), and the installed
// native-fingerprint.json carries the same pair. A payload
// from an older base can carry a HIGHER version number than a
// newer installer (hot numbers count up per publish) yet its
// JS predates that installer's fixes, so version alone must
// never let it load. Missing/unparseable fields on either
// side fail closed: bundled files win and a fresh pull of a
// payload published for this base recovers.
inline bool MatchesInstalledAndNewer(
    std::filesystem::path const& updateDir,
    std::filesystem::path const& appDirectory) {
  if (!MatchesInstalled(updateDir, InstalledFingerprint(appDirectory))) {
    return false;
  }
  const auto manifest = updateDir / L"manifest.json";
  const auto installedFile = appDirectory / L"native-fingerprint.json";
  const std::string updateBaseCommit =
      JsonFileStringField(manifest, "baseCommit");
  const std::string installedBaseCommit =
      JsonFileStringField(installedFile, "baseCommit");
  if (!IsCommitHash(updateBaseCommit) ||
      updateBaseCommit != installedBaseCommit) {
    return false;
  }
  long long updateBaseParts[3];
  long long installedBaseParts[3];
  if (!ParseVersionParts(
          JsonFileStringField(manifest, "baseVersionDisplay"),
          updateBaseParts) ||
      !ParseVersionParts(
          JsonFileStringField(installedFile, "baseVersionDisplay"),
          installedBaseParts)) {
    return false;
  }
  for (int i = 0; i < 3; ++i) {
    if (updateBaseParts[i] != installedBaseParts[i]) return false;
  }
  long long updateParts[3];
  long long installedParts[3];
  if (!ParseVersionParts(
          JsonFileStringField(manifest, "versionDisplay"), updateParts) ||
      !ParseVersionParts(
          JsonFileStringField(installedFile, "versionDisplay"),
          installedParts)) {
    return false;
  }
  for (int i = 0; i < 3; ++i) {
    if (updateParts[i] != installedParts[i]) {
      return updateParts[i] > installedParts[i];
    }
  }
  return false;  // same version as the installer: bundled files win
}

// Bundle root to load at startup. Testing only; main always gets the
// installed Bundle folder. Runs the boot guard before returning a hot
// bundle: first launch after apply counts an attempt, a second launch
// without JS ack rolls back instead of loading the broken update.
inline std::wstring PrepareBundleRoot(std::wstring const& appDirectory,
                                      std::wstring& logLine) {
  std::wstring bundled = appDirectory + L"\\Bundle\\";
  if (!lomatunes_identity::IsTesting()) return bundled;
  auto root = Root();
  auto bundle = root / L"current" / L"Bundle" / L"index.windows.bundle";
  std::error_code ec;
  if (!std::filesystem::exists(bundle, ec)) {
    logLine = L"hotupdate: none applied, bundled files";
    return bundled;
  }
  // Fingerprint gate BEFORE the boot guard: a hot update built for
  // another native binary (e.g. applied under 0.1.x, then the
  // 0.2.0 installer replaced the exe) must never load. Discard it;
  // a previous copy that does match the installed native is
  // promoted, otherwise the bundled files win.
  std::wstring discardLog;
  {
    const std::string installed =
        InstalledFingerprint(std::filesystem::path(appDirectory));
    if (!MatchesInstalledAndNewer(root / L"current",
                                  std::filesystem::path(appDirectory))) {
      const std::string stale = ManifestFingerprint(root / L"current");
      auto shortFp = [](std::string const& fp) {
        return fp.empty()
                   ? std::wstring(L"none")
                   : std::wstring(fp.begin(),
                                  fp.begin() + std::min<size_t>(12, fp.size()));
      };
      discardLog = L"hotupdate: discarded stale update (manifest " +
                   shortFp(stale) + L" != installed native " +
                   shortFp(installed) + L")";
      std::filesystem::remove_all(root / L"current", ec);
      if (MatchesInstalledAndNewer(root / L"previous",
                                   std::filesystem::path(appDirectory))) {
        std::filesystem::rename(root / L"previous", root / L"current", ec);
        WriteState(false, 0);
        if (ec || !std::filesystem::exists(bundle, ec)) {
          logLine = discardLog + L", bundled files";
          return bundled;
        }
        discardLog += L", restored matching previous; ";
      } else {
        std::filesystem::remove_all(root / L"previous", ec);
        WriteState(false, 0);
        logLine = discardLog + L", bundled files";
        return bundled;
      }
    }
  }
  bool pending = false;
  int attempts = 0;
  if (ReadState(pending, attempts) && pending) {
    if (attempts >= 1) {
      Rollback();
      logLine = L"hotupdate: unacked boot, auto-rolled back";
      if (!std::filesystem::exists(bundle, ec)) return bundled;
      // The rollback target predates the failed update and may
      // predate the installed native too: same fingerprint gate.
      const std::string installed =
          InstalledFingerprint(std::filesystem::path(appDirectory));
      if (!MatchesInstalledAndNewer(root / L"current",
                                    std::filesystem::path(appDirectory))) {
        std::filesystem::remove_all(root / L"current", ec);
        std::filesystem::remove_all(root / L"previous", ec);
        WriteState(false, 0);
        logLine += L"; rollback target stale for installed native, "
                   L"bundled files";
        return bundled;
      }
    } else {
      WriteState(true, attempts + 1);
    }
  }
  // BundleRootPath is the folder CONTAINING index.windows.bundle
  // (same contract as the bundled appDirectory\\Bundle\\). Returning
  // current\\ made RNW look for current\\index.windows.bundle, which
  // never exists: the applied update failed to load, never acked,
  // and the boot guard silently rolled it back (Davi 0.1.7Testing,
  // "changed nothing at all").
  std::string manifest;
  std::wstring commit;
  if (ReadTextFile(root / L"current" / L"manifest.json", manifest)) {
    std::string sourceCommit;
    if (JsonStringField(manifest, "sourceCommit", sourceCommit)) {
      commit = L" " + std::wstring(sourceCommit.begin(),
                                    sourceCommit.begin() +
                                        std::min<size_t>(7, sourceCommit.size()));
    }
  }
  logLine = discardLog + L"hotupdate: loading applied update" + commit +
            L" from " + (root / L"current" / L"Bundle").wstring();
  return (root / L"current" / L"Bundle").wstring() + L"\\";
}

// python-app override for the embedded CPython sys.path (Testing
// only). Same fingerprint gate as the bundle: stale Python from an
// update built for another native never shadows the shipped copy.
inline std::wstring PythonAppOverride() {
  if (!lomatunes_identity::IsTesting()) return L"";
  auto dir = Root() / L"current" / L"python-app";
  std::error_code ec;
  if (!std::filesystem::exists(dir, ec)) return L"";
  if (!MatchesInstalledAndNewer(Root() / L"current", ExeDirectory())) {
    return L"";
  }
  return dir.wstring();
}

// --- Minimal JSON string-field extraction for JS payloads -------------
inline std::string JsonEscape(std::string const& text) {
  std::string out;
  for (unsigned char c : text) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (c < 0x20) {
          char buf[8];
          std::snprintf(buf, sizeof(buf), "\\u%04x", c);
          out += buf;
        } else {
          out += static_cast<char>(c);
        }
    }
  }
  return out;
}

inline void AppendUtf8(std::string& out, unsigned int code) {
  if (code < 0x80) {
    out += static_cast<char>(code);
  } else if (code < 0x800) {
    out += static_cast<char>(0xC0 | (code >> 6));
    out += static_cast<char>(0x80 | (code & 0x3F));
  } else if (code < 0x10000) {
    out += static_cast<char>(0xE0 | (code >> 12));
    out += static_cast<char>(0x80 | ((code >> 6) & 0x3F));
    out += static_cast<char>(0x80 | (code & 0x3F));
  } else {
    out += static_cast<char>(0xF0 | (code >> 18));
    out += static_cast<char>(0x80 | ((code >> 12) & 0x3F));
    out += static_cast<char>(0x80 | ((code >> 6) & 0x3F));
    out += static_cast<char>(0x80 | (code & 0x3F));
  }
}

// Extract a JSON string field, decoding escapes (incl. \uXXXX pairs).
// Payloads come from our own JS JSON.stringify, never from the network.
inline bool JsonStringField(std::string const& json, std::string const& key,
                            std::string& out) {
  std::string needle = "\"" + key + "\":\"";
  auto pos = json.find(needle);
  if (pos == std::string::npos) {
    needle = "\"" + key + "\": \"";
    pos = json.find(needle);
    if (pos == std::string::npos) return false;
  }
  size_t i = pos + needle.size();
  out.clear();
  while (i < json.size()) {
    char c = json[i++];
    if (c == '"') return true;
    if (c != '\\') {
      out += c;
      continue;
    }
    if (i >= json.size()) return false;
    char esc = json[i++];
    switch (esc) {
      case 'n': out += '\n'; break;
      case 'r': out += '\r'; break;
      case 't': out += '\t'; break;
      case 'b': out += '\b'; break;
      case 'f': out += '\f'; break;
      case '/': out += '/'; break;
      case '\\': out += '\\'; break;
      case '"': out += '"'; break;
      case 'u': {
        // Hand-parsed hex, never std::stoul: stoul throws on a
        // non-hex escape (an uncaught throw here crashed the
        // hot-update entry points on a malformed manifest) and
        // silently accepts partial parses ("12zz" -> 0x12),
        // leading spaces and signs. Exactly four hex digits,
        // and surrogates only as a valid pair: a lone surrogate
        // appended as CESU-8 is invalid UTF-8 downstream.
        auto parseHex4 = [&json](size_t at, unsigned int& value) {
          if (at + 4 > json.size()) return false;
          value = 0;
          for (size_t k = 0; k < 4; ++k) {
            char const c = json[at + k];
            unsigned int digit;
            if (c >= '0' && c <= '9') digit = c - '0';
            else if (c >= 'a' && c <= 'f') digit = c - 'a' + 10;
            else if (c >= 'A' && c <= 'F') digit = c - 'A' + 10;
            else return false;
            value = (value << 4) | digit;
          }
          return true;
        };
        unsigned int code = 0;
        if (!parseHex4(i, code)) return false;
        i += 4;
        if (code >= 0xD800 && code <= 0xDBFF) {
          unsigned int low = 0;
          if (i + 6 > json.size() || json[i] != '\\' ||
              json[i + 1] != 'u' || !parseHex4(i + 2, low) ||
              low < 0xDC00 || low > 0xDFFF) {
            return false;
          }
          code = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00);
          i += 6;
        } else if (code >= 0xDC00 && code <= 0xDFFF) {
          return false;  // lone low surrogate
        }
        AppendUtf8(out, code);
        break;
      }
      default: return false;
    }
  }
  return false;
}

inline std::string Result(bool ok, std::string const& extra = "") {
  return std::string("{\"success\":") + (ok ? "true" : "false") + extra + "}";
}

inline std::filesystem::path DataRoot() {
  auto root = Root();
  return root.empty() ? root : root.parent_path();
}

inline bool WriteNativeUpdateResult(std::string const& resultId,
                                    std::string const& state,
                                    std::string const& stage,
                                    std::string const& message,
                                    long exitCode) {
  auto root = DataRoot();
  if (root.empty()) return false;
  std::string json = "{\"resultId\":\"" + JsonEscape(resultId) +
      "\",\"state\":\"" + JsonEscape(state) + "\",\"stage\":\"" +
      JsonEscape(stage) + "\",\"message\":\"" + JsonEscape(message) +
      "\",\"exitCode\":" + std::to_string(exitCode) + "}";
  return WriteTextFile(root / L"native-update-result.json", json);
}

// Generic entry point for the TurboModule. Testing identity only; the
// main app gets success:false for every action.
inline std::string HandleAction(std::string const& action,
                                std::string const& payloadJson) {
  if (!lomatunes_identity::IsTesting()) {
    return Result(false, ",\"error\":\"hot update is Testing-only\"");
  }
  std::error_code ec;
  auto root = Root();
  if (action == "status") {
    std::string manifest;
    bool hasCurrent = ReadTextFile(root / L"current" / L"manifest.json",
                                   manifest);
    bool pending = false;
    int attempts = 0;
    ReadState(pending, attempts);
    // Raw installed identity (native-fingerprint.json next to
    // the exe) and the native updater's boot-failure marker
    // (%LOCALAPPDATA%\LomaTunes Testing\update-failed.json,
    // written by LomaTunes-NativeUpdate.ps1 on rollback) ride
    // along as escaped strings, like the hot manifest: JS parses
    // them for decideNativeUpdate (installedNative +
    // failedUpdate), so the offer compares against the installed
    // delivery and never re-offers a delivery that failed boot.
    // Missing files read as empty strings; JS falls back.
    std::string installedNative;
    ReadTextFile(ExeDirectory() / L"native-fingerprint.json",
                 installedNative);
    std::string updateFailed;
    std::string nativeUpdateResult;
    if (!root.empty()) {
      ReadTextFile(root.parent_path() / L"update-failed.json",
                   updateFailed);
      // Stage/result of the last native update run, written by
      // the PowerShell updater (and by the native monitor when
      // the script dies before it can write, e.g. a parse error):
      // JS polls it so a failure before the app closes returns
      // as an honest error instead of a stuck spinner.
      ReadTextFile(root.parent_path() / L"native-update-result.json",
                   nativeUpdateResult);
    }
    return Result(true,
                  ",\"installedFingerprint\":\"" +
                  InstalledFingerprint(ExeDirectory()) + "\"" +
                  ",\"installedNative\":\"" +
                  JsonEscape(installedNative) + "\"" +
                  ",\"updateFailed\":\"" + JsonEscape(updateFailed) + "\"" +
                  ",\"nativeUpdateResult\":\"" +
                  JsonEscape(nativeUpdateResult) + "\"" +
                  ",\"hasCurrent\":" + std::string(hasCurrent ? "true" : "false") +
                  ",\"hasPrevious\":" +
                  std::string(std::filesystem::exists(root / L"previous", ec)
                                  ? "true" : "false") +
                  ",\"pending\":" + std::string(pending ? "true" : "false") +
                  ",\"manifest\":\"" + JsonEscape(manifest) + "\"");
  }
  if (action == "prepareStaging") {
    // Seed staging with the applied copy so unchanged files are not
    // downloaded again; JS overwrites only the changed ones.
    std::filesystem::remove_all(root / L"staging", ec);
    if (std::filesystem::exists(root / L"current", ec)) {
      std::filesystem::copy(root / L"current", root / L"staging",
                            std::filesystem::copy_options::recursive, ec);
      if (ec) return Result(false, ",\"error\":\"staging copy failed\"");
    } else {
      std::filesystem::create_directories(root / L"staging", ec);
    }
    return Result(true);
  }
  if (action == "writeStagingFile" || action == "deleteStagingFile") {
    std::string path;
    if (!JsonStringField(payloadJson, "path", path) || !IsAllowedPath(path)) {
      return Result(false, ",\"error\":\"path not allowed\"");
    }
    auto target = root / L"staging" / std::filesystem::path(path);
    if (action == "deleteStagingFile") {
      std::filesystem::remove(target, ec);
      return Result(true);
    }
    // Per-file limit mirrors HOTUPDATE_LIMITS.maxFileBytes in
    // hotUpdateCore.cjs; native enforces it again so a JS bug
    // cannot stage an unbounded file.
    constexpr size_t kMaxFileBytes = 32 * 1024 * 1024;
    std::string contentBase64;
    if (JsonStringField(payloadJson, "contentBase64", contentBase64)) {
      std::string content;
      if (!DecodeBase64(contentBase64, content, kMaxFileBytes)) {
        return Result(false, ",\"error\":\"invalid base64 content\"");
      }
      return Result(WriteTextFile(target, content));
    }
    std::string content;
    if (!JsonStringField(payloadJson, "content", content)) {
      return Result(false, ",\"error\":\"missing content\"");
    }
    if (content.empty() || content.size() > kMaxFileBytes) {
      return Result(false, ",\"error\":\"content size out of range\"");
    }
    return Result(WriteTextFile(target, content));
  }
  if (action == "activate") {
    // Staging must be complete before it can become current.
    if (!std::filesystem::exists(
            root / L"staging" / L"Bundle" / L"index.windows.bundle", ec) ||
        !std::filesystem::exists(
            root / L"staging" / L"python-app" / L"ytdlp" / L"main.py", ec) ||
        !std::filesystem::exists(root / L"staging" / L"manifest.json", ec)) {
      return Result(false, ",\"error\":\"staging incomplete\"");
    }
    // Defense in depth behind the JS download check: never activate
    // an update built for another native binary.
    if (!MatchesInstalledAndNewer(root / L"staging", ExeDirectory())) {
      return Result(false,
                    ",\"error\":\"native fingerprint mismatch\"");
    }
    std::filesystem::remove_all(root / L"previous", ec);
    if (std::filesystem::exists(root / L"current", ec)) {
      std::filesystem::rename(root / L"current", root / L"previous", ec);
      if (ec) return Result(false, ",\"error\":\"previous swap failed\"");
    }
    std::filesystem::rename(root / L"staging", root / L"current", ec);
    if (ec) return Result(false, ",\"error\":\"activate swap failed\"");
    WriteState(true, 0);
    return Result(true);
  }
  if (action == "rollback") return Result(Rollback());
  if (action == "ackBoot") {
    WriteState(false, 0);
    return Result(true);
  }
  return Result(false, ",\"error\":\"unknown action\"");
}

}  // namespace lomatunes_hotupdate
