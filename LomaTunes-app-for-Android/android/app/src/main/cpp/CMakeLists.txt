cmake_minimum_required(VERSION 3.20)
project(loma_audio_engine_jni CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Shared core: <repo>/shared/native/loma-audio-engine
get_filename_component(LOMA_ENGINE_DIR
  "${CMAKE_CURRENT_SOURCE_DIR}/../../../../../../shared/native/loma-audio-engine"
  ABSOLUTE)
add_subdirectory(${LOMA_ENGINE_DIR} loma_audio_engine_build)

add_library(loma_audio_engine_jni SHARED LomaAudioEngineJni.cpp)
target_link_libraries(loma_audio_engine_jni
  PRIVATE loma_audio_engine log android)
# 16 KB page-size devices (Android 15+): align LOAD segments so
# the library still loads there.
target_link_options(loma_audio_engine_jni
  PRIVATE -Wl,-z,max-page-size=16384)
