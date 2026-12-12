package dev.adv390.dash

import android.app.Activity
import android.app.Application
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.provider.Settings

/**
 * Bike Dash as the unit's whole user interface. Built into the ROM it runs from boot (UnitService):
 * it sets the unit up, watches the bike's power, owns the DASH button and keeps itself updated.
 */
class BikeDashApp : Application() {
    val power by lazy { PowerWatcher(this, onPowerLost = ::showDash) }
    val dashButton by lazy { DashButton(this) }
    private val setup by lazy { UnitSetup(this) }
    private val updater by lazy { Updater(this) { readerConnected() } }

    /** Set by the dashboard: true while the bike's reader is connected. */
    @Volatile var readerConnected: () -> Boolean = { false }

    override fun onCreate() {
        super.onCreate()
        setup.apply()
        power.register()
        updater.start()
        UnitService.start(this)
    }

    /** Power lost: the countdown and its Stay on button are on the dashboard, so bring it up. */
    private fun showDash() {
        startActivity(Intent(this, DashActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
    }

    /** True once per boot: CarLink opens by itself after boot, not again when an update restarts Bike Dash. */
    fun firstHomeThisBoot(): Boolean {
        val boot = Settings.Global.getInt(contentResolver, Settings.Global.BOOT_COUNT, 0)
        val prefs = getSharedPreferences("home", Context.MODE_PRIVATE)
        if (prefs.getInt(KEY_BOOT, -1) == boot) return false
        prefs.edit().putInt(KEY_BOOT, boot).apply()
        return true
    }

    companion object {
        private const val KEY_BOOT = "carlink_opened_on_boot"
        fun of(context: Context) = context.applicationContext as BikeDashApp
        fun power(context: Context) = of(context).power
    }
}

/** The home screen. It only brings up the dashboard and closes; after boot, CarLink opens too. */
class HomeActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        startActivity(Intent(this, DashActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            .putExtra(DashActivity.EXTRA_OPEN_CARLINK, BikeDashApp.of(this).firstHomeThisBoot()))
        finish()
    }
}
