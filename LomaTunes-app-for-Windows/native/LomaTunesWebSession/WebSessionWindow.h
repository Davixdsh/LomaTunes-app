#pragma once
// Optional YouTube Music web-session login window (WebView2).
//
// Transparency by construction: a dedicated window whose title and
// top bar say this is Google's official page, navigation restricted
// to Google/YouTube hosts, default User-Agent (no disguise), no host
// objects / web messages / injected scripts. Cookies are read only
// by native code through the WebView2 CookieManager and handed
// straight to embedded Python's native-only entry point; values
// never reach JavaScript, logs or disk in plaintext. The WebView2
// profile is temporary, isolated per local profile, and deleted
// after capture/cancel. The session is stored by Python encrypted
// with DPAPI CurrentUser on this device only.
#include <functional>
#include <string>

namespace lomatunes {

// Opens the login window on its own STA thread (Win32 window +
// CoreWebView2 controller; never a WinUI Xaml Window, which this
// Win32 app cannot create). `done` receives a JSON
// string with sanitized account status / error only. Returns false
// when a login window is already open.
bool OpenWebSessionLogin(
    std::string profileId, double consentVersion,
    std::function<void(std::string)> done);

}  // namespace lomatunes
