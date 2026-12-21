package cz.familyshield.agent

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.ConsoleMessage
import android.graphics.Bitmap
import android.os.Message
import android.content.pm.ApplicationInfo
import android.util.Log
import android.app.PictureInPictureParams
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.os.Build
import android.util.Rational
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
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
    private var customView: View? = null
    private var customCb: WebChromeClient.CustomViewCallback? = null
    @Volatile private var playing = false

    private fun canPip() = Build.VERSION.SDK_INT >= 26 && packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)
    private fun enterPip() {
        if (!canPip()) return
        try { enterPictureInPictureMode(PictureInPictureParams.Builder().setAspectRatio(Rational(16, 9)).build()) } catch (_: Exception) { /* not allowed right now */ }
    }
    private val vidRe = Regex("(?:[?&]v=|youtu\\.be/|/shorts/|/embed/)([A-Za-z0-9_-]{11})")
    /** A link to YouTube (e.g. a suggestion tile inside the embedded player) is never opened as a web page:
     *  the video id is handed to the app, which runs it through the FamilyShield policy and plays it in our own player page. */
    private fun openVideoFromUrl(url: String): Boolean {
        val host = Uri.parse(url).host ?: return false
        if (!(host.endsWith("youtube.com") || host == "youtu.be")) return false
        Log.d("FsPlayer", "intercepted YouTube link: $url")
        val id = vidRe.find(url)?.groupValues?.get(1) ?: return true
        runOnUiThread { web.evaluateJavascript("window.__fsOpenVideo && window.__fsOpenVideo('$id')", null) }
        return true
    }
    private fun js(code: String) { web.evaluateJavascript(code, null) }
    private fun hideSystemUi() {
        @Suppress("DEPRECATION")
        window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_FULLSCREEN or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or View.SYSTEM_UI_FLAG_LAYOUT_STABLE
    }
    private fun leaveFullscreen() {
        val v = customView ?: return
        (window.decorView as FrameLayout).removeView(v)
        customView = null; customCb?.onCustomViewHidden(); customCb = null
        web.visibility = View.VISIBLE
        @Suppress("DEPRECATION") run { window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_VISIBLE }
    }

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
            setSupportMultipleWindows(true)     // tiles in the YouTube player open links in a new window; we catch them
        }
        val debuggable = (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
        WebView.setWebContentsDebuggingEnabled(debuggable)   // debug build only: chrome://inspect
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(v: WebView, r: WebResourceRequest): WebResourceResponse? = loader.shouldInterceptRequest(r.url)
            override fun shouldOverrideUrlLoading(v: WebView, r: WebResourceRequest): Boolean {
                val u = r.url.toString()
                if (u.startsWith("$ORIGIN/player/")) return false
                openVideoFromUrl(u)
                return true
            }
        }
        // Only our own bundled pages can reach this (navigation is locked to the origin above).
        web.addJavascriptInterface(object { @JavascriptInterface fun openProtection() { runOnUiThread { startActivity(Intent(this@PlayerActivity, MainActivity::class.java)) } } }, "FsApp")
        // The video's own full-screen button needs this: the WebView hands the video view to the activity.
        web.webChromeClient = object : WebChromeClient() {
            override fun onShowCustomView(view: View, cb: CustomViewCallback) {
                if (customView != null) { cb.onCustomViewHidden(); return }
                customView = view; customCb = cb
                (window.decorView as FrameLayout).addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
                web.visibility = View.GONE
                hideSystemUi()
            }
            override fun onHideCustomView() { leaveFullscreen() }
            override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean {
                val tmp = WebView(this@PlayerActivity)      // JavaScript stays off; it only reads the target URL and is destroyed at once
                tmp.webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(v: WebView, r: WebResourceRequest): Boolean { openVideoFromUrl(r.url.toString()); v.post { v.destroy() }; return true }
                    override fun onPageStarted(v: WebView, url: String, f: Bitmap?) { openVideoFromUrl(url); v.stopLoading(); v.post { v.destroy() } }
                }
                (resultMsg.obj as WebView.WebViewTransport).webView = tmp
                resultMsg.sendToTarget()
                return true
            }
            override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                if (debuggable && !m.message().startsWith("Mixed Content")) Log.d("FsPlayer", "${m.message()} (${m.sourceId().substringAfterLast('/')}:${m.lineNumber()})")
                return true
            }
        }
        web.addJavascriptInterface(object {
            @JavascriptInterface fun canPip(): Boolean = this@PlayerActivity.canPip()
            @JavascriptInterface fun enterPip() { runOnUiThread { this@PlayerActivity.enterPip() } }
            @JavascriptInterface fun setPlaying(p: Boolean) { playing = p }
        }, "FsVideo")
        setContentView(web)
        if (b == null) web.loadUrl("$ORIGIN/player/index.html")
        else web.restoreState(b)
    }

    // Leaving the app while a video plays: keep it visible in a small window (Picture-in-Picture).
    override fun onUserLeaveHint() { if (playing && customView == null) enterPip() }
    override fun onPictureInPictureModeChanged(inPip: Boolean, cfg: Configuration) {
        super.onPictureInPictureModeChanged(inPip, cfg)
        js("window.__fsPip && window.__fsPip($inPip)")
    }
    // YouTube's developer policies forbid background playback: when the app is neither on screen nor in a PiP window, pause.
    override fun onStop() {
        super.onStop()
        if (!(Build.VERSION.SDK_INT >= 24 && isInPictureInPictureMode)) js("window.__fsBackground && window.__fsBackground()")
    }
    override fun onSaveInstanceState(o: Bundle) { super.onSaveInstanceState(o); web.saveState(o) }
    @Deprecated("prototype") override fun onBackPressed() { if (customView != null) leaveFullscreen() else if (web.canGoBack()) web.goBack() else super.onBackPressed() }
    override fun onDestroy() { web.destroy(); super.onDestroy() }
}
