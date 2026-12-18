# lomatunes_backend.dll — JNI + C ABI bridge for the Compose experiment.
#
# Reuses the existing RN Windows native engines in place (no copies):
#   LomaTunes-app-for-Windows/native/LomaTunesPython/EmbeddedPython.*
#   LomaTunes-app-for-Windows/native/LomaTunesPlayer/PlayerEngine.* (+
#   HttpRangeStream.*, PlayerLog.h)
# include/pch.h is the minimal non-React-Native replacement for the RN
# app's precompiled header; the engines themselves are unchanged.
cmake_minimum_required(VERSION 3.21)
project(lomatunes_backend CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Root of the existing Windows native tree (contains LomaTunesPython/
# and LomaTunesPlayer/).
set(LOMA_RN_NATIVE_DIR
    "${CMAKE_CURRENT_SOURCE_DIR}/../../../LomaTunes-app-for-Windows/native"
    CACHE PATH "Existing RN Windows native sources")

# Bundled CPython 3.12 x64 (headers + python312.lib). The DLL must sit
# next to python312.dll at runtime, like LomaTunes.exe does today.
set(LOMA_PYTHON_DIR "" CACHE PATH "CPython 3.12 x64 tree (include/ + libs/)")
if(NOT LOMA_PYTHON_DIR)
  message(FATAL_ERROR "Set LOMA_PYTHON_DIR to the bundled CPython tree")
endif()

find_package(JNI REQUIRED)

add_library(lomatunes_backend SHARED
  src/lomatunes_backend.cpp
  src/jni_bridge.cpp
  ${LOMA_RN_NATIVE_DIR}/LomaTunesPython/EmbeddedPython.cpp
  ${LOMA_RN_NATIVE_DIR}/LomaTunesPlayer/PlayerEngine.cpp
  ${LOMA_RN_NATIVE_DIR}/LomaTunesPlayer/HttpRangeStream.cpp
)

target_compile_definitions(lomatunes_backend PRIVATE
  LOMA_BACKEND_BUILD_DLL WIN32_LEAN_AND_MEAN NOMINMAX WINRT_LEAN_AND_MEAN)
if(MSVC)
  target_compile_options(lomatunes_backend PRIVATE /EHsc /permissive- /utf-8 /W3)
  set_property(TARGET lomatunes_backend PROPERTY
    MSVC_RUNTIME_LIBRARY "MultiThreadedDLL")
endif()
set_target_properties(lomatunes_backend PROPERTIES OUTPUT_NAME "lomatunes_backend")

target_include_directories(lomatunes_backend PRIVATE
  include
  ${LOMA_RN_NATIVE_DIR}/LomaTunesPython
  ${LOMA_RN_NATIVE_DIR}/LomaTunesPlayer
  ${LOMA_PYTHON_DIR}/include
  ${JNI_INCLUDE_DIRS}
)

target_link_libraries(lomatunes_backend PRIVATE
  ${LOMA_PYTHON_DIR}/libs/python312.lib
  windowsapp  # C++/WinRT: Windows.Media.Playback, SMTC, adaptive streaming
)
