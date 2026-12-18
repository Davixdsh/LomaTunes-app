// Internal: Windows.UI.Composition video surface for the Compose host.
// See video_surface.cpp for the hosting model and its constraints.
#pragma once

#include <cstdint>
#include <string>

namespace lomatunes::video_surface {

// parentHwnd is the AWT Canvas HWND obtained through JAWT by the JNI
// layer. Returns true once the child window + composition target are up
// (bounded wait); false leaves no half-attached surface behind.
bool Attach(void* parentHwnd, int width, int height);
void Resize(int width, int height);
void SetVisible(bool visible);
// Re-bind the brush to PlayerEngine's MediaPlayer surface. Cheap and
// safe to call after every load / MediaOpened / visibility change: the
// surface object can be replaced when the source changes.
void Refresh();
void Detach();
bool IsAttached();
// {"attached":bool,"visible":bool,"width":n,"height":n,"errorCode":n}
// Diagnostics only; never carries titles, URLs or headers.
std::string StatusJson();

}  // namespace lomatunes::video_surface
