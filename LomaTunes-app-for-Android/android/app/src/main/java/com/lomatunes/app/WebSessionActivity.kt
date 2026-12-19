package com.lomatunes.app

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.net.http.SslError
import android.os.Bundle
import android.view.KeyEvent
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import com.chaquo.python.Python
import com.chaquo.python.android.AndroidPlatform
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.WritableMap
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * Optional YouTube Music web-session login in a dedicated screen.
 *
 * Transparency by construction: native top bar explains this is
 * Google's official page, navigation is restricted to Google/YouTube
 * hosts, the User-Agent is the system default (no disguise), there
 * is no JavaScript interface, and cookies are read only here via
 * CookieManager and handed straight to Python's native-only entry
 * point. Values never reach JavaScript or logs. WebView storage is
 * cleared before and after capture; the stored session is encrypted
 * with a per-profile AndroidKeyStore key (WebSessionCrypto) and
 * stays on this device only.
 *
 * TV note: typing with a D-pad is poor UX; this is optional and not
 * guaranteed there. The official code login remains available.
 */
class WebSessionActivity : Activity() {
    companion object {
        @Volatile var pendingPromise: Promise? = null
        const val EXTRA_PROFILE_ID = "profileId"
        private val ALLOWED_HOSTS = setOf(
            "accounts.google.com", "myaccount.google.com",
            "consent.google.com", "www.google.com",
            "accounts.youtube.com", "music.youtube.com",
            "www.youtube.com", "youtube.com"
        )
    }

    private val executor = Executors.newSingleThreadExecutor()
    private lateinit var webView: WebView
    private lateinit var statusText: TextView
    private lateinit var concludeButton: Button
    private var profileId: String = "principal"
    private var beginOk = false
    private var generation: Int = -1
    private var confirming = false
    private var committed = false
    private var candidateJson: String = ""
    private var detectedName: String = ""
    private var finished = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // A missing/broken system WebView provider must become a
        // visible error on the login screen, never an app crash.
        try {
            createLoginScreen()
        } catch (_: Exception) {
            finishWith(errorMap(
                "WEBVIEW_UNAVAILABLE",
                "O componente WebView do aparelho não está disponível. " +
                    "O resto do aplicativo continua funcionando."
            ))
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createLoginScreen() {
        profileId = intent.getStringExtra(EXTRA_PROFILE_ID) ?: "principal"

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#121212"))
        }
        val title = TextView(this).apply {
            text = "Página oficial do Google/YouTube Music dentro do LomaTunes"
            setTextColor(Color.WHITE)
            textSize = 18f
            setPadding(32, 24, 32, 8)
        }
        val transparency = TextView(this).apply {
            text = "Sua senha e a verificação em duas etapas são digitadas só " +
                "nesta página do Google. Ao concluir, o LomaTunes guarda a " +
                "sessão web completa cifrada só neste aparelho e perfil, " +
                "para a tela inicial e a fila. Todos os dados da sessão " +
                "ficam no próprio dispositivo e não vão para nenhum outro lugar."
            setTextColor(Color.parseColor("#e8e8e8"))
            setPadding(32, 0, 32, 8)
        }
        statusText = TextView(this).apply {
            text = "Abrindo a página oficial do Google…"
            setTextColor(Color.parseColor("#b3b3b3"))
            setPadding(32, 0, 32, 8)
        }
        val buttons = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(24, 0, 24, 12)
        }
        val backButton = Button(this).apply {
            text = "Voltar"
            isFocusable = true
            setOnClickListener { if (webView.canGoBack()) webView.goBack() }
        }
        concludeButton = Button(this).apply {
            text = "Concluir e confirmar conta"
            isFocusable = true
            setOnClickListener {
                when {
                    !beginOk -> statusText.text = "Aguarde a tela ficar pronta…"
                    confirming -> commit()
                    else -> captureAndValidate()
                }
            }
        }
        val cancelButton = Button(this).apply {
            text = "Cancelar"
            isFocusable = true
            setOnClickListener { cancel() }
        }
        buttons.addView(backButton)
        buttons.addView(concludeButton)
        buttons.addView(cancelButton)

        webView = WebView(this)
        webView.layoutParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f
        )
        with(webView.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            // Default User-Agent: no disguise.
        }
        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(webView, true)
        clearWebStorage()
        webView.webChromeClient = WebChromeClient()
        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView?, request: WebResourceRequest?
            ): Boolean {
                val url = request?.url ?: return true
                if (!allowed(url)) {
                    statusText.text = "Esta página foi bloqueada: o login só " +
                        "navega em páginas do Google/YouTube."
                    return true
                }
                return false
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                if (beginOk && !confirming) {
                    statusText.text = "Entre na sua conta e escolha o canal, " +
                        "se o Google pedir. Quando o YouTube Music abrir, " +
                        "toque em \"Concluir e confirmar conta\"."
                }
            }

            override fun onReceivedSslError(
                view: WebView?, handler: SslErrorHandler?, error: SslError?
            ) {
                handler?.cancel()
                statusText.text = "Erro de segurança na página. Nada foi guardado."
            }
        }
        webView.setDownloadListener { _, _, _, _, _ ->
            statusText.text = "Downloads são bloqueados nesta tela de login."
        }

        root.addView(title)
        root.addView(transparency)
        root.addView(statusText)
        root.addView(buttons)
        root.addView(webView)
        setContentView(root)

        nativeCall(
            "youtube_web_session_begin",
            JSONObject().put("profileId", profileId).toString()
        ) { result ->
            if (result.optBoolean("success")) {
                generation = result.optInt("generation", -1)
                beginOk = true
            } else {
                finishWith(errorMap(
                    "WEB_SESSION_ERROR",
                    "Não foi possível preparar o login web neste perfil."
                ))
            }
        }
        webView.loadUrl(
            "https://accounts.google.com/ServiceLogin?service=youtube" +
                "&continue=https%3A%2F%2Fmusic.youtube.com%2F"
        )
    }

    private fun allowed(uri: Uri): Boolean =
        uri.scheme == "https" && ALLOWED_HOSTS.contains(uri.host)

    private fun clearWebStorage() {
        try {
            CookieManager.getInstance().removeAllCookies(null)
            CookieManager.getInstance().flush()
            WebStorage.getInstance().deleteAllData()
            webView.clearCache(true)
            webView.clearHistory()
            webView.clearFormData()
        } catch (_: Exception) {
        }
    }

    private fun nativeCall(
        action: String, payloadJson: String, done: (JSONObject) -> Unit
    ) {
        executor.submit {
            val result = try {
                synchronized(Python::class.java) {
                    if (!Python.isStarted()) {
                        Python.start(AndroidPlatform(applicationContext))
                    }
                }
                val raw = Python.getInstance().getModule("ytdlp.main")
                    .callAttr("native_request_json", action, payloadJson)
                    .toString()
                JSONObject(raw)
            } catch (_: Exception) {
                JSONObject().put("success", false)
                    .put("code", "WEB_SESSION_ERROR")
            }
            runOnUiThread { if (!finished) done(result) }
        }
    }

    private fun captureAndValidate() {
        // Android's public CookieManager returns name=value pairs
        // only (no domain/path/expiry attributes); domain is inferred
        // from the queried host, path is "/". Python re-validates
        // hosts and requires the session cookie before storing.
        val queries = listOf(
            "https://music.youtube.com" to ".youtube.com",
            "https://www.youtube.com" to ".youtube.com",
            "https://accounts.youtube.com" to ".youtube.com",
            "https://accounts.google.com" to ".google.com",
            "https://www.google.com" to ".google.com"
        )
        val seen = mutableSetOf<String>()
        val cookies = JSONArray()
        val manager = CookieManager.getInstance()
        for ((url, domain) in queries) {
            val header = manager.getCookie(url) ?: continue
            for (pair in header.split(";")) {
                val trimmed = pair.trim()
                val equals = trimmed.indexOf('=')
                if (equals <= 0) continue
                val name = trimmed.substring(0, equals).trim()
                val value = trimmed.substring(equals + 1).trim()
                if (value.isEmpty()) continue
                if (!seen.add("$name|$domain")) continue
                cookies.put(
                    JSONObject()
                        .put("name", name)
                        .put("value", value)
                        .put("domain", domain)
                        .put("path", "/")
                        .put("secure", true)
                        .put("httpOnly", true)
                )
            }
        }
        candidateJson = JSONObject()
            .put("profileId", profileId)
            .put("generation", generation)
            .put("cookies", cookies)
            .toString()
        statusText.text = "Conferindo a conta detectada…"
        nativeCall("youtube_web_session_validate", candidateJson) { result ->
            if (result.optBoolean("success")) {
                confirming = true
                detectedName = result.optString("accountName")
                val shown = detectedName.ifEmpty { "conta do YouTube" }
                statusText.text = "Conta detectada: $shown. Confirmar guardar " +
                    "a sessão cifrada só neste aparelho e perfil? Todos os " +
                    "dados da sessão ficam no próprio dispositivo e não vão " +
                    "para nenhum outro lugar."
                concludeButton.text = "Confirmar e guardar neste aparelho"
            } else {
                statusText.text = result.optString("error").ifEmpty {
                    "Não detectei login concluído. Entre na conta, abra o " +
                        "YouTube Music e tente concluir de novo."
                }
            }
        }
    }

    private fun commit() {
        statusText.text = "Guardando a sessão cifrada neste aparelho…"
        val payload = try {
            JSONObject(candidateJson).apply {
                if (detectedName.isNotEmpty()) put("expectedName", detectedName)
            }.toString()
        } catch (_: Exception) {
            candidateJson
        }
        nativeCall("youtube_web_session_commit", payload) { result ->
            if (result.optBoolean("success")) {
                committed = true
                finishWith(jsonToWritable(result))
            } else {
                confirming = false
                concludeButton.text = "Concluir e confirmar conta"
                statusText.text = result.optString("error").ifEmpty {
                    "Não foi possível guardar a sessão. Tente de novo."
                }
            }
        }
    }

    private fun cancel() {
        finishWith(errorMap(
            "WEB_SESSION_CANCELLED",
            "Login web cancelado. Nada foi guardado."
        ))
    }

    private fun errorMap(code: String, message: String): WritableMap =
        Arguments.createMap().apply {
            putBoolean("success", false)
            putString("code", code)
            putString("error", message)
        }

    private fun jsonToWritable(json: JSONObject): WritableMap {
        // Sanitized account status only; Python never returns cookie
        // values, and JS allowlists fields again.
        val map = Arguments.createMap()
        val keys = json.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            when (val value = json.get(key)) {
                is Boolean -> map.putBoolean(key, value)
                is Int -> map.putInt(key, value)
                is Double -> map.putDouble(key, value)
                is String -> map.putString(key, value)
                is JSONObject -> map.putMap(key, jsonToWritable(value))
                else -> map.putString(key, value.toString())
            }
        }
        return map
    }

    private fun finishWith(result: WritableMap) {
        if (finished) return
        finished = true
        candidateJson = ""
        if (!committed) {
            nativeCall("youtube_web_session_cancel", "{}") {}
        }
        clearWebStorage()
        val promise = pendingPromise
        pendingPromise = null
        promise?.resolve(result)
        finish()
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            if (::webView.isInitialized && webView.canGoBack()) {
                webView.goBack()
            } else {
                cancel()
            }
            return true
        }
        return super.onKeyDown(keyCode, event)
    }

    override fun onDestroy() {
        if (!finished) {
            finished = true
            candidateJson = ""
            clearWebStorage()
            val promise = pendingPromise
            pendingPromise = null
            promise?.resolve(errorMap(
                "WEB_SESSION_CANCELLED",
                "Login web cancelado. Nada foi guardado."
            ))
        }
        executor.shutdownNow()
        super.onDestroy()
    }
}
