package dev.adv390.dash

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.provider.Settings
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.ViewConfiguration
import android.view.WindowManager
import android.widget.TextView
import kotlin.math.abs

/**
 * The unit has no navigation bar, so a small DASH button floats over every other app (CarLink,
 * Settings) and brings the dashboard back. It shows while the dashboard is out of sight. The rider
 * can drag it up or down the right edge.
 *
 * Drawing over other apps is granted by the platform signature; a test install shows no button.
 */
class DashButton(private val context: Context) {
    private val windows = context.getSystemService(WindowManager::class.java)
    private var view: TextView? = null
    private var lastY = 0

    fun show() {
        if (view != null) return
        if (!Settings.canDrawOverlays(context)) {
            Log.w(TAG, "cannot draw the DASH button over other apps")
            return
        }
        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.END or Gravity.CENTER_VERTICAL
            y = lastY
        }
        val button = TextView(context).apply {
            text = context.getString(R.string.dash_button)
            setTextColor(0xFFF4F6F8.toInt())
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            letterSpacing = 0.08f
            val pad = dp(12)
            setPadding(pad, dp(16), pad, dp(16))
            background = GradientDrawable().apply {
                setColor(0xB31A1E24.toInt())
                cornerRadii = floatArrayOf(dp(14).toFloat(), dp(14).toFloat(), 0f, 0f, 0f, 0f, dp(14).toFloat(), dp(14).toFloat())
            }
            contentDescription = context.getString(R.string.dash_button_description)
            setOnTouchListener(DragOrTap(params))
        }
        runCatching { windows.addView(button, params) }
            .onSuccess { view = button }
            .onFailure { Log.w(TAG, "cannot show the DASH button", it) }
    }

    fun hide() {
        val button = view ?: return
        view = null
        runCatching { windows.removeView(button) }
    }

    private fun openDash() {
        context.startActivity(Intent(context, DashActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
    }

    private fun dp(value: Int) = (value * context.resources.displayMetrics.density).toInt()

    private inner class DragOrTap(private val params: WindowManager.LayoutParams) : android.view.View.OnTouchListener {
        private val slop = ViewConfiguration.get(context).scaledTouchSlop
        private var downRawY = 0f
        private var downY = 0
        private var dragging = false

        @SuppressLint("ClickableViewAccessibility")
        override fun onTouch(v: android.view.View, event: MotionEvent): Boolean {
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> { downRawY = event.rawY; downY = params.y; dragging = false }
                MotionEvent.ACTION_MOVE -> {
                    val dy = event.rawY - downRawY
                    if (!dragging && abs(dy) > slop) dragging = true
                    if (dragging) {
                        params.y = downY + dy.toInt()
                        lastY = params.y
                        runCatching { windows.updateViewLayout(v, params) }
                    }
                }
                MotionEvent.ACTION_UP -> if (!dragging) { v.performClick(); openDash() }
            }
            return true
        }
    }

    private companion object {
        const val TAG = "BikeDash"
    }
}
