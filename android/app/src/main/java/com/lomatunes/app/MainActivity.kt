package com.lomatunes.app

import android.os.Build
import android.os.Bundle
import android.view.KeyEvent

import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint.fabricEnabled
import com.facebook.react.defaults.DefaultReactActivityDelegate

import expo.modules.ReactActivityDelegateWrapper

class MainActivity : ReactActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    // Set the theme to AppTheme BEFORE onCreate to support
    // coloring the background, status bar, and navigation bar.
    // This is required for expo-splash-screen.
    setTheme(R.style.AppTheme);
    super.onCreate(null)
  }

  /**
   * Returns the name of the main component registered from JavaScript. This is used to schedule
   * rendering of the component.
   */
  override fun getMainComponentName(): String = "main"

  /**
   * Returns the instance of the [ReactActivityDelegate]. We use [DefaultReactActivityDelegate]
   * which allows you to enable New Architecture with a single boolean flags [fabricEnabled]
   */
  override fun createReactActivityDelegate(): ReactActivityDelegate {
    return ReactActivityDelegateWrapper(
          this,
          BuildConfig.IS_NEW_ARCHITECTURE_ENABLED,
          object : DefaultReactActivityDelegate(
              this,
              mainComponentName,
              fabricEnabled
          ){})
  }

  /**
   * Intercepta KeyEvents do sistema e encaminha para o RemoteControlModule.
   * Isso permite que controles remotos Bluetooth sejam capturados.
   *
   * Fluxo:
   * KeyEvent (Android) → RemoteControlModule → JS (RemoteControlManager)
   */

  /**
   * Intercepta KeyEvents do sistema e encaminha para o RemoteControlModule.
   * Isso permite que controles remotos Bluetooth sejam capturados.
   *
   * Fluxo:
   * KeyEvent (Android) → RemoteControlModule → JS (RemoteControlManager)
   */
  override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
    if (event == null) return super.onKeyDown(keyCode, event)
    val remoteControlModule = RemoteControlModule.instance
    if (remoteControlModule != null && remoteControlModule.handleKeyEvent(event)) {
      return true
    }
    return super.onKeyDown(keyCode, event)
  }

  override fun onKeyUp(keyCode: Int, event: KeyEvent?): Boolean {
    if (event == null) return super.onKeyUp(keyCode, event)
    val remoteControlModule = RemoteControlModule.instance
    if (remoteControlModule != null && remoteControlModule.handleKeyEvent(event)) {
      return true
    }
    return super.onKeyUp(keyCode, event)
  }

  /**
   * Align the back button behavior with Android S
   * where moving root activities to background instead of finishing activities.
   * @see <a href="https://developer.android.com/reference/android/app/Activity#onBackPressed()">onBackPressed</a>
   */
  override fun invokeDefaultOnBackPressed() {
      if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.R) {
          if (!moveTaskToBack(false)) {
              // For non-root activities, use the default implementation to finish them.
              super.invokeDefaultOnBackPressed()
          }
          return
      }

      // Use the default back button implementation on Android S
      // because it's doing more than [Activity.moveTaskToBack] in fact.
      super.invokeDefaultOnBackPressed()
  }
}
