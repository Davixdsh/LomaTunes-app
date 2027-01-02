cmake_minimum_required(VERSION 3.20)
project(LomaAudioEngineSmoke CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

# Shared core + its test target (compile validation; the suite's
# WAV fixtures use POSIX /tmp paths, so on Windows it is built
# but not run -- runtime proof is the smoke below).
set(LOMA_AUDIO_ENGINE_TESTS ON CACHE BOOL "" FORCE)
add_subdirectory(
  ${CMAKE_CURRENT_SOURCE_DIR}/../../../shared/native/loma-audio-engine
  ${CMAKE_CURRENT_BINARY_DIR}/engine)

# The real Windows facade, compiled as shipped except for the
# PCH shim in this directory (first on the include path).
add_executable(loma_audio_engine_smoke
  main.cpp
  ../../native/LomaTunesPlayer/AudioEngineFacade.cpp)
target_include_directories(loma_audio_engine_smoke PRIVATE
  ${CMAKE_CURRENT_SOURCE_DIR}
  ../../native/LomaTunesPlayer)
target_link_libraries(loma_audio_engine_smoke PRIVATE
  loma_audio_engine ole32)
if(MSVC)
  target_compile_options(loma_audio_engine_smoke PRIVATE
    /W4 /utf-8 /permissive-)
  target_compile_definitions(loma_audio_engine_smoke PRIVATE
    NOMINMAX WIN32_LEAN_AND_MEAN)
endif()
