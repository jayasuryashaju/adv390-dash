package dev.adv390.dash

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ApplicationInfo
import android.os.BatteryManager
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * On the bike, USB-C power follows the ignition: when it goes away the unit counts down and shuts
 * down; when it comes back within the countdown, nothing happens. Turning power on again boots the
 * unit (the ROM turns off-mode charging into a normal boot).
 *
 * Only a copy built into the ROM shuts down by default, so a test install on a phone never does.
 * From a PC: `adb shell am broadcast -n dev.adv390.dash/.PowerControlReceiver --ez enabled false`.
 */
class PowerWatcher(private val context: Context, private val onPowerLost: () -> Unit = {}) {
    private val handler = Handler(Looper.getMainLooper())
    private val prefs = context.getSharedPreferences("power", Context.MODE_PRIVATE)

    private val _secondsLeft = MutableStateFlow<Int?>(null)
    /** Seconds until shutdown while power is lost, otherwise null. */
    val secondsLeft: StateFlow<Int?> = _secondsLeft.asStateFlow()

    var enabled: Boolean
        get() = prefs.getBoolean(KEY_ENABLED, isBuiltIn())
        set(value) {
            prefs.edit().putBoolean(KEY_ENABLED, value).apply()
            if (!value) cancel()
            Log.i(TAG, "shutdown on power loss ${if (value) "on" else "off"}")
        }

    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
            when (intent.action) {
                Intent.ACTION_POWER_CONNECTED -> cancel()
                Intent.ACTION_POWER_DISCONNECTED -> if (enabled) startCountdown()
            }
        }
    }

    private val tick = object : Runnable {
        override fun run() {
            val left = (_secondsLeft.value ?: return) - 1
            if (isPlugged()) { cancel(); return }
            if (left <= 0) { _secondsLeft.value = 0; shutdown(); return }
            _secondsLeft.value = left
            handler.postDelayed(this, 1000)
        }
    }

    fun register() {
        context.registerReceiver(receiver, IntentFilter().apply {
            addAction(Intent.ACTION_POWER_CONNECTED)
            addAction(Intent.ACTION_POWER_DISCONNECTED)
        })
    }

    /** The rider keeps the unit on this time; the next power loss counts down again. */
    fun cancel() {
        handler.removeCallbacks(tick)
        _secondsLeft.value = null
    }

    private fun startCountdown() {
        if (_secondsLeft.value != null) return
        Log.i(TAG, "power lost, shutting down in $GRACE_SECONDS s")
        _secondsLeft.value = GRACE_SECONDS
        handler.postDelayed(tick, 1000)
        onPowerLost()
    }

    private fun isPlugged(): Boolean {
        val battery = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        return (battery?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0) != 0
    }

    private fun isBuiltIn() = context.applicationInfo.flags and ApplicationInfo.FLAG_SYSTEM != 0

    private fun shutdown() {
        Log.i(TAG, "power still off, shutting down")
        // Needs android.permission.SHUTDOWN, which the ROM grants by signing Bike Dash with the platform key.
        val asked = runCatching {
            context.startActivity(Intent(ACTION_REQUEST_SHUTDOWN)
                .putExtra(EXTRA_KEY_CONFIRM, false)
                .putExtra(EXTRA_USER_REQUESTED_SHUTDOWN, false)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
        if (asked.isSuccess) return
        Log.w(TAG, "shutdown request refused, trying PowerManager", asked.exceptionOrNull())
        runCatching {
            val pm = context.getSystemService(PowerManager::class.java)
            PowerManager::class.java
                .getMethod("shutdown", Boolean::class.javaPrimitiveType, String::class.java, Boolean::class.javaPrimitiveType)
                .invoke(pm, false, "bike-power-lost", false)
        }.onFailure {
            Log.e(TAG, "cannot shut down", it)
            cancel()
        }
    }

    companion object {
        private const val TAG = "BikeDash"
        private const val KEY_ENABLED = "shutdown_on_power_loss"
        const val GRACE_SECONDS = 15
        private const val ACTION_REQUEST_SHUTDOWN = "com.android.internal.intent.action.REQUEST_SHUTDOWN"
        private const val EXTRA_KEY_CONFIRM = "android.intent.extra.KEY_CONFIRM"
        private const val EXTRA_USER_REQUESTED_SHUTDOWN = "android.intent.extra.USER_REQUESTED_SHUTDOWN"
    }
}

/** Turns shutdown-on-power-loss on or off from a PC (needs the shell's DUMP permission). */
class PowerControlReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (!intent.hasExtra("enabled")) return
        BikeDashApp.power(context).enabled = intent.getBooleanExtra("enabled", true)
    }
}
