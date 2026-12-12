package dev.adv390.dash

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.util.Log
import org.json.JSONArray
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/**
 * Keeps Bike Dash up to date from the adv390-dash GitHub releases. Every push to main builds Bike
 * Dash and publishes it as release `bikedash-v<versionCode>` with BikeDash.apk attached. The unit
 * checks at boot, whenever it gets internet (home Wi-Fi) and every few hours, downloads a newer
 * build and installs it without asking.
 *
 * It never installs while the reader is connected (the bike is on): installing restarts Bike Dash.
 * Only a build signed like the installed one installs, so only the ROM's own key can update it.
 */
class Updater(private val context: Context, private val readerConnected: () -> Boolean) {
    private val thread = HandlerThread("updater").apply { start() }
    private val handler = Handler(thread.looper)
    private val apk = File(context.cacheDir, "update.apk")
    private var ready: Int? = null
    @Volatile private var lastCheck = 0L

    fun start() {
        handler.postDelayed(::check, FIRST_CHECK_MS)
        // The unit is mostly offline on the road; check as soon as it is online (home Wi-Fi).
        context.getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                if (!caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) return
                if (SystemClock.elapsedRealtime() - lastCheck < MIN_GAP_MS) return
                lastCheck = SystemClock.elapsedRealtime()
                handler.postDelayed(::check, 5_000)
            }
        }, handler)
    }

    private fun check() {
        lastCheck = SystemClock.elapsedRealtime()
        handler.removeCallbacksAndMessages(null)
        runCatching { checkNow() }.onFailure { Log.w(TAG, "update check failed: ${it.message}") }
        handler.postDelayed(::check, CHECK_EVERY_MS)
    }

    private fun checkNow() {
        val installed = installedVersion()
        val (version, url) = latestRelease() ?: return
        if (version <= installed) {
            Log.i(TAG, "up to date ($installed)")
            return
        }
        if (ready != version) {
            Log.i(TAG, "downloading $version (installed $installed)")
            download(url)
            val info = context.packageManager.getPackageArchiveInfo(apk.path, 0)
            check(info?.packageName == context.packageName && info.longVersionCode.toInt() == version) {
                "downloaded file is not Bike Dash $version"
            }
            ready = version
        }
        installWhenParked(version)
    }

    /** Wait for the bike to be off (no reader), then install. */
    private fun installWhenParked(version: Int) {
        if (readerConnected()) {
            Log.i(TAG, "update $version waits for the bike to be off")
            handler.postDelayed({ installWhenParked(version) }, RETRY_PARKED_MS)
            return
        }
        install(version)
    }

    private fun install(version: Int) {
        val installer = context.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(context.packageName)
            setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        }
        val id = installer.createSession(params)
        installer.openSession(id).use { session ->
            apk.inputStream().use { input ->
                session.openWrite("BikeDash.apk", 0, apk.length()).use { output ->
                    input.copyTo(output)
                    session.fsync(output)
                }
            }
            val done = PendingIntent.getBroadcast(context, id, Intent(context, InstallResult::class.java),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE)
            Log.i(TAG, "installing $version")
            session.commit(done.intentSender)
        }
    }

    private fun installedVersion(): Int =
        context.packageManager.getPackageInfo(context.packageName, 0).longVersionCode.toInt()

    /** The newest Bike Dash release: its version code and the APK's download address. */
    private fun latestRelease(): Pair<Int, String>? {
        val releases = JSONArray(get(RELEASES).readText())
        var best: Pair<Int, String>? = null
        for (i in 0 until releases.length()) {
            val release = releases.getJSONObject(i)
            if (release.optBoolean("draft") || release.optBoolean("prerelease")) continue
            val version = release.optString("tag_name").removePrefix(TAG_PREFIX).toIntOrNull() ?: continue
            val assets = release.optJSONArray("assets") ?: continue
            val url = (0 until assets.length()).map { assets.getJSONObject(it) }
                .firstOrNull { it.optString("name") == ASSET }?.optString("browser_download_url") ?: continue
            if (best == null || version > best.first) best = version to url
        }
        return best
    }

    private fun download(url: String) {
        get(url).inputStream.use { input -> apk.outputStream().use { input.copyTo(it) } }
    }

    private fun get(url: String): HttpURLConnection {
        val connection = URL(url).openConnection() as HttpURLConnection
        connection.connectTimeout = 15_000
        connection.readTimeout = 60_000
        connection.setRequestProperty("Accept", "application/vnd.github+json")
        connection.setRequestProperty("User-Agent", "BikeDash-updater")
        check(connection.responseCode == 200) { "HTTP ${connection.responseCode} for $url" }
        return connection
    }

    private fun HttpURLConnection.readText() = inputStream.bufferedReader().use { it.readText() }

    /** Logs how an install went; on success Android restarts Bike Dash as the new version. */
    class InstallResult : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
            val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
            if (status == PackageInstaller.STATUS_SUCCESS) Log.i(TAG, "update installed")
            else Log.w(TAG, "update not installed: $status $message")
        }
    }

    companion object {
        private const val TAG = "BikeDash"
        private const val RELEASES = "https://api.github.com/repos/jayasuryashaju/adv390-dash/releases?per_page=20"
        const val TAG_PREFIX = "bikedash-v"
        const val ASSET = "BikeDash.apk"
        private const val FIRST_CHECK_MS = 2 * 60_000L
        private const val CHECK_EVERY_MS = 6 * 60 * 60_000L
        private const val RETRY_PARKED_MS = 10 * 60_000L
        /** Fewest minutes between checks set off by the network coming up. */
        private const val MIN_GAP_MS = 15 * 60_000L
    }
}
