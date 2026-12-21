package cz.familyshield.agent

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.webkit.JavascriptInterface
import android.net.Uri
import android.os.Bundle
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewAssetLoader
import java.io.IOException

/**
 * Hosts the FamilyShield player (bundled web app) in a WebView. The page is served from the app's own
 * assets under https://appassets.androidplatform.net, which is a secure context (WebCrypto for the PIN works)
 * and needs no external hosting. Top-level navigation away from the player is blocked.
 * NOT verified on a device: YouTube IFrame embedding from this origin (player errors 150/153 are possible).
 */
class PlayerActivity : Activity() {
    companion object {
        const val ORIGIN = "https://appassets.androidplatform.net"
        fun mime(path: String) = when (path.substringAfterLast('.', "")) {
            "html" -> "text/html"; "js" -> "application/javascript"; "css" -> "text/css"
            "wasm" -> "application/wasm"; "json" -> "application/json"; else -> "application/octet-stream"
        }
    }

    private class PlayerHandler(private val ctx: Context) : WebViewAssetLoader.PathHandler {
        override fun handle(path: String): WebResourceResponse? {
            val name = path.ifEmpty { "index.html" }
            if (name.contains("..")) return null
            return try { WebResourceResponse(mime(name), "utf-8", ctx.assets.open("player/$name")) } catch (_: IOException) { null }
        }
    }

    private lateinit var web: WebView

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(b: Bundle?) {
        super.onCreate(b)
        val loader = WebViewAssetLoader.Builder().setDomain("appassets.androidplatform.net")
            .addPathHandler("/player/", PlayerHandler(this)).build()
        web = WebView(this)
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true            // rules cache, PIN hash, Hub pairing live here
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            // Hub on the home LAN is plain http (prototype); the page itself is only our bundled code.
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        }
        WebView.setWebContentsDebuggingEnabled(false)
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(v: WebView, r: WebResourceRequest): WebResourceResponse? = loader.shouldInterceptRequest(r.url)
            override fun shouldOverrideUrlLoading(v: WebView, r: WebResourceRequest): Boolean = !r.url.toString().startsWith("$ORIGIN/player/")
        }
        // Only our own bundled pages can reach this (navigation is locked to the origin above).
        web.addJavascriptInterface(object { @JavascriptInterface fun openProtection() { runOnUiThread { startActivity(Intent(this@PlayerActivity, MainActivity::class.java)) } } }, "FsApp")
        setContentView(web)
        if (b == null) web.loadUrl("$ORIGIN/player/index.html")
        else web.restoreState(b)
    }

    override fun onSaveInstanceState(o: Bundle) { super.onSaveInstanceState(o); web.saveState(o) }
    @Deprecated("prototype") override fun onBackPressed() { if (web.canGoBack()) web.goBack() else super.onBackPressed() }
    override fun onDestroy() { web.destroy(); super.onDestroy() }
}
