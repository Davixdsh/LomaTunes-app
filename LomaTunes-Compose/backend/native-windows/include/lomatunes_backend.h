/* LomaTunes Compose experiment — Windows native bridge (C ABI).
 *
 * Thin, stable boundary over the EXISTING native engines of the RN
 * Windows app, reused unchanged:
 *   - lomatunes::EmbeddedPython  (official CPython embedded in-process,
 *     playback/catalog/lyrics lanes, request_json/romanize_json contract)
 *   - lomatunes::PlayerEngine    (single Windows.Media.Playback
 *     MediaPlayer, SMTC, HTTP range streaming; no libmpv)
 *
 * The JNI layer (src/jni_bridge.cpp) is built on this ABI; a future
 * non-JVM host can link the same DLL. All strings are UTF-8. Returned
 * char* are heap-allocated and must be released with loma_free().
 * Nothing here logs URLs, header values or tokens; the engines already
 * guarantee that (header names only, signed-URL queries stripped).
 */
#pragma once

#ifdef __cplusplus
extern "C" {
#endif

#if defined(_WIN32) && defined(LOMA_BACKEND_BUILD_DLL)
#define LOMA_API __declspec(dllexport)
#elif defined(_WIN32)
#define LOMA_API __declspec(dllimport)
#else
#define LOMA_API
#endif

/* --- Embedded Python -------------------------------------------------- */

/* Initialize CPython once per process.
 * python_home: bundled CPython tree (python312.zip, Lib/site-packages).
 * module_paths_newline_separated: extra sys.path entries, one per line;
 * the first must contain the shared `ytdlp` package.
 * Returns "" on success or "stage: message" (caller frees). */
LOMA_API char* loma_python_init(const char* python_home_utf8,
                                const char* module_paths_utf8);

/* Blocking: enqueue on the proper lane and wait for the JSON result.
 * Exactly ytdlp.main.request_json(action, payload_json) output. */
LOMA_API char* loma_python_request(const char* action_utf8,
                                   const char* payload_json_utf8);

/* Blocking: ytdlp.main.romanize_json(payload_json) output. */
LOMA_API char* loma_python_romanize(const char* payload_json_utf8);

/* Drop queued playback/lyrics work and async-interrupt running jobs.
 * Catalog searches are deliberately untouched. */
LOMA_API void loma_python_cancel_current(void);

/* Process-exit only; never call on UI reload. */
LOMA_API void loma_python_shutdown(void);

/* --- PlayerEngine ----------------------------------------------------- */

typedef void (*loma_status_callback)(const char* status_json_utf8);
typedef void (*loma_media_button_callback)(const char* button_json_utf8);

/* Callbacks fire on MediaPlayer threads; they must be thread-safe and
 * must not block. Pass NULL to clear. */
LOMA_API void loma_player_set_callbacks(loma_status_callback on_status,
                                        loma_media_button_callback on_button);

/* Blocking until MediaOpened/MediaFailed (native 15-30 s guard).
 * request_json: {uri, headers{}, mediaType, mimeType, protocol, ext,
 * shouldPlay, positionMs, volume, rate, muted, generation, title,
 * artist, album, artworkUrl}. Returns status JSON (caller frees). */
LOMA_API char* loma_player_load(const char* request_json_utf8);

LOMA_API char* loma_player_play(void);
LOMA_API char* loma_player_pause(void);
LOMA_API char* loma_player_stop(void);
LOMA_API char* loma_player_unload(void);
LOMA_API char* loma_player_seek_to(double position_ms);
LOMA_API char* loma_player_set_rate(double rate);
LOMA_API char* loma_player_set_volume(double volume);
LOMA_API char* loma_player_set_muted(int muted);
LOMA_API char* loma_player_set_metadata(const char* metadata_json_utf8);
LOMA_API char* loma_player_status(void);

/* --- Video surface (Windows.UI.Composition, no Windows App SDK) ------- */

/* Attach a child HWND under parent_hwnd (the AWT Canvas HWND from JAWT)
 * hosting a DesktopWindowTarget whose brush is the PlayerEngine
 * MediaPlayer's GetSurface() output: real videoclip pixels from the same
 * single player that plays audio. One surface at a time; attaching again
 * replaces it. Returns 1 once composition is up, 0 on failure (audio is
 * unaffected; the host paints its fallback). Heavyweight airspace rules
 * apply: nothing in the Skia layer may overlap the surface rectangle. */
LOMA_API int loma_video_surface_attach(void* parent_hwnd, int width,
                                       int height);
LOMA_API void loma_video_surface_resize(int width, int height);
LOMA_API void loma_video_surface_set_visible(int visible);
/* Re-bind the brush after a load/source change or MediaOpened. */
LOMA_API void loma_video_surface_refresh(void);
LOMA_API void loma_video_surface_detach(void);
/* {"attached","visible","width","height","errorCode"} (caller frees). */
LOMA_API char* loma_video_surface_status(void);

/* --- Memory ----------------------------------------------------------- */

LOMA_API void loma_free(char* ptr);

#ifdef __cplusplus
}  /* extern "C" */
#endif
