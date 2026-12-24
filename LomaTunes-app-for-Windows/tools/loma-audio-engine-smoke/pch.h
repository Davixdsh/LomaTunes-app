#pragma once
// Isolated-smoke stand-in for the app PCH: AudioEngineFacade.cpp
// only needs windows.h from it. The full app build still compiles
// the facade against the real WinRT PCH (windows workflow, debug
// target); this shim lets CI compile the facade + shared core
// with MSVC without npm/NuGet/RNW.
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
