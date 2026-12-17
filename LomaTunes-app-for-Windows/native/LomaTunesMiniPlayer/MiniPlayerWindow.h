#pragma once
// Native floating miniplayer window (Windows only).
//
// A small always-on-top Win32 window, Spotify picture-in-picture style:
// cover, title/artist, hover controls over the cover, clickable progress
// and lyrics in place of the cover. It lives on its own thread with its
// own message loop so it floats above every other app (and above the
// main LomaTunes window) without blocking the React Native UI thread.
// The shared JS Player pushes JSON state through the TurboModule and
// receives actions back ({action, positionMs?}); the queue stays in JS.
#include <functional>
#include <string>

namespace lomatunes {

class MiniPlayerWindow {
 public:
  static MiniPlayerWindow &Instance();

  // Action sink: JSON string, called from the window thread.
  void SetActionCallback(std::function<void(std::string)> callback);

  // All return "visible" when the window is on screen, else "hidden".
  std::string Show(std::string const &stateJson);
  std::string Update(std::string const &stateJson);
  std::string UpdatePosition(double positionMs, double durationMs, bool isPlaying);
  std::string Hide();
  std::string IsVisible();

 private:
  MiniPlayerWindow() = default;
  MiniPlayerWindow(MiniPlayerWindow const &) = delete;
  MiniPlayerWindow &operator=(MiniPlayerWindow const &) = delete;
};

} // namespace lomatunes
