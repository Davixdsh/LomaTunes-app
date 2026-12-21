// Native floating miniplayer: always-on-top Win32 window on its own
// thread/message loop. Rendering is GDI+ double-buffered; the cover is
// downloaded with WinINet and decoded by GDI+ (JPEG/PNG; the JS side
// sends the original JPEG artwork first because GDI+ has no WebP codec,
// keeping the hi-res LRC.RED WebP only as a second try).
#include "MiniPlayerWindow.h"

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <windowsx.h>
#include <mmsystem.h>
#include <dwmapi.h>
#include <gdiplus.h>
#include <wininet.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Data.Json.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <memory>
#include <mutex>
#include <thread>
#include <tuple>
#include <utility>
#include <vector>

#pragma comment(lib, "gdiplus.lib")
#pragma comment(lib, "wininet.lib")
#pragma comment(lib, "dwmapi.lib")
#pragma comment(lib, "winmm.lib")

namespace lomatunes {
namespace {

using Clock = std::chrono::steady_clock;

struct LyricSegment {
  double startMs = 0;
  double endMs = 0;
  std::wstring text;
  bool spaceAfter = false;
};

struct LyricLine {
  double timeMs = 0;
  std::wstring text;
  std::vector<LyricSegment> segments;
};

struct State {
  std::wstring title;
  std::wstring artist;
  std::wstring coverUrl;
  std::wstring coverFallbackUrl;
  bool isPlaying = false;
  double positionMs = 0;
  double durationMs = 0;
  Clock::time_point anchoredAt = Clock::now();
  std::wstring lyricsStatus;
  bool lyricsSynced = false;
  std::vector<LyricLine> lyricsLines;
  std::wstring lyricsPlainText;
};

std::mutex g_mutex;
std::shared_ptr<State const> g_state = std::make_shared<State>();
std::function<void(std::string)> g_actionCallback;
std::vector<std::string> g_pendingActions;
HWND g_hwnd = nullptr;
std::atomic<bool> g_threadStarted{false};
std::atomic<bool> g_visible{false};
bool g_hover = false;
bool g_showLyrics = false;
bool g_timerPeriodActive = false;
// Last painted display position (window thread only), for the
// Player clock's never-step-backwards rule.
double g_lastDisplayPositionMs = -1;
std::wstring g_lastDisplayTrack;
std::wstring g_loadedCoverUrl;
std::wstring g_fetchingCoverUrl;
std::unique_ptr<Gdiplus::Bitmap> g_coverBitmap;
IStream *g_coverStream = nullptr;
HGLOBAL g_coverMemory = nullptr;

constexpr UINT WM_MINIPLAYER_SHOW = WM_APP + 41;
constexpr UINT WM_MINIPLAYER_HIDE = WM_APP + 42;
constexpr UINT WM_MINIPLAYER_COVER = WM_APP + 43;
constexpr UINT_PTR kTimerId = 1;
// Same clock configuration as the original Player
// (src/utils/playbackClock.js): a display frame every ~16ms,
// extrapolation capped at 1000ms, and a sample up to 750ms behind
// what interpolation already painted never steps the fill
// backwards. The miniplayer used a 33ms timer and re-anchored on
// the raw sample every 400ms JS tick, so the green fill advanced
// at 30fps and visibly stepped back on each tick (Davi: letra
// progressiva, mas ainda meio travada).
constexpr UINT kFrameTimerMs = 16;
constexpr double kMaxExtrapolationMs = 1000.0;
constexpr double kMaxBackwardCorrectionMs = 750.0;

std::wstring Utf8ToWide(std::string const &text) {
  if (text.empty()) return L"";
  int size = MultiByteToWideChar(CP_UTF8, 0, text.data(),
                                 static_cast<int>(text.size()), nullptr, 0);
  if (size <= 0) return L"";
  std::wstring wide(static_cast<size_t>(size), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, text.data(),
                      static_cast<int>(text.size()), wide.data(), size);
  return wide;
}

void EmitAction(std::string const &json) {
  std::function<void(std::string)> callback;
  {
    std::lock_guard<std::mutex> lock(g_mutex);
    // Queue every action: Davi's 0.3.0 test showed only the native X (and
    // the lyrics toggle) responding, while play/next/previous/seek, which
    // depend on the JS event bridge, did nothing. JS drains this queue on
    // its position tick, so actions survive a dead event subscription.
    g_pendingActions.push_back(json);
    callback = g_actionCallback;
  }
  if (callback) callback(json);
}

std::shared_ptr<State const> Snapshot() {
  std::lock_guard<std::mutex> lock(g_mutex);
  return g_state;
}

double InterpolatedPosition(State const &state) {
  double position = state.positionMs;
  if (state.isPlaying) {
    double elapsed = std::chrono::duration<double, std::milli>(
                         Clock::now() - state.anchoredAt)
                         .count();
    // Same cap as playbackClock.js MAX_EXTRAPOLATION_MS: a stalled
    // JS side cannot run the fill away from the real sample.
    position += std::min(std::max(elapsed, 0.0), kMaxExtrapolationMs);
  }
  if (state.durationMs > 0) position = std::min(position, state.durationMs);
  return std::max(0.0, position);
}

// playbackClock.js reanchorPosition, replicated: a fresh sample
// slightly behind what interpolation already painted keeps the
// painted position as the new anchor; a large drop is a real
// seek/track change and snaps immediately.
void Reanchor(State &next, State const &previous) {
  next.anchoredAt = Clock::now();
  if (!next.isPlaying) return;
  double painted = InterpolatedPosition(previous);
  if (next.positionMs < painted &&
      painted - next.positionMs <= kMaxBackwardCorrectionMs) {
    next.positionMs = painted;
  }
}

// playbackClock.js smoothDisplayPosition, replicated: per frame,
// never move backwards by a small correction while playing.
double SmoothDisplayPosition(State const &state) {
  double candidate = InterpolatedPosition(state);
  std::wstring track = state.title + L"\n" + state.artist;
  if (track != g_lastDisplayTrack) {
    g_lastDisplayTrack = track;
    g_lastDisplayPositionMs = -1;
  }
  if (state.isPlaying && g_lastDisplayPositionMs >= 0 &&
      candidate < g_lastDisplayPositionMs &&
      g_lastDisplayPositionMs - candidate <=
          kMaxBackwardCorrectionMs) {
    return g_lastDisplayPositionMs;
  }
  g_lastDisplayPositionMs = candidate;
  return candidate;
}

bool ParseState(std::string const &stateJson, State &out) {
  try {
    using namespace winrt::Windows::Data::Json;
    auto json = JsonObject::Parse(winrt::hstring(Utf8ToWide(stateJson)));
    out.title = std::wstring(json.GetNamedString(L"title", L""));
    out.artist = std::wstring(json.GetNamedString(L"artist", L""));
    out.coverUrl = std::wstring(json.GetNamedString(L"coverUrl", L""));
    out.coverFallbackUrl =
        std::wstring(json.GetNamedString(L"coverFallbackUrl", L""));
    out.isPlaying = json.GetNamedBoolean(L"isPlaying", false);
    out.positionMs = json.GetNamedNumber(L"positionMs", 0);
    out.durationMs = json.GetNamedNumber(L"durationMs", 0);
    out.anchoredAt = Clock::now();
    out.lyricsStatus = std::wstring(json.GetNamedString(L"lyricsStatus", L""));
    out.lyricsSynced = json.GetNamedBoolean(L"lyricsSynced", false);
    out.lyricsPlainText =
        std::wstring(json.GetNamedString(L"lyricsPlainText", L""));
    out.lyricsLines.clear();
    if (json.HasKey(L"lyricsLines")) {
      for (auto const &value : json.GetNamedArray(L"lyricsLines")) {
        auto line = value.GetObject();
        LyricLine entry;
        entry.timeMs = line.GetNamedNumber(L"timeMs", 0);
        entry.text = std::wstring(line.GetNamedString(L"text", L""));
        if (line.HasKey(L"segments")) {
          for (auto const &segValue : line.GetNamedArray(L"segments")) {
            auto seg = segValue.GetObject();
            LyricSegment segment;
            segment.startMs = seg.GetNamedNumber(L"startMs", 0);
            segment.endMs = seg.GetNamedNumber(L"endMs", 0);
            segment.text = std::wstring(seg.GetNamedString(L"text", L""));
            segment.spaceAfter = seg.GetNamedBoolean(L"spaceAfter", false);
            if (!segment.text.empty()) entry.segments.push_back(std::move(segment));
          }
        }
        out.lyricsLines.push_back(std::move(entry));
      }
    }
    return true;
  } catch (...) {
    return false;
  }
}

// ---------------------------------------------------------------- cover --
std::vector<BYTE> DownloadBytes(std::wstring const &url) {
  std::vector<BYTE> bytes;
  if (url.rfind(L"http", 0) != 0) return bytes;
  HINTERNET session = InternetOpenW(L"LomaTunesMiniPlayer",
                                    INTERNET_OPEN_TYPE_PRECONFIG, nullptr,
                                    nullptr, 0);
  if (!session) return bytes;
  DWORD timeout = 8000;
  InternetSetOptionW(session, INTERNET_OPTION_CONNECT_TIMEOUT, &timeout,
                     sizeof(timeout));
  InternetSetOptionW(session, INTERNET_OPTION_RECEIVE_TIMEOUT, &timeout,
                     sizeof(timeout));
  HINTERNET request = InternetOpenUrlW(
      session, url.c_str(), nullptr, 0,
      INTERNET_FLAG_RELOAD | INTERNET_FLAG_NO_CACHE_WRITE |
          (url.rfind(L"https", 0) == 0 ? INTERNET_FLAG_SECURE : 0),
      0);
  if (request) {
    BYTE buffer[16384];
    DWORD read = 0;
    while (InternetReadFile(request, buffer, sizeof(buffer), &read) &&
           read > 0) {
      bytes.insert(bytes.end(), buffer, buffer + read);
      if (bytes.size() > 8 * 1024 * 1024) break;
    }
    InternetCloseHandle(request);
  }
  InternetCloseHandle(session);
  return bytes;
}

// Runs on a worker thread; posts the decoded bitmap to the window thread,
// which owns g_coverBitmap. The stream/memory must outlive the bitmap.
void FetchCover(std::wstring url, std::wstring fallbackUrl) {
  for (std::wstring const &candidate : {url, fallbackUrl}) {
    if (candidate.empty()) continue;
    auto bytes = DownloadBytes(candidate);
    if (bytes.empty()) continue;
    HGLOBAL memory = GlobalAlloc(GMEM_MOVEABLE, bytes.size());
    if (!memory) continue;
    void *locked = GlobalLock(memory);
    if (!locked) {
      GlobalFree(memory);
      continue;
    }
    memcpy(locked, bytes.data(), bytes.size());
    GlobalUnlock(memory);
    IStream *stream = nullptr;
    if (FAILED(CreateStreamOnHGlobal(memory, FALSE, &stream)) || !stream) {
      GlobalFree(memory);
      continue;
    }
    auto bitmap = std::make_unique<Gdiplus::Bitmap>(stream);
    if (bitmap->GetLastStatus() != Gdiplus::Ok || bitmap->GetWidth() == 0) {
      stream->Release();
      GlobalFree(memory);
      continue; // e.g. WebP: try the fallback URL
    }
    if (g_hwnd) {
      auto *payload = new std::tuple<std::wstring, Gdiplus::Bitmap *,
                                     IStream *, HGLOBAL>(
          url, bitmap.release(), stream, memory);
      if (!PostMessageW(g_hwnd, WM_MINIPLAYER_COVER, 0,
                        reinterpret_cast<LPARAM>(payload))) {
        delete std::get<1>(*payload);
        std::get<2>(*payload)->Release();
        GlobalFree(std::get<3>(*payload));
        delete payload;
      }
      return;
    }
    stream->Release();
    GlobalFree(memory);
    return;
  }
}

void MaybeFetchCover(State const &state) {
  if (state.coverUrl.empty() || state.coverUrl == g_loadedCoverUrl ||
      state.coverUrl == g_fetchingCoverUrl) {
    return;
  }
  g_fetchingCoverUrl = state.coverUrl;
  std::thread(FetchCover, state.coverUrl, state.coverFallbackUrl).detach();
}

// --------------------------------------------------------------- layout --
struct Layout {
  RECT client{};
  RECT cover{};
  RECT progress{};
  RECT playButton{};
  RECT previousButton{};
  RECT nextButton{};
  RECT closeButton{};
  RECT lyricsButton{};
  float scale = 1.0f;
};

RECT RectFromCenter(int cx, int cy, int radius) {
  return RECT{cx - radius, cy - radius, cx + radius, cy + radius};
}

Layout ComputeLayout(HWND hwnd) {
  Layout layout;
  GetClientRect(hwnd, &layout.client);
  int width = layout.client.right - layout.client.left;
  int height = layout.client.bottom - layout.client.top;
  layout.scale = std::max(0.7f, width / 320.0f);
  int margin = static_cast<int>(14 * layout.scale);
  int infoHeight = static_cast<int>(86 * layout.scale);
  int coverSize = std::max(80, std::min(width - 2 * margin,
                                        height - infoHeight - margin));
  int coverX = (width - coverSize) / 2;
  layout.cover = RECT{coverX, margin, coverX + coverSize, margin + coverSize};
  int centerX = width / 2;
  int centerY = margin + coverSize / 2;
  int playRadius = static_cast<int>(30 * layout.scale);
  int sideRadius = static_cast<int>(20 * layout.scale);
  int gap = static_cast<int>(64 * layout.scale);
  layout.playButton = RectFromCenter(centerX, centerY, playRadius);
  layout.previousButton = RectFromCenter(centerX - gap, centerY, sideRadius);
  layout.nextButton = RectFromCenter(centerX + gap, centerY, sideRadius);
  int smallRadius = static_cast<int>(15 * layout.scale);
  layout.closeButton = RectFromCenter(
      layout.cover.right - static_cast<int>(20 * layout.scale),
      layout.cover.top + static_cast<int>(20 * layout.scale), smallRadius);
  layout.lyricsButton = RectFromCenter(
      layout.cover.right - static_cast<int>(56 * layout.scale),
      layout.cover.top + static_cast<int>(20 * layout.scale), smallRadius);
  int progressHeight = static_cast<int>((g_hover ? 16 : 10) * layout.scale);
  layout.progress = RECT{layout.cover.left, layout.cover.bottom - progressHeight,
                         layout.cover.right, layout.cover.bottom};
  return layout;
}

bool PointIn(RECT const &rect, POINT point) {
  return point.x >= rect.left && point.x < rect.right &&
         point.y >= rect.top && point.y < rect.bottom;
}

// -------------------------------------------------------------- drawing --
std::wstring FormatTime(double ms) {
  int totalSeconds = static_cast<int>(std::max(0.0, ms) / 1000.0);
  wchar_t buffer[16];
  swprintf_s(buffer, L"%d:%02d", totalSeconds / 60, totalSeconds % 60);
  return buffer;
}

void DrawTriangle(Gdiplus::Graphics &graphics, Gdiplus::Brush &brush,
                  float cx, float cy, float size, bool pointsRight) {
  float direction = pointsRight ? 1.0f : -1.0f;
  Gdiplus::PointF points[3] = {
      {cx - direction * size * 0.55f, cy - size},
      {cx - direction * size * 0.55f, cy + size},
      {cx + direction * size * 0.85f, cy},
  };
  graphics.FillPolygon(&brush, points, 3);
}

void DrawTextEllipsis(Gdiplus::Graphics &graphics, std::wstring const &text,
                      Gdiplus::Font &font, Gdiplus::Brush &brush,
                      Gdiplus::RectF const &rect, bool center = false) {
  Gdiplus::StringFormat format;
  format.SetTrimming(Gdiplus::StringTrimmingEllipsisCharacter);
  format.SetFormatFlags(Gdiplus::StringFormatFlagsNoWrap);
  if (center) format.SetAlignment(Gdiplus::StringAlignmentCenter);
  graphics.DrawString(text.c_str(), -1, &font, rect, &format, &brush);
}

int ActiveLyricIndex(State const &state, double positionMs) {
  int answer = -1;
  for (int i = 0; i < static_cast<int>(state.lyricsLines.size()); ++i) {
    if (state.lyricsLines[i].timeMs <= positionMs + 50) answer = i;
    else break;
  }
  return answer;
}

// Green karaoke fill for the active line, same animation as the normal
// Player: each timed segment fills left-to-right following the
// interpolated position. The miniplayer only received line text before,
// so its lyrics swapped lines with no fill animation at all.
// Segment measurements/wrapping for the active line, cached across
// frames (window thread only): MeasureString for every segment on
// every frame was the expensive part of the tick. Only the active
// segment's green clip changes per frame, like the Player painting
// only the active segment.
struct KaraokeLayoutCache {
  double lineTimeMs = -1;
  size_t segmentCount = 0;
  std::wstring firstText;
  std::wstring lastText;
  float areaWidth = 0;
  float scale = 0;
  float spaceWidth = 0;
  std::vector<float> widths;
  std::vector<std::vector<int>> visual;
};
KaraokeLayoutCache g_karaokeCaches[2];
int g_karaokeCacheNext = 0;

void PaintKaraokeLine(Gdiplus::Graphics &graphics, LyricLine const &line,
                      Gdiplus::RectF const &area, float centerY, float scale,
                      double positionMs, float alpha = 1.0f,
                      float sizeFactor = 1.0f) {
  using namespace Gdiplus;
  FontFamily family(L"Segoe UI");
  Font font(&family, 19 * scale, FontStyleBold, UnitPixel);
  SolidBrush baseBrush(Color(static_cast<BYTE>(110 * alpha), 255, 255, 255));
  SolidBrush greenBrush(Color(static_cast<BYTE>(255 * alpha), 0x1D, 0xB9, 0x54));
  // Size interpolation during line transition via transform, so
  // cached measurements (base 19px) stay valid every frame.
  GraphicsState sizeState = graphics.Save();
  if (sizeFactor != 1.0f) {
    float cx = area.X + area.Width / 2;
    graphics.TranslateTransform(cx, centerY);
    graphics.ScaleTransform(sizeFactor, sizeFactor);
    graphics.TranslateTransform(-cx, -centerY);
  }
  StringFormat format;
  format.SetFormatFlags(StringFormatFlagsNoWrap);
  format.SetLineAlignment(StringAlignmentCenter);

  // Two-entry cache: during a line transition the outgoing and
  // incoming karaoke lines paint in the same frame; a single-entry
  // cache missed on both and re-measured every segment per frame.
  KaraokeLayoutCache *cachePtr = nullptr;
  for (auto &entry : g_karaokeCaches) {
    if (entry.lineTimeMs == line.timeMs &&
        entry.segmentCount == line.segments.size() &&
        !line.segments.empty() &&
        entry.firstText == line.segments.front().text &&
        entry.lastText == line.segments.back().text &&
        entry.areaWidth == area.Width && entry.scale == scale) {
      cachePtr = &entry;
      break;
    }
  }
  if (!cachePtr) {
    cachePtr = &g_karaokeCaches[g_karaokeCacheNext];
    g_karaokeCacheNext = 1 - g_karaokeCacheNext;
  }
  KaraokeLayoutCache &cache = *cachePtr;
  bool cacheHit = cache.lineTimeMs == line.timeMs &&
                  cache.segmentCount == line.segments.size() &&
                  !line.segments.empty() &&
                  cache.firstText == line.segments.front().text &&
                  cache.lastText == line.segments.back().text &&
                  cache.areaWidth == area.Width && cache.scale == scale;
  if (!cacheHit) {
    auto measure = [&](std::wstring const &text) {
      RectF bounds;
      graphics.MeasureString(text.c_str(), -1, &font, PointF(0, 0), &format,
                             &bounds);
      return bounds.Width;
    };
    cache.spaceWidth = std::max(2.0f, measure(L"x x") - measure(L"xx"));
    cache.widths.clear();
    for (auto const &segment : line.segments) {
      cache.widths.push_back(measure(segment.text));
    }
    // Wrap into visual lines, breaking at word boundaries
    // (spaceAfter) whenever possible so a word never splits.
    cache.visual.clear();
    std::vector<int> current;
    float currentWidth = 0;
    for (int i = 0; i < static_cast<int>(line.segments.size()); ++i) {
      float extra =
          cache.widths[i] + (line.segments[i].spaceAfter ? cache.spaceWidth : 0);
      bool wordBoundary = current.empty() ||
                          line.segments[current.back()].spaceAfter;
      if (!current.empty() && currentWidth + extra > area.Width &&
          (wordBoundary || currentWidth > area.Width)) {
        cache.visual.push_back(current);
        current.clear();
        currentWidth = 0;
      }
      current.push_back(i);
      currentWidth += extra;
    }
    if (!current.empty()) cache.visual.push_back(current);
    cache.lineTimeMs = line.timeMs;
    cache.segmentCount = line.segments.size();
    cache.firstText = line.segments.empty() ? L"" : line.segments.front().text;
    cache.lastText = line.segments.empty() ? L"" : line.segments.back().text;
    cache.areaWidth = area.Width;
    cache.scale = scale;
  }
  const float spaceWidth = cache.spaceWidth;
  const std::vector<float> &widths = cache.widths;
  const std::vector<std::vector<int>> &visual = cache.visual;

  float lineHeight = 27 * scale;
  float y = centerY - lineHeight * static_cast<float>(visual.size()) / 2;
  for (auto const &row : visual) {
    float rowWidth = 0;
    for (int index : row) {
      rowWidth += widths[index] +
                  (line.segments[index].spaceAfter ? spaceWidth : 0);
    }
    if (!row.empty() && line.segments[row.back()].spaceAfter) {
      rowWidth -= spaceWidth;
    }
    float x = area.X + std::max(0.0f, (area.Width - rowWidth) / 2);
    for (int index : row) {
      auto const &segment = line.segments[index];
      RectF rect(x, y, widths[index] + 4, lineHeight);
      graphics.DrawString(segment.text.c_str(), -1, &font, rect, &format,
                          &baseBrush);
      double progress = 0;
      if (positionMs > segment.startMs &&
          (segment.endMs <= segment.startMs || positionMs >= segment.endMs)) {
        progress = 1;
      } else if (positionMs > segment.startMs) {
        progress = (positionMs - segment.startMs) /
                   (segment.endMs - segment.startMs);
      }
      if (progress > 0) {
        GraphicsState saved = graphics.Save();
        graphics.SetClip(RectF(x, y, widths[index] * static_cast<float>(progress),
                               lineHeight),
                         CombineModeIntersect);
        graphics.DrawString(segment.text.c_str(), -1, &font, rect, &format,
                            &greenBrush);
        graphics.Restore(saved);
      }
      x += widths[index] + (segment.spaceAfter ? spaceWidth : 0);
    }
    y += lineHeight;
  }
  graphics.Restore(sizeState);
}

// Smooth line-to-line transition (Davi 0.4.5: green fluid, line
// change dry). animatedIndex slides 300ms with the Player's
// cubic-bezier(0.26,0.86,0.44,0.985); karaoke clock/segments are
// untouched and no timestamps are invented.
struct LyricTransition {
  double animatedIndex = -1;
  double fromIndex = -1;
  int toIndex = -1;
  Clock::time_point startedAt{};
  std::wstring identity;
  double lastPositionMs = -1;
  bool active = false;
};
LyricTransition g_lyricTransition;

double LyricEasing(double t) {
  // cubic-bezier(0.26, 0.86, 0.44, 0.985), bisection on x.
  auto bezier = [](double u, double a, double b) {
    double v = 1 - u;
    return 3 * v * v * u * a + 3 * v * u * u * b + u * u * u;
  };
  double lo = 0, hi = 1;
  for (int i = 0; i < 24; ++i) {
    double mid = (lo + hi) / 2;
    if (bezier(mid, 0.26, 0.44) < t) lo = mid; else hi = mid;
  }
  return bezier((lo + hi) / 2, 0.86, 0.985);
}

void PaintLyrics(Gdiplus::Graphics &graphics, State const &state,
                 Layout const &layout, double positionMs) {
  using namespace Gdiplus;
  RectF area(static_cast<REAL>(layout.cover.left + 18 * layout.scale),
             static_cast<REAL>(layout.cover.top + 44 * layout.scale),
             static_cast<REAL>(layout.cover.right - layout.cover.left -
                               36 * layout.scale),
             static_cast<REAL>(layout.cover.bottom - layout.cover.top -
                               76 * layout.scale));
  FontFamily family(L"Segoe UI");
  Font activeFont(&family, 19 * layout.scale, FontStyleBold, UnitPixel);
  Font dimFont(&family, 16 * layout.scale, FontStyleRegular, UnitPixel);
  SolidBrush activeBrush(Color(255, 255, 255, 255));
  SolidBrush greenBrush(Color(255, 0x1D, 0xB9, 0x54));
  SolidBrush dimBrush(Color(160, 255, 255, 255));
  StringFormat center;
  center.SetAlignment(StringAlignmentCenter);
  center.SetLineAlignment(StringAlignmentCenter);

  if (state.lyricsSynced && !state.lyricsLines.empty()) {
    int active = ActiveLyricIndex(state, positionMs);
    float lineHeight = 52 * layout.scale;
    float centerY = area.Y + area.Height / 2;
    std::wstring identity = state.title + L"\n" + state.artist + L"\n" +
        state.lyricsLines.front().text;
    auto &transition = g_lyricTransition;
    bool snap = transition.identity != identity ||
        transition.animatedIndex < 0 ||
        std::abs(positionMs - transition.lastPositionMs) > 1500;
    if (snap) {
      transition.animatedIndex = std::max(active, 0);
      transition.fromIndex = transition.animatedIndex;
      transition.toIndex = active;
      transition.active = false;
    } else if (active >= 0 && active != transition.toIndex) {
      if (active == transition.toIndex + 1) {
        // Natural advance (retarget from current animated value if
        // a short line changes mid-transition).
        transition.fromIndex = transition.animatedIndex;
        transition.toIndex = active;
        transition.startedAt = Clock::now();
        transition.active = true;
      } else {
        transition.animatedIndex = active;
        transition.fromIndex = active;
        transition.toIndex = active;
        transition.active = false;
      }
    }
    if (transition.active) {
      double elapsed = std::chrono::duration<double, std::milli>(
                           Clock::now() - transition.startedAt)
                           .count();
      double t = std::min(1.0, elapsed / 300.0);
      transition.animatedIndex = transition.fromIndex +
          (transition.toIndex - transition.fromIndex) * LyricEasing(t);
      if (t >= 1.0) {
        transition.animatedIndex = transition.toIndex;
        transition.active = false;
      }
    }
    transition.identity = identity;
    transition.lastPositionMs = positionMs;
    double animated = transition.animatedIndex;
    int first = static_cast<int>(std::floor(animated)) - 2;
    int last = static_cast<int>(std::ceil(animated)) + 2;
    for (int index = first; index <= last; ++index) {
      if (index < 0 || index >= static_cast<int>(state.lyricsLines.size())) {
        continue;
      }
      double distance = std::abs(index - animated);
      float closeness = static_cast<float>(std::max(0.0, 1.0 - distance));
      float y = centerY + static_cast<float>(index - animated) * lineHeight;
      RectF lineRect(area.X, y - lineHeight / 2, area.Width, lineHeight);
      BYTE alpha = static_cast<BYTE>(160 + 95 * closeness);
      if (!state.lyricsLines[index].segments.empty() && distance < 1.0) {
        // Both outgoing and incoming lines keep karaoke during the
        // slide; alpha/size interpolate with distance to center.
        PaintKaraokeLine(graphics, state.lyricsLines[index], area, y,
                         layout.scale, positionMs,
                         0.63f + 0.37f * closeness,
                         (16.0f + 3.0f * closeness) / 19.0f);
        continue;
      }
      Font lineFont(&family, (16 + 3 * closeness) * layout.scale,
                    distance < 0.5 ? FontStyleBold : FontStyleRegular,
                    UnitPixel);
      SolidBrush lineBrush(Color(alpha, 255, 255, 255));
      graphics.DrawString(state.lyricsLines[index].text.c_str(), -1,
                          &lineFont, lineRect, &center, &lineBrush);
    }
    return;
  }
  std::wstring text = state.lyricsPlainText;
  if (text.empty()) {
    text = state.lyricsStatus == L"loading" ? L"Buscando letra…"
                                            : L"Letra indisponível";
  }
  StringFormat wrap;
  wrap.SetAlignment(StringAlignmentCenter);
  wrap.SetTrimming(StringTrimmingEllipsisCharacter);
  graphics.DrawString(text.c_str(), -1, &dimFont, area, &wrap, &dimBrush);
  (void)greenBrush;
}

void Paint(HWND hwnd) {
  PAINTSTRUCT paint{};
  HDC dc = BeginPaint(hwnd, &paint);
  RECT client{};
  GetClientRect(hwnd, &client);
  int width = client.right - client.left;
  int height = client.bottom - client.top;
  HDC memoryDc = CreateCompatibleDC(dc);
  HBITMAP bitmap = CreateCompatibleBitmap(dc, width, height);
  HGDIOBJ oldBitmap = SelectObject(memoryDc, bitmap);
  {
    Gdiplus::Graphics graphics(memoryDc);
    // Frame ticks invalidate only the cover/progress region; clip all
    // drawing to it so a 60fps karaoke tick does not repaint title,
    // artist and background every frame.
    Gdiplus::RectF invalidRect(
        static_cast<Gdiplus::REAL>(paint.rcPaint.left),
        static_cast<Gdiplus::REAL>(paint.rcPaint.top),
        static_cast<Gdiplus::REAL>(paint.rcPaint.right - paint.rcPaint.left),
        static_cast<Gdiplus::REAL>(paint.rcPaint.bottom - paint.rcPaint.top));
    graphics.SetClip(invalidRect);
    graphics.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
    graphics.SetTextRenderingHint(Gdiplus::TextRenderingHintClearTypeGridFit);
    auto state = Snapshot();
    Layout layout = ComputeLayout(hwnd);
    double positionMs = SmoothDisplayPosition(*state);

    // Background: app #121212, like the main window.
    Gdiplus::SolidBrush background(Gdiplus::Color(255, 0x12, 0x12, 0x12));
    graphics.FillRectangle(&background, 0, 0, width, height);

    // Cover (or lyrics panel) with rounded corners.
    Gdiplus::GraphicsPath coverPath;
    float radius = 10 * layout.scale;
    float cx = static_cast<float>(layout.cover.left);
    float cy = static_cast<float>(layout.cover.top);
    float cw = static_cast<float>(layout.cover.right - layout.cover.left);
    float ch = static_cast<float>(layout.cover.bottom - layout.cover.top);
    coverPath.AddArc(cx, cy, radius * 2, radius * 2, 180, 90);
    coverPath.AddArc(cx + cw - radius * 2, cy, radius * 2, radius * 2, 270, 90);
    coverPath.AddArc(cx + cw - radius * 2, cy + ch - radius * 2, radius * 2,
                     radius * 2, 0, 90);
    coverPath.AddArc(cx, cy + ch - radius * 2, radius * 2, radius * 2, 90, 90);
    coverPath.CloseFigure();
    graphics.SetClip(&coverPath, Gdiplus::CombineModeIntersect);
    Gdiplus::SolidBrush coverFallback(Gdiplus::Color(255, 0x28, 0x28, 0x28));
    graphics.FillRectangle(&coverFallback, cx, cy, cw, ch);
    if (g_coverBitmap) {
      // Cover-fit: crop the source square-ish, like Spotify.
      float imageW = static_cast<float>(g_coverBitmap->GetWidth());
      float imageH = static_cast<float>(g_coverBitmap->GetHeight());
      float side = std::min(imageW, imageH);
      graphics.DrawImage(g_coverBitmap.get(), Gdiplus::RectF(cx, cy, cw, ch),
                         (imageW - side) / 2, (imageH - side) / 2, side, side,
                         Gdiplus::UnitPixel);
    }
    if (g_showLyrics) {
      Gdiplus::SolidBrush dim(Gdiplus::Color(215, 0x12, 0x12, 0x12));
      graphics.FillRectangle(&dim, cx, cy, cw, ch);
      PaintLyrics(graphics, *state, layout, positionMs);
    }

    if (g_hover) {
      Gdiplus::SolidBrush overlay(Gdiplus::Color(120, 0, 0, 0));
      graphics.FillRectangle(&overlay, cx, cy, cw, ch);
      Gdiplus::SolidBrush white(Gdiplus::Color(255, 255, 255, 255));
      Gdiplus::SolidBrush black(Gdiplus::Color(255, 0, 0, 0));
      auto centerOf = [](RECT const &rect) {
        return std::pair<float, float>(
            (rect.left + rect.right) / 2.0f, (rect.top + rect.bottom) / 2.0f);
      };
      // Previous / next: bar + triangle. These drawn shapes are the
      // miniplayer's own icons; the original Player adopted them in
      // PlayerControls.js keeping the Player's green/white colors.
      for (auto const &[rect, right] :
           {std::pair<RECT, bool>{layout.previousButton, false},
            std::pair<RECT, bool>{layout.nextButton, true}}) {
        auto [bx, by] = centerOf(rect);
        float size = 11 * layout.scale;
        DrawTriangle(graphics, white, bx, by, size, right);
        float barX = bx + (right ? size * 1.05f : -size * 1.35f);
        graphics.FillRectangle(&white, barX, by - size, 3 * layout.scale,
                               size * 2);
      }
      auto [px, py] = centerOf(layout.playButton);
      float playRadius = (layout.playButton.right - layout.playButton.left) / 2.0f;
      // Play/pause: white disc, black glyph (Spotify reference).
      graphics.FillEllipse(&white, px - playRadius, py - playRadius,
                           playRadius * 2, playRadius * 2);
      if (state->isPlaying) {
        float barW = 5 * layout.scale;
        float barH = 24 * layout.scale;
        graphics.FillRectangle(&black, px - barW - 3 * layout.scale,
                               py - barH / 2, barW, barH);
        graphics.FillRectangle(&black, px + 3 * layout.scale, py - barH / 2,
                               barW, barH);
      } else {
        DrawTriangle(graphics, black, px + 2 * layout.scale, py,
                     12 * layout.scale, true);
      }
      // Close (X) and lyrics toggle (lines) at the top-right.
      Gdiplus::Pen pen(Gdiplus::Color(255, 255, 255, 255), 2.0f * layout.scale);
      auto [closeX, closeY] = centerOf(layout.closeButton);
      float xSize = 6 * layout.scale;
      graphics.DrawLine(&pen, closeX - xSize, closeY - xSize, closeX + xSize,
                        closeY + xSize);
      graphics.DrawLine(&pen, closeX - xSize, closeY + xSize, closeX + xSize,
                        closeY - xSize);
      auto [lyricsX, lyricsY] = centerOf(layout.lyricsButton);
      Gdiplus::Pen lyricsPen(
          g_showLyrics ? Gdiplus::Color(255, 0x1D, 0xB9, 0x54)
                       : Gdiplus::Color(255, 255, 255, 255),
          2.0f * layout.scale);
      for (int i = -1; i <= 1; ++i) {
        float y = lyricsY + i * 6 * layout.scale;
        graphics.DrawLine(&lyricsPen, lyricsX - 8 * layout.scale, y,
                          lyricsX + (i == 0 ? 2 : 8) * layout.scale, y);
      }
    }
    graphics.ResetClip();
    graphics.SetClip(invalidRect);

    // Progress at the cover bottom: thin always, thicker with times on
    // hover (Spotify reference), clickable to seek either way.
    float progressY = static_cast<float>(layout.progress.bottom) -
                      (g_hover ? 14 : 5) * layout.scale;
    float progressH = (g_hover ? 4 : 3) * layout.scale;
    Gdiplus::SolidBrush trackBrush(Gdiplus::Color(120, 255, 255, 255));
    Gdiplus::SolidBrush fillBrush(Gdiplus::Color(255, 255, 255, 255));
    graphics.FillRectangle(&trackBrush, cx, progressY, cw, progressH);
    if (state->durationMs > 0) {
      float fraction = static_cast<float>(
          std::clamp(positionMs / state->durationMs, 0.0, 1.0));
      graphics.FillRectangle(&fillBrush, cx, progressY, cw * fraction,
                             progressH);
    }
    if (g_hover) {
      Gdiplus::FontFamily family(L"Segoe UI");
      Gdiplus::Font timeFont(&family, 12 * layout.scale, Gdiplus::FontStyleRegular,
                             Gdiplus::UnitPixel);
      Gdiplus::SolidBrush timeBrush(Gdiplus::Color(255, 255, 255, 255));
      DrawTextEllipsis(graphics, FormatTime(positionMs), timeFont, timeBrush,
                       Gdiplus::RectF(cx + 2, progressY - 18 * layout.scale,
                                      60 * layout.scale, 16 * layout.scale));
      Gdiplus::StringFormat right;
      right.SetAlignment(Gdiplus::StringAlignmentFar);
      right.SetFormatFlags(Gdiplus::StringFormatFlagsNoWrap);
      graphics.DrawString(FormatTime(state->durationMs).c_str(), -1, &timeFont,
                          Gdiplus::RectF(cx + cw - 62 * layout.scale,
                                         progressY - 18 * layout.scale,
                                         60 * layout.scale, 16 * layout.scale),
                          &right, &timeBrush);
    }

    // Title/artist under the cover, like the reference.
    Gdiplus::FontFamily family(L"Segoe UI");
    Gdiplus::Font titleFont(&family, 19 * layout.scale, Gdiplus::FontStyleBold,
                            Gdiplus::UnitPixel);
    Gdiplus::Font artistFont(&family, 15 * layout.scale,
                             Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);
    Gdiplus::SolidBrush titleBrush(Gdiplus::Color(255, 255, 255, 255));
    Gdiplus::SolidBrush artistBrush(Gdiplus::Color(255, 0xB3, 0xB3, 0xB3));
    float infoX = static_cast<float>(layout.cover.left);
    float infoY = static_cast<float>(layout.cover.bottom) + 10 * layout.scale;
    float infoW = cw;
    DrawTextEllipsis(graphics, state->title, titleFont, titleBrush,
                     Gdiplus::RectF(infoX, infoY, infoW, 26 * layout.scale));
    DrawTextEllipsis(graphics, state->artist, artistFont, artistBrush,
                     Gdiplus::RectF(infoX, infoY + 28 * layout.scale, infoW,
                                    22 * layout.scale));
  }
  BitBlt(dc, paint.rcPaint.left, paint.rcPaint.top,
         paint.rcPaint.right - paint.rcPaint.left,
         paint.rcPaint.bottom - paint.rcPaint.top, memoryDc,
         paint.rcPaint.left, paint.rcPaint.top, SRCCOPY);
  SelectObject(memoryDc, oldBitmap);
  DeleteObject(bitmap);
  DeleteDC(memoryDc);
  EndPaint(hwnd, &paint);
}

// Region a frame tick must repaint: the whole cover only on hover
// (controls/times live there); lyrics need the cover area, plain
// playback only the progress strip at its bottom.
RECT FrameInvalidateRect(Layout const &layout) {
  if (g_hover || g_showLyrics) return layout.cover;
  RECT strip = layout.cover;
  strip.top = layout.cover.bottom -
              static_cast<LONG>(24 * layout.scale);
  return strip;
}

void SetFrameTimerPeriod(bool active) {
  // WM_TIMER at 16ms needs the 1ms timer resolution while the
  // miniplayer is visible; released again when it hides.
  if (active && !g_timerPeriodActive) {
    timeBeginPeriod(1);
    g_timerPeriodActive = true;
  } else if (!active && g_timerPeriodActive) {
    timeEndPeriod(1);
    g_timerPeriodActive = false;
  }
}

LRESULT CALLBACK WindowProc(HWND hwnd, UINT message, WPARAM wParam,
                            LPARAM lParam) {
  switch (message) {
    case WM_MINIPLAYER_SHOW: {
      ShowWindow(hwnd, SW_SHOWNOACTIVATE);
      SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0,
                   SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
      g_visible = true;
      SetTimer(hwnd, kTimerId, kFrameTimerMs, nullptr);
      SetFrameTimerPeriod(true);
      InvalidateRect(hwnd, nullptr, FALSE);
      return 0;
    }
    case WM_MINIPLAYER_HIDE:
      ShowWindow(hwnd, SW_HIDE);
      g_visible = false;
      KillTimer(hwnd, kTimerId);
      SetFrameTimerPeriod(false);
      return 0;
    case WM_MINIPLAYER_COVER: {
      auto *payload = reinterpret_cast<std::tuple<std::wstring, Gdiplus::Bitmap *,
                                                  IStream *, HGLOBAL> *>(lParam);
      if (payload) {
        g_loadedCoverUrl = std::get<0>(*payload);
        g_fetchingCoverUrl.clear();
        g_coverBitmap.reset(std::get<1>(*payload));
        if (g_coverStream) g_coverStream->Release();
        if (g_coverMemory) GlobalFree(g_coverMemory);
        g_coverStream = std::get<2>(*payload);
        g_coverMemory = std::get<3>(*payload);
        delete payload;
        InvalidateRect(hwnd, nullptr, FALSE);
      }
      return 0;
    }
    case WM_TIMER: {
      POINT cursor{};
      GetCursorPos(&cursor);
      RECT rect{};
      GetWindowRect(hwnd, &rect);
      bool hover = g_visible && PtInRect(&rect, cursor);
      if (hover != g_hover) {
        g_hover = hover;
        InvalidateRect(hwnd, nullptr, FALSE);
      } else if (g_visible) {
        auto state = Snapshot();
        // 1ms timer resolution only while actually animating: held
        // for a paused miniplayer it keeps the whole system waking
        // at 1kHz for nothing.
        SetFrameTimerPeriod(state->isPlaying || g_lyricTransition.active);
        if (state->isPlaying || g_lyricTransition.active) {
          Layout layout = ComputeLayout(hwnd);
          RECT frame = FrameInvalidateRect(layout);
          InvalidateRect(hwnd, &frame, FALSE);
        }
      }
      return 0;
    }
    case WM_NCHITTEST: {
      POINT point{GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
      ScreenToClient(hwnd, &point);
      Layout layout = ComputeLayout(hwnd);
      RECT client = layout.client;
      int grip = static_cast<int>(18 * layout.scale);
      if (point.x >= client.right - grip && point.y >= client.bottom - grip) {
        return HTBOTTOMRIGHT;
      }
      if ((PointIn(layout.playButton, point) ||
           PointIn(layout.previousButton, point) ||
           PointIn(layout.nextButton, point) ||
           PointIn(layout.closeButton, point) ||
           PointIn(layout.lyricsButton, point))) {
        return HTCLIENT;
      }
      if (PointIn(layout.progress, point)) return HTCLIENT;
      return HTCAPTION; // drag anywhere else
    }
    case WM_LBUTTONDOWN: {
      POINT point{GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
      Layout layout = ComputeLayout(hwnd);
      auto state = Snapshot();
      if (PointIn(layout.closeButton, point)) {
        ShowWindow(hwnd, SW_HIDE);
        g_visible = false;
        KillTimer(hwnd, kTimerId);
        SetFrameTimerPeriod(false);
        EmitAction("{\"action\":\"close\"}");
      } else if (PointIn(layout.lyricsButton, point)) {
        g_showLyrics = !g_showLyrics;
        InvalidateRect(hwnd, nullptr, FALSE);
      } else if (PointIn(layout.playButton, point)) {
        EmitAction("{\"action\":\"toggle\"}");
      } else if (PointIn(layout.previousButton, point)) {
        EmitAction("{\"action\":\"previous\"}");
      } else if (PointIn(layout.nextButton, point)) {
        EmitAction("{\"action\":\"next\"}");
      } else if (PointIn(layout.progress, point) && state->durationMs > 0) {
        double fraction = static_cast<double>(point.x - layout.progress.left) /
                          std::max(1L, layout.progress.right - layout.progress.left);
        long long target = llround(
            std::clamp(fraction, 0.0, 1.0) * state->durationMs);
        EmitAction("{\"action\":\"seek\",\"positionMs\":" +
                   std::to_string(target) + "}");
      }
      return 0;
    }
    case WM_NCLBUTTONDBLCLK: {
      // Double-click the miniplayer: bring the main window forward.
      if (HWND main = FindWindowW(nullptr, L"LomaTunes")) {
        if (IsIconic(main)) ShowWindow(main, SW_RESTORE);
        SetForegroundWindow(main);
      }
      EmitAction("{\"action\":\"open\"}");
      return 0;
    }
    case WM_SIZING: {
      auto *rect = reinterpret_cast<RECT *>(lParam);
      int width = std::clamp(static_cast<int>(rect->right - rect->left), 240, 520);
      rect->right = rect->left + width;
      rect->bottom = rect->top + width + static_cast<int>(86 * (width / 320.0f)) +
                     static_cast<int>(14 * (width / 320.0f));
      return TRUE;
    }
    case WM_SIZE:
      InvalidateRect(hwnd, nullptr, FALSE);
      return 0;
    case WM_PAINT:
      Paint(hwnd);
      return 0;
    case WM_ERASEBKGND:
      return 1;
    case WM_DESTROY:
      g_visible = false;
      return 0;
    default:
      return DefWindowProcW(hwnd, message, wParam, lParam);
  }
}

void WindowThread() {
  ULONG_PTR gdiplusToken = 0;
  Gdiplus::GdiplusStartupInput startupInput;
  Gdiplus::GdiplusStartup(&gdiplusToken, &startupInput, nullptr);

  WNDCLASSEXW windowClass{};
  windowClass.cbSize = sizeof(windowClass);
  windowClass.style = CS_DROPSHADOW | CS_DBLCLKS;
  windowClass.lpfnWndProc = WindowProc;
  windowClass.hInstance = GetModuleHandleW(nullptr);
  windowClass.hCursor = LoadCursorW(nullptr, IDC_ARROW);
  windowClass.lpszClassName = L"LomaTunesMiniPlayerWindow";
  RegisterClassExW(&windowClass);

  // Bottom-right of the work area, like the Spotify reference.
  RECT workArea{};
  SystemParametersInfoW(SPI_GETWORKAREA, 0, &workArea, 0);
  int width = 320;
  int height = width + 100;
  int x = workArea.right - width - 16;
  int y = workArea.bottom - height - 16;
  g_hwnd = CreateWindowExW(
      WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
      windowClass.lpszClassName, L"LomaTunes Miniplayer", WS_POPUP, x, y,
      width, height, nullptr, nullptr, windowClass.hInstance, nullptr);
  if (!g_hwnd) {
    Gdiplus::GdiplusShutdown(gdiplusToken);
    return;
  }
  // Rounded corners on Windows 11; harmlessly ignored on Windows 10.
  DWORD cornerPreference = 2; // DWMWCP_ROUND
  DwmSetWindowAttribute(g_hwnd, static_cast<DWMWINDOWATTRIBUTE>(33),
                        &cornerPreference, sizeof(cornerPreference));
  // No frame timer while hidden: it starts on WM_MINIPLAYER_SHOW
  // and is killed on hide/close, instead of waking 62.5x/s forever
  // after the miniplayer was opened once.

  MSG msg{};
  while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }
  Gdiplus::GdiplusShutdown(gdiplusToken);
}

void EnsureThread() {
  bool expected = false;
  if (g_threadStarted.compare_exchange_strong(expected, true)) {
    std::thread(WindowThread).detach();
    // Wait briefly for the window to exist so Show can post to it.
    for (int i = 0; i < 100 && !g_hwnd; ++i) {
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
  }
}

std::string ApplyState(std::string const &stateJson, bool show) {
  State parsed;
  if (!ParseState(stateJson, parsed)) {
    return g_visible ? "visible" : "hidden";
  }
  {
    std::lock_guard<std::mutex> lock(g_mutex);
    // Lyrics arriving mid-song or a play-state flip must not snap
    // the fill backwards: same track re-anchors like the Player.
    if (g_state && parsed.title == g_state->title &&
        parsed.artist == g_state->artist) {
      Reanchor(parsed, *g_state);
    }
    g_state = std::make_shared<State const>(std::move(parsed));
  }
  EnsureThread();
  auto state = Snapshot();
  MaybeFetchCover(*state);
  if (show && g_hwnd) {
    PostMessageW(g_hwnd, WM_MINIPLAYER_SHOW, 0, 0);
    g_visible = true;
  } else if (g_hwnd) {
    InvalidateRect(g_hwnd, nullptr, FALSE);
  }
  return g_visible ? "visible" : "hidden";
}

} // namespace

MiniPlayerWindow &MiniPlayerWindow::Instance() {
  static MiniPlayerWindow instance;
  return instance;
}

void MiniPlayerWindow::SetActionCallback(
    std::function<void(std::string)> callback) {
  std::lock_guard<std::mutex> lock(g_mutex);
  g_actionCallback = std::move(callback);
}

std::string MiniPlayerWindow::Show(std::string const &stateJson) {
  return ApplyState(stateJson, true);
}

std::string MiniPlayerWindow::Update(std::string const &stateJson) {
  return ApplyState(stateJson, false);
}

std::string MiniPlayerWindow::UpdatePosition(double positionMs,
                                             double durationMs,
                                             bool isPlaying) {
  {
    std::lock_guard<std::mutex> lock(g_mutex);
    auto next = std::make_shared<State>(*g_state);
    next->positionMs = positionMs;
    next->durationMs = durationMs;
    next->isPlaying = isPlaying;
    Reanchor(*next, *g_state);
    g_state = next;
  }
  if (g_hwnd && g_visible) {
    Layout layout = ComputeLayout(g_hwnd);
    RECT frame = FrameInvalidateRect(layout);
    InvalidateRect(g_hwnd, &frame, FALSE);
  }
  std::string result = g_visible ? "visible" : "hidden";
  {
    std::lock_guard<std::mutex> lock(g_mutex);
    for (auto const &action : g_pendingActions) result += "|" + action;
    g_pendingActions.clear();
  }
  return result;
}

std::string MiniPlayerWindow::Hide() {
  if (g_hwnd) PostMessageW(g_hwnd, WM_MINIPLAYER_HIDE, 0, 0);
  g_visible = false;
  return "hidden";
}

std::string MiniPlayerWindow::IsVisible() {
  return g_visible ? "visible" : "hidden";
}

} // namespace lomatunes
