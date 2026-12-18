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
  src/video_surface.cpp
  ${LOMA_RN_NATIVE_DIR}/LomaTunesPython/EmbeddedPython.cpp
  ${LOMA_RN_NATIVE_DIR}/LomaTunesPlayer/PlayerEngine.cpp
  ${LOMA_RN_NATIVE_DIR}/LomaTunesPlayer/HttpRangeStream.cpp
)

target_compile_definitions(lomatunes_backend PRIVATE
  LOMA_BACKEND_BUILD_DLL WIN32_LEAN_AND_MEAN NOMINMAX)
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

# JAWT: the JNI layer resolves the AWT Canvas HWND that parents the
# Windows.UI.Composition video surface (src/video_surface.cpp). jawt.lib
# ships with every JDK next to the JNI headers FindJNI already located.
list(GET JNI_INCLUDE_DIRS 0 _loma_jni_include)
get_filename_component(_loma_jdk_dir "${_loma_jni_include}" DIRECTORY)
find_library(LOMA_JAWT_LIBRARY NAMES jawt
  PATHS "${_loma_jdk_dir}/lib" NO_DEFAULT_PATH)
if(NOT LOMA_JAWT_LIBRARY)
  message(FATAL_ERROR
    "jawt.lib not found under ${_loma_jdk_dir}/lib (full JDK required)")
endif()

target_link_libraries(lomatunes_backend PRIVATE
  ${LOMA_PYTHON_DIR}/libs/python312.lib
  ${LOMA_JAWT_LIBRARY}
  windowsapp  # C++/WinRT: Media.Playback, SMTC, Windows.UI.Composition
  CoreMessaging  # CreateDispatcherQueueController for the surface thread
)
