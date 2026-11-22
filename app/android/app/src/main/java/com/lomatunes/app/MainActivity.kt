package com.lomatunes.app

import android.os.Build
import android.os.Bundle
import android.view.KeyEvent
import android.widget.EditText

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

  override fun onPostResume() {
    super.onPostResume()
    LomaKiosk.enter(this)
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
   * Intercepta a sequência completa de KeyEvents em um único ponto.
   *
   * Capturar em dispatchKeyEvent evita que o mesmo DOWN seja processado uma
   * vez por dispatch e outra vez por onKeyDown/onKeyUp. O módulo nativo faz a
   * distinção entre pressão inicial, repetição e liberação.
   */
  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    if (currentFocus is EditText && (event.isPrintingKey || event.keyCode == KeyEvent.KEYCODE_ENTER ||
        event.keyCode == KeyEvent.KEYCODE_NUMPAD_ENTER)) {
      return super.dispatchKeyEvent(event)
    }
    val remoteControlModule = RemoteControlModule.instance
    if (remoteControlModule != null && remoteControlModule.handleKeyEvent(event)) {
      return true
    }
    return super.dispatchKeyEvent(event)
  }

  /**
   * Align the back button behavior with Android S
   * where moving root activities to background instead of finishing activities.
   * @see <a href="https://developer.android.com/reference/android/app/Activity#onBackPressed()">onBackPressed</a>
   */
  override fun invokeDefaultOnBackPressed() {
      if (isTaskRoot && LomaKiosk.locked(this)) return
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
