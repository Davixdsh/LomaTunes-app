package com.lomatunes.app

import java.nio.charset.StandardCharsets

internal enum class LomaNetworkSecurity { OPEN, WPA2, WPA3 }

/** Already-validated values, ready for WifiConfiguration. Does not expose passwords in logs. */
internal class LomaKioskNetwork(
    val quotedSsid: String,
    val hexSsid: String,
    val key: String?,
    val security: LomaNetworkSecurity,
) {
    companion object {
        private val rawKey = Regex("[0-9a-fA-F]{64}")
        private val hexDigits = "0123456789abcdef"

        fun parse(ssid: String, password: String, protocol: String): LomaKioskNetwork {
            val bytes = ssid.toByteArray(StandardCharsets.UTF_8)
            require(ssid.isNotBlank() && bytes.size <= 32 && ssid.none(Char::isISOControl)) {
                "Informe o nome da rede Wi-Fi (até 32 bytes)."
            }
            val security = when (protocol) {
                "open" -> LomaNetworkSecurity.OPEN
                "wpa2" -> LomaNetworkSecurity.WPA2
                "wpa3" -> LomaNetworkSecurity.WPA3
                else -> throw IllegalArgumentException("Tipo de segurança Wi-Fi desconhecido.")
            }
            val key = when {
                security == LomaNetworkSecurity.OPEN -> {
                    require(password.isEmpty()) { "Uma rede aberta não usa senha." }
                    null
                }
                security == LomaNetworkSecurity.WPA2 && rawKey.matches(password) -> password
                else -> {
                    require(password.length in 8..63 && password.all { it in ' '..'~' }) {
                        "Informe uma senha Wi-Fi de 8 a 63 caracteres ASCII."
                    }
                    quote(password)
                }
            }
            val hex = buildString(bytes.size * 2) {
                for (byte in bytes) {
                    val value = byte.toInt() and 255
                    append(hexDigits[value shr 4])
                    append(hexDigits[value and 15])
                }
            }
            return LomaKioskNetwork(quote(ssid), hex, key, security)
        }

        private fun quote(text: String) = "\"" + text.replace("\\", "\\\\").replace("\"", "\\\"") + "\""
    }
}
