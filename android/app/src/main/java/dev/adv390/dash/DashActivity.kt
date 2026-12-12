package dev.adv390.dash

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Bundle
import android.provider.Settings
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.webkit.GeolocationPermissions
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * The bike dashboard, the unit's base screen: the adv390-dash web dashboard (bundled from the repo's
 * web/ folder) with the reader reached through [NativeBle]. Its CarLink button opens CarLink over it;
 * the DASH button or Home comes back here.
 */
class DashActivity : ComponentActivity() {
    private lateinit var web: WebView
    private lateinit var ble: NativeBle
    private lateinit var powerBar: LinearLayout
    private lateinit var powerText: TextView

    private val askPermissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        // The page retries the reader by itself.
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        hideSystemBars()
        // A test install asks; the ROM grants these from the first boot.
        missingPermissions().takeIf { it.isNotEmpty() }?.let { askPermissions.launch(it.toTypedArray()) }

        web = WebView(this).apply {
            setBackgroundColor(Color.BLACK)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.setGeolocationEnabled(true)
            settings.mediaPlaybackRequiresUserGesture = false
            webViewClient = Assets()
            webChromeClient = object : WebChromeClient() {
                // Trip routes use GPS; location itself is granted to the app.
                override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) =
                    callback.invoke(origin, true, false)
            }
        }
        ble = NativeBle(this, PageBridge())
        web.addJavascriptInterface(ble, "BikeDashBle")
        web.addJavascriptInterface(UnitBridge(), "BikeUnit")
        BikeDashApp.of(this).readerConnected = { ble.connected }

        powerText = TextView(this).apply {
            setTextColor(0xFFF4F6F8.toInt())
            textSize = 16f
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        powerBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(0xFF5A1010.toInt())
            val pad = (12 * resources.displayMetrics.density).toInt()
            setPadding(pad, pad / 2, pad, pad / 2)
            visibility = View.GONE
            addView(powerText)
            addView(Button(context).apply {
                text = getString(R.string.power_stay_on)
                setOnClickListener { BikeDashApp.power(this@DashActivity).cancel() }
            })
        }
        setContentView(FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
            addView(web, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
            addView(powerBar, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.TOP))
        })

        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                BikeDashApp.power(this@DashActivity).secondsLeft.collect { left ->
                    powerBar.visibility = if (left == null) View.GONE else View.VISIBLE
                    if (left != null) powerText.text = getString(R.string.power_lost, left)
                }
            }
        }

        if (savedInstanceState == null) web.loadUrl(START_PAGE) else web.restoreState(savedInstanceState)
        openCarLinkIfAsked(intent)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        openCarLinkIfAsked(intent)
    }

    override fun onStart() {
        super.onStart()
        BikeDashApp.of(this).dashButton.hide()
    }

    override fun onStop() {
        super.onStop()
        // The page keeps running behind CarLink (trip logging); only the DASH button appears.
        if (!isChangingConfigurations) BikeDashApp.of(this).dashButton.show()
    }

    override fun onDestroy() {
        if (!isChangingConfigurations) ble.close()
        web.destroy()
        super.onDestroy()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) hideSystemBars()
    }

    /** The unit shows no status bar; a swipe from the edge shows it for a moment. */
    private fun hideSystemBars() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowCompat.getInsetsController(window, window.decorView).apply {
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            hide(WindowInsetsCompat.Type.systemBars())
        }
    }

    private fun missingPermissions() = listOf(
        Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT, Manifest.permission.ACCESS_FINE_LOCATION,
    ).filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }

    /** After boot the home screen asks for CarLink over the dashboard, once the dashboard is up. */
    private fun openCarLinkIfAsked(intent: Intent) {
        if (!intent.getBooleanExtra(EXTRA_OPEN_CARLINK, false)) return
        intent.removeExtra(EXTRA_OPEN_CARLINK)
        web.postDelayed({ if (!isFinishing) openCarLink(quiet = true) }, CARLINK_DELAY_MS)
    }

    /** CarLink over the whole screen (CarPlay and Android Auto do not work in split screen). */
    private fun openCarLink(quiet: Boolean) {
        val launch = CARLINK_PACKAGES.firstNotNullOfOrNull { packageManager.getLaunchIntentForPackage(it) }
        if (launch == null) {
            if (!quiet) Toast.makeText(this, R.string.no_carlink, Toast.LENGTH_SHORT).show()
            return
        }
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        runCatching { startActivity(launch) }.onFailure { Log.w(TAG, "cannot open CarLink", it) }
    }

    /** Android's own settings (Wi-Fi, Bluetooth, display); the DASH button comes back. */
    private fun openSettings() {
        runCatching { startActivity(Intent(Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
            .onFailure { Log.w(TAG, "cannot open Settings", it) }
    }

    /** What the page may ask of the unit (window.BikeUnit). */
    private inner class UnitBridge {
        @JavascriptInterface fun openCarLink() = runOnUiThread { openCarLink(quiet = false) }
        @JavascriptInterface fun openSettings() = runOnUiThread { this@DashActivity.openSettings() }
    }

    /** Answers from [NativeBle] to native-ble-android.js. */
    private inner class PageBridge : NativeBle.Page {
        private fun js(script: String) = web.evaluateJavascript(script, null)
        override fun resolve(id: Int, json: String) = js("window.__bikeDashBle?.resolve($id, $json)")
        override fun reject(id: Int, name: String, message: String) =
            js("window.__bikeDashBle?.reject($id, ${JSONObject.quote(name)}, ${JSONObject.quote(message)})")
        override fun notify(key: String, base64: String) =
            js("window.__bikeDashBle?.notify(${JSONObject.quote(key)}, '$base64')")
        override fun disconnected(deviceId: String) = js("window.__bikeDashBle?.disconnected(${JSONObject.quote(deviceId)})")
    }

    /** Serves the bundled dashboard from https://appassets.androidplatform.net/web/ (a secure origin). */
    private inner class Assets : WebViewClient() {
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            val url = request.url
            if (url.host != ASSET_HOST) return null
            val path = url.path?.trimStart('/')?.takeIf { it.isNotEmpty() } ?: return null
            return runCatching {
                WebResourceResponse(mimeType(path), "utf-8", assets.open(path))
            }.getOrElse { WebResourceResponse("text/plain", "utf-8", 404, "Not found", emptyMap(), null) }
        }

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (request.url.host == ASSET_HOST) return false
            // Links out of the dashboard (help pages) open elsewhere, not inside it.
            runCatching { startActivity(Intent(Intent.ACTION_VIEW, request.url).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
            return true
        }

        private fun mimeType(path: String) = when (path.substringAfterLast('.').lowercase()) {
            "html" -> "text/html"
            "js", "mjs" -> "text/javascript"
            "css" -> "text/css"
            "svg" -> "image/svg+xml"
            "png" -> "image/png"
            "json", "webmanifest" -> "application/json"
            "woff2" -> "font/woff2"
            else -> "application/octet-stream"
        }
    }

    companion object {
        private const val TAG = "BikeDash"
        const val EXTRA_OPEN_CARLINK = "dev.adv390.dash.OPEN_CARLINK"
        private const val CARLINK_DELAY_MS = 1500L
        private const val ASSET_HOST = "appassets.androidplatform.net"
        private const val START_PAGE = "https://$ASSET_HOST/web/index.html"
        /** The official CarLink first, then a self-built test copy. */
        private val CARLINK_PACKAGES = listOf("com.carlink.app", "com.carlink.app.hudtest")
    }
}
