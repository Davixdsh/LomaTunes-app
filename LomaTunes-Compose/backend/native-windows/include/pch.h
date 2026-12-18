#pragma once
// Minimal precompiled-header replacement for compiling the existing
// PlayerEngine/HttpRangeStream sources outside React Native Windows.
// Their own translation units include the C++/WinRT headers they use.
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <unknwn.h>
#include <winrt/Windows.Foundation.Collections.h>
