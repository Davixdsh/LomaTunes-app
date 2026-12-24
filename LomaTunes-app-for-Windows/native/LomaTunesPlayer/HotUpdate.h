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

// Only the JS bundle, the shared Python package and the manifest may
// ever be replaced. Mirrors isAllowedHotUpdatePath in hotUpdateCore.cjs.
inline bool IsAllowedPath(std::string const& path) {
  if (path == "Bundle/index.windows.bundle" || path == "manifest.json") {
    return true;
  }
  const std::string prefix = "python-app/ytdlp/";
  if (path.rfind(prefix, 0) != 0) return false;
  std::string name = path.substr(prefix.size());
  if (name.size() < 4 || name.substr(name.size() - 3) != ".py") return false;
  for (char c : name.substr(0, name.size() - 3)) {
    bool ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
              (c >= '0' && c <= '9') || c == '_';
    if (!ok) return false;
  }
  return true;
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
  bool pending = false;
  int attempts = 0;
  if (ReadState(pending, attempts) && pending) {
    if (attempts >= 1) {
      Rollback();
      logLine = L"hotupdate: unacked boot, auto-rolled back";
      if (!std::filesystem::exists(bundle, ec)) return bundled;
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
  logLine = L"hotupdate: loading applied update" + commit + L" from " +
            (root / L"current" / L"Bundle").wstring();
  return (root / L"current" / L"Bundle").wstring() + L"\\";
}

// python-app override for the embedded CPython sys.path (Testing only).
inline std::wstring PythonAppOverride() {
  if (!lomatunes_identity::IsTesting()) return L"";
  auto dir = Root() / L"current" / L"python-app";
  std::error_code ec;
  return std::filesystem::exists(dir, ec) ? dir.wstring() : L"";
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
        if (i + 4 > json.size()) return false;
        unsigned int code = std::stoul(json.substr(i, 4), nullptr, 16);
        i += 4;
        if (code >= 0xD800 && code <= 0xDBFF && i + 6 <= json.size() &&
            json[i] == '\\' && json[i + 1] == 'u') {
          unsigned int low = std::stoul(json.substr(i + 2, 4), nullptr, 16);
          if (low >= 0xDC00 && low <= 0xDFFF) {
            code = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00);
            i += 6;
          }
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
    return Result(true,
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
    std::string content;
    if (!JsonStringField(payloadJson, "content", content)) {
      return Result(false, ",\"error\":\"missing content\"");
    }
    return Result(WriteTextFile(target, content));
  }
  if (action == "activate") {
    // Staging must be complete before it can become current.
    if (!std::filesystem::exists(
            root / L"staging" / L"Bundle" / L"index.windows.bundle", ec) ||
        !std::filesystem::exists(root / L"staging" / L"manifest.json", ec)) {
      return Result(false, ",\"error\":\"staging incomplete\"");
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
