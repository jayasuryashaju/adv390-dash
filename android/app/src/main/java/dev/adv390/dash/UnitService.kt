package dev.adv390.dash

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.util.Log

/**
 * Keeps Bike Dash running from boot to shutdown, so the power watcher, the unit setup and the DASH
 * button always work. (A persistent app would do the same, but Android never updates persistent
 * apps, and Bike Dash updates itself.) The unit has no notification shade, so its notice is unseen.
 */
class UnitService : Service() {
    override fun onCreate() {
        super.onCreate()
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, getString(R.string.app_name), NotificationManager.IMPORTANCE_MIN))
        val notice = Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_launcher)
            .setContentTitle(getString(R.string.app_name))
            .setOngoing(true)
            .build()
        startForeground(1, notice, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int) = START_STICKY

    override fun onBind(intent: Intent?): IBinder? = null

    /** Starts the service at boot and after Bike Dash updates itself. */
    class Starter : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) = start(context)
    }

    companion object {
        private const val CHANNEL = "unit"

        fun start(context: Context) {
            runCatching { context.startForegroundService(Intent(context, UnitService::class.java)) }
                .onFailure { Log.w("BikeDash", "cannot start the unit service", it) }
        }
    }
}
