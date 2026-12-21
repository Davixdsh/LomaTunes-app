#pragma once
// Bridge between the main window subclass (LomaTunesWindows.cpp)
// and the LomaTunesHomeScroll TurboModule. The subclass forwards
// WM_MOUSEWHEEL/WM_MOUSEHWHEEL ticks only while JS has marked the
// Home route active; the module streams them to JS, which routes
// each tick to the Home page or the shelf under the pointer.
//
// This lives in the app's own compiled code on purpose: RNW ships
// as precompiled NuGet packages (UseExperimentalNuget=true), so a
// patch to react-native-windows sources in node_modules never
// reached the installer and Home could not be scrolled (0.6.3).
#include <atomic>
#include <functional>
#include <mutex>
#include <string>
#include <utility>

namespace lomatunes::home_scroll {

inline std::atomic<bool> &ActiveFlag() {
  static std::atomic<bool> active{false};
  return active;
}

inline std::mutex &CallbackMutex() {
  static std::mutex mutex;
  return mutex;
}

inline std::function<void(std::string)> &Callback() {
  static std::function<void(std::string)> callback;
  return callback;
}

inline std::function<void()> &ActiveCallback() {
  static std::function<void()> callback;
  return callback;
}

inline void SetActiveCallback(std::function<void()> callback) {
  std::lock_guard<std::mutex> lock(CallbackMutex());
  ActiveCallback() = std::move(callback);
}

inline void SetActive(bool active) {
  ActiveFlag().store(active);
  if (!active) return;
  // Shelves create child windows after Home activates; re-cover the
  // window tree so wheel ticks over shelf cards reach the subclass
  // instead of being consumed by the horizontal lists (Davi 0.6.5:
  // with account shelves the page would not wheel-scroll, offline
  // it scrolled normally).
  std::function<void()> callback;
  {
    std::lock_guard<std::mutex> lock(CallbackMutex());
    callback = ActiveCallback();
  }
  if (callback) callback();
}
inline bool IsActive() { return ActiveFlag().load(); }

inline void SetCallback(std::function<void(std::string)> callback) {
  std::lock_guard<std::mutex> lock(CallbackMutex());
  Callback() = std::move(callback);
}

// Returns true when a JS listener received the tick, so the
// subclass may consume the message. Inactive route or no listener
// leaves the message to the default window procedure untouched.
inline bool ForwardWheel(std::string payload) {
  if (!IsActive()) return false;
  std::function<void(std::string)> callback;
  {
    std::lock_guard<std::mutex> lock(CallbackMutex());
    callback = Callback();
  }
  if (!callback) return false;
  callback(std::move(payload));
  return true;
}

} // namespace lomatunes::home_scroll
