cmake_minimum_required(VERSION 3.20)
project(LomaAudioEngine CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

option(LOMA_AUDIO_ENGINE_TESTS "Build LomaAudioEngine tests" OFF)
option(LOMA_SANITIZERS "Build with ASan+UBSan (or TSan if LOMA_TSAN)" OFF)
option(LOMA_TSAN "Build tests with ThreadSanitizer instead of ASan" OFF)

if(WIN32)
  set(PLATFORM_SRC platform/windows/ProcessWindows.cpp)
elseif(ANDROID)
  set(PLATFORM_SRC platform/android/ProcessAndroid.cpp)
else()
  set(PLATFORM_SRC platform/posix/ProcessPosix.cpp)
endif()

add_library(loma_audio_engine STATIC
  src/Mixer.cpp
  src/PcmAnalyzer.cpp
  src/TransitionEngine.cpp
  src/LomaAutoMixEngine.cpp
  src/Decoder.cpp
  src/AudioEngine.cpp
  src/PublicApi.cpp
  src/MiniaudioImpl.cpp
  ${PLATFORM_SRC})
target_include_directories(loma_audio_engine PUBLIC include vendor/miniaudio)
# Signalsmith headers are an implementation detail of
# LomaAutoMixEngine.cpp; keep them off the public include path.
target_include_directories(loma_audio_engine PRIVATE vendor)
if(MSVC)
  target_compile_options(loma_audio_engine PRIVATE /W4 /utf-8 /permissive-)
  target_compile_definitions(loma_audio_engine PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN)
else()
  target_compile_options(loma_audio_engine PRIVATE -Wall -Wextra)
endif()
find_package(Threads REQUIRED)
target_link_libraries(loma_audio_engine PUBLIC Threads::Threads)
if(UNIX AND NOT ANDROID AND NOT APPLE)
  target_link_libraries(loma_audio_engine PUBLIC dl m)
elseif(ANDROID)
  target_link_libraries(loma_audio_engine PUBLIC log android m dl) # AAudio via miniaudio dlopen; dl for runtime posix_spawn lookup
elseif(WIN32)
  target_link_libraries(loma_audio_engine PUBLIC winmm ole32 user32 advapi32 shell32)
endif()
if(LOMA_SANITIZERS AND NOT MSVC)
  if(LOMA_TSAN)
    target_compile_options(loma_audio_engine PUBLIC -fsanitize=thread -g)
    target_link_options(loma_audio_engine PUBLIC -fsanitize=thread)
  else()
    target_compile_options(loma_audio_engine PUBLIC -fsanitize=address,undefined -g)
    target_link_options(loma_audio_engine PUBLIC -fsanitize=address,undefined)
  endif()
endif()

option(LOMA_AUTOMIX_RENDER "Build automix WAV render tool" OFF)
if(LOMA_AUTOMIX_RENDER)
  add_executable(automix-render tools/automix-render.cpp)
  target_link_libraries(automix-render PRIVATE loma_audio_engine)
endif()

if(LOMA_AUDIO_ENGINE_TESTS)
  enable_testing()
  add_executable(loma_audio_tests
    tests/TestMain.cpp
    tests/RingBufferTests.cpp
    tests/MixerTests.cpp
    tests/CrossfadeTests.cpp
    tests/AuditTests.cpp
    tests/Phase2Tests.cpp
    tests/IntegrationTests.cpp
    tests/AutoMixTests.cpp
    tests/LomaAutoMixTests.cpp)
  target_link_libraries(loma_audio_tests PRIVATE loma_audio_engine)
  add_test(NAME loma_audio_tests COMMAND loma_audio_tests)
endif()
