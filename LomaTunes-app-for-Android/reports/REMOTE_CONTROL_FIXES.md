# Remote Control Fixes - LomaTunes

## Problem
The Bluetooth remote control commands did not work correctly.

## Bugs Found and Fixed

### 1. CRITICAL: `sendEvent()` always sent "remoteKeyPressed" (RemoteControlModule.kt)
**Problem:** The `sendEvent()` method ignored the `eventName` parameter and always emitted `"remoteKeyPressed"`, even for key UP events. This caused:
- `remoteKeyReleased` events were never emitted
- All events were processed as DOWN

**Fix:** It now uses `eventName` correctly:
```kotlin
private fun sendEvent(eventName: String, params: WritableMap) {
    reactApplicationContext
        .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
        .emit(eventName, params) // Uses the correct eventName
}
```

### 2. IMPORTANT: `viewRef` was not stored in FocusManager (FocusManager.js)
**Problem:** The `register()` method did not store `options.viewRef`, making `_remeasureElement()` useless.

**Fix:** Added viewRef storage:
```javascript
register(id, options = {}) {
    this._registeredElements.set(id, {
      // ... other fields
      viewRef: options.viewRef || null,  // NEW
    });
}
```

### 3. IMPORTANT: Null pointer exception in MainActivity (MainActivity.kt)
**Problem:** `event!!` caused a crash when event was null.

**Fix:** Proper null check:
```kotlin
override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
    if (event == null) return super.onKeyDown(keyCode, event)
    val remoteControlModule = RemoteControlModule.instance
    if (remoteControlModule != null && remoteControlModule.handleKeyEvent(event)) {
        return true
    }
    return super.onKeyDown(keyCode, event)
}
```

### 4. MODERATE: Volume keys consumed without a handler (RemoteControlModule.kt)
**Problem:** Volume keys were consumed by the native module, but with no handler in JS.

**Fix:** Volume keys are NOT consumed - Android manages them natively:
```kotlin
if (keyCode == KEYCODE_VOLUME_UP || keyCode == KEYCODE_VOLUME_DOWN) {
    return false // Lets Android manage the volume
}
```

### 5. IMPROVEMENT: Handler for the STOP key (RemoteControlProvider.js)
**Fix:** Added a handler for the remote control STOP key:
```javascript
const handleStop = useCallback(() => {
    const controls = getPlayerControls();
    if (controls.togglePlayPause) {
      controls.togglePlayPause();
    }
}, [getPlayerControls]);
```

### 6. CLEANUP: Removed fragile hack (Focusable.js)
**Problem:** Code accessed the private state `FocusManager._registeredElements`.

**Fix:** Removed the hack, since viewRef is now stored correctly in FocusManager.

## Event Flow (Fixed)

```
1. User presses a button on the remote control
2. Android receives KeyEvent
3. MainActivity.onKeyDown() is called
4. RemoteControlModule.handleKeyEvent() processes it
5. sendEvent() emits "remoteKeyPressed" or "remoteKeyReleased"
6. RemoteControlManager.js receives it via NativeEventEmitter
7. Emits normalized events (UP, DOWN, OK, etc.)
8. RemoteControlProvider.js processes it and calls FocusManager or Player
```

## Changed Files

1. `src/native/FocusManager.js` - viewRef storage
2. `android/app/src/main/java/com/lomatunes/app/RemoteControlModule.kt` - sendEvent + volume
3. `android/app/src/main/java/com/lomatunes/app/MainActivity.kt` - Null safety
4. `src/components/RemoteControlProvider.js` - STOP handler
5. `src/components/Focusable.js` - Hack removal
