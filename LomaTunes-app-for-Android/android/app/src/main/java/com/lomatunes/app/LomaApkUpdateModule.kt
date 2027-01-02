package com.lomatunes.app

import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors

/**
 * LomaApkUpdateModule - Android "Verificar atualizações"
 * (Davi 2027-01-01). The JS side decides from the fixed GitHub
 * manifest; this module only does what JS cannot: read the
 * installed version/variant, download the APK, verify its
 * SHA-256 and size, and open the system installer over the
 * current app (same signature, data kept). The download URL is
 * re-validated here against the one fixed location, so even a
 * compromised JS bundle cannot point the installer elsewhere.
 */
class LomaApkUpdateModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    companion object {
        const val MODULE_NAME = "LomaApkUpdate"
        const val EVENT_PROGRESS = "apkUpdateProgress"
        private const val UPDATE_BASE =
            "https://raw.githubusercontent.com/Davixdsh/LomaTunes-app/apkupdate/"
        private const val MAX_APK_BYTES = 256L * 1024 * 1024
    }

    private val executor = Executors.newSingleThreadExecutor()

    override fun getName(): String = MODULE_NAME

    // NativeEventEmitter contract on Android.
    @ReactMethod fun addListener(eventName: String) {}
    @ReactMethod fun removeListeners(count: Int) {}

    @ReactMethod
    fun getInstalledInfo(promise: Promise) {
        try {
            val context = reactApplicationContext
            val info = context.packageManager
                .getPackageInfo(context.packageName, 0)
            val versionCode = if (Build.VERSION.SDK_INT >= 28) {
                info.longVersionCode
            } else {
                @Suppress("DEPRECATION") info.versionCode.toLong()
            }
            val map = Arguments.createMap()
            map.putString("versionName", info.versionName ?: "")
            map.putDouble("versionCode", versionCode.toDouble())
            map.putBoolean(
                "testing", BuildConfig.LOMA_AUDIO_ENGINE_TESTING)
            map.putBoolean("canInstall", canInstall())
            promise.resolve(map)
        } catch (e: Exception) {
            promise.reject(
                "apk-update-info",
                "Não consegui ler a versão instalada: ${e.message}", e)
        }
    }

    private fun canInstall(): Boolean {
        if (Build.VERSION.SDK_INT < 26) return true
        return reactApplicationContext.packageManager
            .canRequestPackageInstalls()
    }

    @ReactMethod
    fun canInstallPackages(promise: Promise) {
        promise.resolve(canInstall())
    }

    @ReactMethod
    fun openInstallPermissionSettings(promise: Promise) {
        try {
            val context = reactApplicationContext
            val intent = if (Build.VERSION.SDK_INT >= 26) {
                Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + context.packageName))
            } else {
                Intent(Settings.ACTION_SECURITY_SETTINGS)
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
            promise.resolve(true)
        } catch (e: Exception) {
            promise.reject(
                "apk-update-permission",
                "Não consegui abrir a configuração de permissão: "
                    + e.message, e)
        }
    }

    @ReactMethod
    fun downloadAndInstall(
        url: String,
        fileName: String,
        sha256: String,
        size: Double,
        promise: Promise
    ) {
        executor.execute {
            try {
                val result = downloadAndInstallBlocking(
                    url, fileName, sha256, size.toLong())
                val map = Arguments.createMap()
                map.putBoolean("reused", result)
                promise.resolve(map)
            } catch (e: Exception) {
                promise.reject(
                    "apk-update-download",
                    e.message ?: "Falha ao baixar a atualização.", e)
            }
        }
    }

    /** Returns true when an already-downloaded APK was reused. */
    private fun downloadAndInstallBlocking(
        url: String,
        fileName: String,
        sha256: String,
        size: Long
    ): Boolean {
        require(url == UPDATE_BASE + fileName) {
            "Endereço de atualização recusado."
        }
        require(
            fileName.matches(
                Regex("LomaTunes-v\\d+\\.\\d+\\.\\d+(-Testing)?\\.apk"))) {
            "Nome do arquivo de atualização recusado."
        }
        require(sha256.matches(Regex("[0-9a-f]{64}"))) {
            "Hash da atualização inválido."
        }
        require(size in 1..MAX_APK_BYTES) {
            "Tamanho da atualização inválido."
        }

        val dir = File(reactApplicationContext.cacheDir, "apk-updates")
        if (!dir.exists()) dir.mkdirs()
        val target = File(dir, fileName)

        // A previous attempt (e.g. before granting the install
        // permission) is reused only after size + hash recheck.
        var reused = target.isFile && target.length() == size
            && sha256Of(target) == sha256
        if (!reused) {
            download(url, File(dir, "$fileName.part"), size)
            val part = File(dir, "$fileName.part")
            if (part.length() != size || sha256Of(part) != sha256) {
                part.delete()
                throw IllegalStateException(
                    "O download não confere com o esperado "
                        + "(tamanho ou hash). Nada foi instalado; "
                        + "tente de novo.")
            }
            if (target.exists()) target.delete()
            if (!part.renameTo(target)) {
                throw IllegalStateException(
                    "Não consegui guardar o APK baixado.")
            }
            reused = false
        }

        openInstaller(target)
        return reused
    }

    private fun download(url: String, part: File, size: Long) {
        val connection = URL(url).openConnection() as HttpURLConnection
        connection.connectTimeout = 30_000
        connection.readTimeout = 60_000
        connection.instanceFollowRedirects = true
        try {
            val status = connection.responseCode
            if (status != HttpURLConnection.HTTP_OK) {
                throw IllegalStateException(
                    "O servidor de atualizações respondeu $status "
                        + "ao baixar o APK.")
            }
            connection.inputStream.use { input ->
                part.outputStream().use { output ->
                    val buffer = ByteArray(64 * 1024)
                    var downloaded = 0L
                    var lastReported = 0L
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        downloaded += read
                        if (downloaded > MAX_APK_BYTES) {
                            throw IllegalStateException(
                                "O download passou do tamanho "
                                    + "esperado e foi interrompido.")
                        }
                        output.write(buffer, 0, read)
                        if (downloaded - lastReported >= 256 * 1024
                            || downloaded == size) {
                            lastReported = downloaded
                            emitProgress(downloaded, size)
                        }
                    }
                }
            }
        } finally {
            connection.disconnect()
        }
    }

    private fun emitProgress(downloaded: Long, total: Long) {
        // Progress is cosmetic: never let it break the download.
        try {
            val map = Arguments.createMap()
            map.putDouble("downloaded", downloaded.toDouble())
            map.putDouble("total", total.toDouble())
            reactApplicationContext
                .getJSModule(
                    DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit(EVENT_PROGRESS, map)
        } catch (_: Exception) {
        }
    }

    private fun sha256Of(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                digest.update(buffer, 0, read)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private fun openInstaller(apk: File) {
        val context = reactApplicationContext
        val uri = FileProvider.getUriForFile(
            context, context.packageName + ".fileprovider", apk)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(
                Intent.FLAG_GRANT_READ_URI_PERMISSION
                    or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        try {
            context.startActivity(intent)
        } catch (e: Exception) {
            throw IllegalStateException(
                "O APK baixou e conferiu, mas o instalador do "
                    + "Android não abriu: ${e.message}")
        }
    }
}
