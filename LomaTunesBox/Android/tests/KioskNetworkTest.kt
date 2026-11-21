package com.lomatunes.app

private fun invalid(name: String, key: String, protocol: String) {
    check(runCatching { LomaKioskNetwork.parse(name, key, protocol) }.exceptionOrNull() is IllegalArgumentException)
}

fun main() {
    val network = LomaKioskNetwork.parse("Rede João", "senha123", "wpa2")
    check(network.quotedSsid == "\"Rede João\"")
    check(network.hexSsid == "52656465204a6fc3a36f")
    check(network.key == "\"senha123\"")
    check(network.security == LomaNetworkSecurity.WPA2)
    val raw = "ab".repeat(32)
    check(LomaKioskNetwork.parse("Rede", raw, "wpa2").key == raw)
    check(LomaKioskNetwork.parse("Rede", "senha123", "wpa3").security == LomaNetworkSecurity.WPA3)
    check(LomaKioskNetwork.parse("Rede \"Sala\"", "", "open").quotedSsid == "\"Rede \\\"Sala\\\"\"")
    check(LomaKioskNetwork.parse("Rede", "", "open").key == null)
    check(LomaKioskNetwork.parse("á".repeat(16), "", "open").hexSsid.length == 64)
    invalid("á".repeat(17), "", "open")
    invalid("", "", "open")
    invalid("rede\nfora", "", "open")
    invalid("Rede", "curta", "wpa2")
    invalid("Rede", raw, "wpa3")
    invalid("Rede", "senha123", "open")
    invalid("Rede", "", "wep")
    println("Validação de redes abertas, WPA2 e WPA3, SSID Unicode e entradas inválidas: OK.")
}
