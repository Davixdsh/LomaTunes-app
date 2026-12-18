// JNI bridge: Kotlin (Compose Desktop JVM) -> C ABI -> existing
// EmbeddedPython / PlayerEngine. Strings cross as UTF-8 byte arrays:
// JNI's modified UTF-8 (GetStringUTFChars/NewStringUTF) would mangle
// supplementary characters in queries, titles and lyrics.
#include <jni.h>
#include <jawt.h>
#include <jawt_md.h>

#include <cstring>
#include <string>

#include "lomatunes_backend.h"

namespace {

JavaVM* g_vm = nullptr;
jclass g_player_jni_class = nullptr;  // GlobalRef, set on register
jmethodID g_dispatch_status = nullptr;
jmethodID g_dispatch_button = nullptr;

std::string FromBytes(JNIEnv* env, jbyteArray array) {
  if (!array) return {};
  const jsize length = env->GetArrayLength(array);
  std::string out(static_cast<size_t>(length), '\0');
  if (length > 0) {
    env->GetByteArrayRegion(array, 0, length,
                            reinterpret_cast<jbyte*>(out.data()));
  }
  return out;
}

jbyteArray ToBytes(JNIEnv* env, char* owned) {
  const std::string text = owned ? owned : "";
  loma_free(owned);
  jbyteArray out = env->NewByteArray(static_cast<jsize>(text.size()));
  if (out && !text.empty()) {
    env->SetByteArrayRegion(out, 0, static_cast<jsize>(text.size()),
                            reinterpret_cast<const jbyte*>(text.data()));
  }
  return out;
}

// Status/button JSON carries no titles or URLs (PlayerEngine guarantee),
// so NewStringUTF is safe here despite modified UTF-8.
void Dispatch(jmethodID method, const char* json) {
  if (!g_vm || !g_player_jni_class || !method || !json) return;
  JNIEnv* env = nullptr;
  bool attached = false;
  if (g_vm->GetEnv(reinterpret_cast<void**>(&env), JNI_VERSION_1_8) !=
      JNI_OK) {
    if (g_vm->AttachCurrentThread(reinterpret_cast<void**>(&env),
                                  nullptr) != JNI_OK) {
      return;
    }
    attached = true;
  }
  if (jstring text = env->NewStringUTF(json)) {
    env->CallStaticVoidMethod(g_player_jni_class, method, text);
    env->DeleteLocalRef(text);
    if (env->ExceptionCheck()) env->ExceptionClear();
  }
  if (attached) g_vm->DetachCurrentThread();
}

// Resolve the Win32 HWND behind an AWT component (the SwingPanel Canvas
// that parents the composition video surface) through JAWT. Returns
// nullptr when the component has no peer yet (not showing); the Kotlin
// side retries on hierarchy/resize events.
void* ComponentHwnd(JNIEnv* env, jobject component) {
  if (!component) return nullptr;
  JAWT awt{};
  awt.version = JAWT_VERSION_1_4;
  if (JAWT_GetAWT(env, &awt) == JNI_FALSE) return nullptr;
  JAWT_DrawingSurface* surface = awt.GetDrawingSurface(env, component);
  if (!surface) return nullptr;
  void* hwnd = nullptr;
  if ((surface->Lock(surface) & JAWT_LOCK_ERROR) == 0) {
    JAWT_DrawingSurfaceInfo* info = surface->GetDrawingSurfaceInfo(surface);
    if (info) {
      auto* win32 = static_cast<JAWT_Win32DrawingSurfaceInfo*>(
          info->platformInfo);
      if (win32) hwnd = win32->hwnd;
      surface->FreeDrawingSurfaceInfo(info);
    }
    surface->Unlock(surface);
  }
  awt.FreeDrawingSurface(surface);
  return hwnd;
}

void OnStatus(const char* json) { Dispatch(g_dispatch_status, json); }
void OnButton(const char* json) { Dispatch(g_dispatch_button, json); }

}  // namespace

extern "C" {

JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM* vm, void*) {
  g_vm = vm;
  return JNI_VERSION_1_8;
}

/* --- com.lomatunes.backend.EmbeddedPythonJni -------------------------- */

JNIEXPORT jbyteArray JNICALL
Java_com_lomatunes_backend_EmbeddedPythonJni_nativeInit(
    JNIEnv* env, jobject, jbyteArray python_home, jbyteArray module_paths) {
  return ToBytes(env, loma_python_init(FromBytes(env, python_home).c_str(),
                                       FromBytes(env, module_paths).c_str()));
}

JNIEXPORT jbyteArray JNICALL
Java_com_lomatunes_backend_EmbeddedPythonJni_nativeRequest(
    JNIEnv* env, jobject, jbyteArray action, jbyteArray payload) {
  return ToBytes(env, loma_python_request(FromBytes(env, action).c_str(),
                                          FromBytes(env, payload).c_str()));
}

JNIEXPORT jbyteArray JNICALL
Java_com_lomatunes_backend_EmbeddedPythonJni_nativeRomanize(
    JNIEnv* env, jobject, jbyteArray payload) {
  return ToBytes(env, loma_python_romanize(FromBytes(env, payload).c_str()));
}

JNIEXPORT void JNICALL
Java_com_lomatunes_backend_EmbeddedPythonJni_nativeCancelCurrent(JNIEnv*,
                                                                 jobject) {
  loma_python_cancel_current();
}

JNIEXPORT void JNICALL
Java_com_lomatunes_backend_EmbeddedPythonJni_nativeShutdown(JNIEnv*,
                                                            jobject) {
  loma_python_shutdown();
}

/* --- com.lomatunes.player.PlayerEngineJni ----------------------------- */

JNIEXPORT void JNICALL
Java_com_lomatunes_player_PlayerEngineJni_nativeRegisterCallbacks(
    JNIEnv* env, jobject thiz) {
  // Capture the class through the instance: FindClass in JNI_OnLoad uses
  // the system class loader and can miss app classes.
  if (!g_player_jni_class) {
    jclass local = env->GetObjectClass(thiz);
    g_player_jni_class =
        static_cast<jclass>(env->NewGlobalRef(local));
    env->DeleteLocalRef(local);
    g_dispatch_status = env->GetStaticMethodID(
        g_player_jni_class, "dispatchStatus", "(Ljava/lang/String;)V");
    g_dispatch_button = env->GetStaticMethodID(
        g_player_jni_class, "dispatchMediaButton",
        "(Ljava/lang/String;)V");
  }
  loma_player_set_callbacks(&OnStatus, &OnButton);
}

JNIEXPORT jbyteArray JNICALL
Java_com_lomatunes_player_PlayerEngineJni_nativeLoad(JNIEnv* env, jobject,
                                                     jbyteArray request) {
  return ToBytes(env, loma_player_load(FromBytes(env, request).c_str()));
}

JNIEXPORT jbyteArray JNICALL
Java_com_lomatunes_player_PlayerEngineJni_nativePlay(JNIEnv* env, jobject) {
  return ToBytes(env, loma_player_play());
}

JNIEXPORT jbyteArray JNICALL
Java_com_lomatunes_player_PlayerEngineJni_nativePause(JNIEnv* env, jobject) {
  return ToBytes(env, loma_player_pause());
}

JNIEXPORT jbyteArray JNICALL
Java_com_lomatunes_player_PlayerEngineJni_nativeStop(JNIEnv* env, jobject) {
  return ToBytes(env, loma_player_stop());
}

JNIEXPORT jbyteArray JNICALL
Java_com_lomatunes_player_PlayerEngineJni_nativeUnload(JNIEnv* env, jobject) {
  return ToBytes(env, loma_player_unload());
}

JNIEXPORT jbyteArray JNICALL
Java_com_lomatunes_player_PlayerEngineJni_nativeSeekTo(JNIEnv* env, jobject,
                                                       jdouble position_ms) {
  return ToBytes(env, loma_player_seek_to(position_ms));
}

JNIEXPORT jbyteArray JNICALL
Java_com_lomatunes_player_PlayerEngineJni_nativeSetRate(JNIEnv* env, jobject,
                                                        jdouble rate) {
  return ToBytes(env, loma_player_set_rate(rate));
}

JNIEXPORT jbyteArray JNICALL
Java_com_lomatunes_player_PlayerEngineJni_nativeSetVolume(JNIEnv* env,
                                                          jobject,
                                                          jdouble volume) {
  return ToBytes(env, loma_player_set_volume(volume));
}

JNIEXPORT jbyteArray JNICALL
Java_com_lomatunes_player_PlayerEngineJni_nativeSetMuted(JNIEnv* env, jobject,
                                                         jboolean muted) {
  return ToBytes(env, loma_player_set_muted(muted ? 1 : 0));
}

JNIEXPORT jbyteArray JNICALL
Java_com_lomatunes_player_PlayerEngineJni_nativeSetMetadata(
    JNIEnv* env, jobject, jbyteArray metadata) {
  return ToBytes(env, loma_player_set_metadata(FromBytes(env, metadata).c_str()));
}

JNIEXPORT jbyteArray JNICALL
Java_com_lomatunes_player_PlayerEngineJni_nativeStatus(JNIEnv* env, jobject) {
  return ToBytes(env, loma_player_status());
}

/* --- Video surface: PlayerEngineJni surface controls ------------------ */

JNIEXPORT jboolean JNICALL
Java_com_lomatunes_player_PlayerEngineJni_nativeAttachVideoSurface(
    JNIEnv* env, jobject, jobject component, jint width, jint height) {
  void* hwnd = ComponentHwnd(env, component);
  if (!hwnd) return JNI_FALSE;
  return loma_video_surface_attach(hwnd, width, height) ? JNI_TRUE
                                                         : JNI_FALSE;
}

JNIEXPORT void JNICALL
Java_com_lomatunes_player_PlayerEngineJni_nativeResizeVideoSurface(
    JNIEnv*, jobject, jint width, jint height) {
  loma_video_surface_resize(width, height);
}

JNIEXPORT void JNICALL
Java_com_lomatunes_player_PlayerEngineJni_nativeSetVideoSurfaceVisible(
    JNIEnv*, jobject, jboolean visible) {
  loma_video_surface_set_visible(visible ? 1 : 0);
}

JNIEXPORT void JNICALL
Java_com_lomatunes_player_PlayerEngineJni_nativeRefreshVideoSurface(
    JNIEnv*, jobject) {
  loma_video_surface_refresh();
}

JNIEXPORT void JNICALL
Java_com_lomatunes_player_PlayerEngineJni_nativeDetachVideoSurface(
    JNIEnv*, jobject) {
  loma_video_surface_detach();
}

JNIEXPORT jbyteArray JNICALL
Java_com_lomatunes_player_PlayerEngineJni_nativeVideoSurfaceStatus(
    JNIEnv* env, jobject) {
  return ToBytes(env, loma_video_surface_status());
}

}  // extern "C"
