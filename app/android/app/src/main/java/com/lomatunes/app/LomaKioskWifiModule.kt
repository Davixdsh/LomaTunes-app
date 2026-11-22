package com.lomatunes.app

import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.wifi.WifiConfiguration
import android.net.wifi.WifiManager
import android.os.Build
import android.os.SystemClock
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

class LomaKioskWifiModule(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
    private val worker = Executors.newSingleThreadExecutor()

    override fun getName() = "LomaKioskWifi"

    @ReactMethod
    fun status(promise: Promise) {
        try {
            val connectivity = context.getSystemService(ConnectivityManager::class.java)
            val active = connectivity?.activeNetwork
            val caps = active?.let { connectivity.getNetworkCapabilities(it) }
            val wifi = caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
            promise.resolve(Arguments.createMap().apply {
                putBoolean("managed", LomaKiosk.activated(context))
                putBoolean("locked", LomaKiosk.locked(context))
                putBoolean("wifi", wifi)
                putBoolean("internet", wifi && caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true)
                putString("policyError", LomaKiosk.errorMessage())
            })
        } catch (error: RuntimeException) {
            promise.reject("KIOSK_STATUS", "Não foi possível consultar o estado do aparelho.", error)
        }
    }

    @ReactMethod
    fun connect(ssid: String, password: String, security: String, hidden: Boolean, promise: Promise) {
        try {
            val profile = LomaKioskNetwork.parse(ssid, password, security)
            worker.execute {
                try {
                    configureWifi(profile, hidden)
                    promise.resolve(true)
                } catch (error: IllegalStateException) {
                    promise.reject("KIOSK_WIFI", error.message)
                } catch (error: RuntimeException) {
                    promise.reject("KIOSK_WIFI", "O Android não aceitou os dados desta rede.")
                }
            }
        } catch (error: IllegalArgumentException) {
            promise.reject("KIOSK_WIFI", error.message)
        } catch (error: RejectedExecutionException) {
            promise.reject("KIOSK_WIFI", "A configuração de rede foi encerrada.")
        }
    }

    @Suppress("DEPRECATION")
    private fun configureWifi(profile: LomaKioskNetwork, hidden: Boolean) {
        check(LomaKiosk.activated(context) && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            "Ative o modo dedicado antes de configurar o Wi-Fi."
        }
        val wifi = context.applicationContext.getSystemService(WifiManager::class.java)
            ?: error("O Android não encontrou o adaptador Wi-Fi.")
        if (profile.security == LomaNetworkSecurity.WPA3) {
            check(wifi.isWpa3SaeSupported) { "O adaptador deste aparelho não oferece WPA3 pessoal." }
        }
        if (!wifi.isWifiEnabled) {
            check(wifi.setWifiEnabled(true)) { "Não foi possível ligar o Wi-Fi." }
            val deadline = SystemClock.elapsedRealtime() + 8000
            while (!wifi.isWifiEnabled && SystemClock.elapsedRealtime() < deadline) {
                check(!Thread.currentThread().isInterrupted) { "Configuração de rede encerrada." }
                SystemClock.sleep(200)
            }
            check(wifi.isWifiEnabled) { "O Wi-Fi ainda está ligando. Tente novamente." }
        }

        val securityType = when (profile.security) {
            LomaNetworkSecurity.OPEN -> WifiConfiguration.SECURITY_TYPE_OPEN
            LomaNetworkSecurity.WPA2 -> WifiConfiguration.SECURITY_TYPE_PSK
            LomaNetworkSecurity.WPA3 -> WifiConfiguration.SECURITY_TYPE_SAE
        }
        val keyManagement = when (profile.security) {
            LomaNetworkSecurity.OPEN -> WifiConfiguration.KeyMgmt.NONE
            LomaNetworkSecurity.WPA2 -> WifiConfiguration.KeyMgmt.WPA_PSK
            LomaNetworkSecurity.WPA3 -> WifiConfiguration.KeyMgmt.SAE
        }
        val knownNetworks = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            wifi.callerConfiguredNetworks
        } else {
            try { wifi.configuredNetworks.orEmpty() } catch (_: SecurityException) { emptyList() }
        }
        val previous = knownNetworks.firstOrNull {
            (it.SSID == profile.quotedSsid || it.SSID.equals(profile.hexSsid, ignoreCase = true)) &&
                it.allowedKeyManagement.get(keyManagement) && it.wepKeys?.any { key -> key != null } != true
        }
        val config = WifiConfiguration().apply {
            SSID = previous?.SSID ?: profile.hexSsid
            hiddenSSID = hidden
            setSecurityParams(securityType)
            if (profile.key != null) preSharedKey = profile.key
            if (previous != null) networkId = previous.networkId
        }
        val networkId = if (previous == null) wifi.addNetwork(config) else wifi.updateNetwork(config)
        check(networkId >= 0) { "Não foi possível salvar a rede. Confira o nome e o tipo de segurança." }
        check(wifi.enableNetwork(networkId, true)) { "O Android não iniciou a conexão com a rede." }
    }

    override fun invalidate() {
        worker.shutdownNow()
        super.invalidate()
    }
}
