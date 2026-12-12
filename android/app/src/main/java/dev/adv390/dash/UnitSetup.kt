package dev.adv390.dash

import android.app.StatusBarManager
import android.content.Context
import android.os.BatteryManager
import android.provider.Settings
import android.util.Log

/**
 * Makes the phone behave as a bike unit, from boot: set up without a wizard, no lock screen, no
 * notification shade or quick settings, the screen on while the bike powers it, and landscape.
 *
 * All of it needs permissions that only the platform key grants (WRITE_SECURE_SETTINGS,
 * ACCESS_KEYGUARD_SECURE_STORAGE, STATUS_BAR); a test install just logs that it could not.
 */
class UnitSetup(private val context: Context) {
    /** Kept for the life of the process: the shade stays disabled while this token lives. */
    private var statusBar: StatusBarManager? = null

    fun apply() {
        markSetUp()
        disableLockScreen()
        stayOnWhilePowered()
        landscape()
        disableShade()
    }

    /** The ROM has no setup wizard: the unit counts as set up from its first boot. */
    private fun markSetUp() = attempt("mark the unit as set up") {
        val resolver = context.contentResolver
        if (Settings.Global.getInt(resolver, Settings.Global.DEVICE_PROVISIONED, 0) == 0) {
            Settings.Global.putInt(resolver, Settings.Global.DEVICE_PROVISIONED, 1)
        }
        if (Settings.Secure.getInt(resolver, USER_SETUP_COMPLETE, 0) == 0) {
            Settings.Secure.putInt(resolver, USER_SETUP_COMPLETE, 1)
        }
    }

    /**
     * No lock screen, also on a unit updated from a ROM that had one (the ROM's
     * ro.lockscreen.disable.default only counts on a freshly wiped unit). A PIN, pattern or password
     * the rider set is kept.
     */
    private fun disableLockScreen() = attempt("turn the lock screen off") {
        val utils = Class.forName("com.android.internal.widget.LockPatternUtils")
            .getConstructor(Context::class.java).newInstance(context)
        val type = utils.javaClass
        val int = Int::class.javaPrimitiveType
        val userId = android.os.Process.myUid() / 100_000 // UserHandle.getUserId is hidden
        val secure = type.getMethod("isSecure", int).invoke(utils, userId) as Boolean
        val disabled = type.getMethod("isLockScreenDisabled", int).invoke(utils, userId) as Boolean
        if (!secure && !disabled) {
            type.getMethod("setLockScreenDisabled", Boolean::class.javaPrimitiveType, int).invoke(utils, true, userId)
            Log.i(TAG, "lock screen turned off")
        }
    }

    /** The screen never sleeps while the bike powers the unit; on battery it follows the timeout. */
    private fun stayOnWhilePowered() = attempt("keep the screen on while powered") {
        val any = BatteryManager.BATTERY_PLUGGED_AC or BatteryManager.BATTERY_PLUGGED_USB or
            BatteryManager.BATTERY_PLUGGED_WIRELESS
        Settings.Global.putInt(context.contentResolver, Settings.Global.STAY_ON_WHILE_PLUGGED_IN, any)
    }

    /**
     * The unit is mounted sideways: every screen (CarLink, Android settings) starts in landscape and
     * the phone's sensor does not turn it to portrait. Bike Dash itself also asks for landscape.
     */
    private fun landscape() = attempt("lock the screen to landscape") {
        val resolver = context.contentResolver
        Settings.System.putInt(resolver, Settings.System.ACCELEROMETER_ROTATION, 0)
        Settings.System.putInt(resolver, Settings.System.USER_ROTATION, android.view.Surface.ROTATION_90)
    }

    /** No notification shade, quick settings or recents: the unit's buttons are its only controls. */
    private fun disableShade() = attempt("disable the notification shade") {
        val manager = context.getSystemService(StatusBarManager::class.java)
        val type = StatusBarManager::class.java
        fun flag(name: String) = type.getField(name).getInt(null)
        val what = flag("DISABLE_EXPAND") or flag("DISABLE_RECENT") or flag("DISABLE_SEARCH")
        val what2 = flag("DISABLE2_QUICK_SETTINGS") or flag("DISABLE2_NOTIFICATION_SHADE")
        type.getMethod("disable", Int::class.javaPrimitiveType).invoke(manager, what)
        type.getMethod("disable2", Int::class.javaPrimitiveType).invoke(manager, what2)
        statusBar = manager
    }

    private inline fun attempt(what: String, block: () -> Unit) {
        runCatching(block).onFailure { Log.w(TAG, "cannot $what", it) }
    }

    private companion object {
        const val TAG = "BikeDash"
        /** Settings.Secure.USER_SETUP_COMPLETE is hidden. */
        const val USER_SETUP_COMPLETE = "user_setup_complete"
    }
}
