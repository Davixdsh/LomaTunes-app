package com.lomatunes.app

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

/**
 * LomaTunesPackage - Registers all custom native modules
 * for React Native.
 */
class LomaTunesPackage : ReactPackage {

    override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> {
        return buildList {
            add(RemoteControlModule(reactContext))
            add(YtDlpModule(reactContext))
            add(LomaTunesBoxModule(reactContext))
            add(LomaAudioEngineModule(reactContext))
            add(LomaFloatingMiniPlayerModule(reactContext))
            add(LomaApkUpdateModule(reactContext))
            if (LomaKiosk.enabled) add(LomaKioskWifiModule(reactContext))
        }
    }

    override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> {
        return emptyList()
    }
}
