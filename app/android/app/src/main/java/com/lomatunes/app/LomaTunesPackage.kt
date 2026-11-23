package com.lomatunes.app

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

/**
 * LomaTunesPackage - Registra todos os módulos nativos customizados
 * para o React Native.
 */
class LomaTunesPackage : ReactPackage {

    override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> {
        return buildList {
            add(RemoteControlModule(reactContext))
            add(YtDlpModule(reactContext))
            if (LomaKiosk.enabled) add(LomaKioskWifiModule(reactContext))
            else add(LomaTunesBoxModule(reactContext))
        }
    }

    override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> {
        return emptyList()
    }
}
