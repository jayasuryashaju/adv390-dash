package dev.adv390.dash

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.BluetoothStatusCodes
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanFilter
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import android.os.ParcelUuid
import android.util.Base64
import android.util.Log
import android.webkit.JavascriptInterface
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/**
 * Bluetooth LE for the web dashboard, as `window.NativeBle` (assets/native-ble-android.js). It offers
 * the calls the dashboard's NativeBleTransport makes, the same ones the iPhone app's Capacitor plugin
 * offers: initialize, requestDevice, connect, startNotifications, read, write and disconnect.
 *
 * One reader at a time. GATT operations run one after another, as Android requires. Each call from
 * the page carries an id; the answer goes back with [Page.resolve] or [Page.reject].
 */
@SuppressLint("MissingPermission") // Every entry point checks the permissions first.
class NativeBle(private val context: Context, private val page: Page) {
    /** How answers and notifications reach the page; called on the main thread. */
    interface Page {
        fun resolve(id: Int, json: String)
        fun reject(id: Int, name: String, message: String)
        fun notify(key: String, base64: String)
        fun disconnected(deviceId: String)
    }

    private val main = Handler(Looper.getMainLooper())
    private val manager = context.getSystemService(BluetoothManager::class.java)
    private val prefs = context.getSharedPreferences("ble", Context.MODE_PRIVATE)

    private var gatt: BluetoothGatt? = null
    private var deviceId: String? = null
    private var pendingConnect: Int? = null
    private var scan: ScanCallback? = null

    private class Op(val id: Int, val start: () -> Unit)
    private val ops = ArrayDeque<Op>()
    private var current: Op? = null

    /** True while the reader is connected; the updater waits for it to end. */
    @Volatile var connected = false
        private set

    @JavascriptInterface
    fun call(id: Int, method: String, argsJson: String) {
        val args = runCatching { JSONArray(argsJson) }.getOrDefault(JSONArray())
        main.post { dispatch(id, method, args) }
    }

    private fun dispatch(id: Int, method: String, args: JSONArray) {
        if (method != "initialize" && !hasPermissions()) {
            page.reject(id, "NotAllowedError", context.getString(R.string.permission_needed))
            return
        }
        when (method) {
            "initialize" -> if (hasPermissions()) page.resolve(id, "null")
                else page.reject(id, "NotAllowedError", context.getString(R.string.permission_needed))
            "requestDevice" -> requestDevice(id, args.optJSONArray(0), args.optString(1))
            "connect" -> connect(id, args.getString(0))
            "startNotifications" -> enqueue(id) { startNotifications(id, uuid(args, 1), uuid(args, 2)) }
            "read" -> enqueue(id) { read(id, uuid(args, 1), uuid(args, 2)) }
            "write" -> enqueue(id) { write(id, uuid(args, 1), uuid(args, 2), Base64.decode(args.getString(3), Base64.DEFAULT)) }
            "disconnect" -> { disconnect(); page.resolve(id, "null") }
            else -> page.reject(id, "NotSupportedError", "NativeBle.$method is not available")
        }
    }

    private fun uuid(args: JSONArray, index: Int): UUID = UUID.fromString(args.getString(index))

    fun hasPermissions() = listOf(Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT)
        .all { context.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }

    // ---- Finding the reader ----------------------------------------------------------------

    /**
     * The browser shows a chooser here; the bike unit has one reader, so the first one advertising
     * the service (and the name prefix) is it. The scan waits as long as it takes: the reader only
     * powers up with the bike.
     */
    private fun requestDevice(id: Int, services: JSONArray?, namePrefix: String) {
        val adapter = manager.adapter
        if (adapter == null || !adapter.isEnabled) {
            page.reject(id, "NotFoundError", context.getString(R.string.bike_status_bluetooth_off))
            return
        }
        stopScan()
        val filters = (0 until (services?.length() ?: 0)).map {
            ScanFilter.Builder().setServiceUuid(ParcelUuid.fromString(services!!.getString(it))).build()
        }
        val callback = object : ScanCallback() {
            override fun onScanResult(callbackType: Int, result: ScanResult) {
                val name = result.scanRecord?.deviceName ?: result.device.name ?: ""
                if (namePrefix.isNotEmpty() && !name.startsWith(namePrefix)) return
                if (scan !== this) return
                stopScan()
                prefs.edit().putString(KEY_LAST, result.device.address).apply()
                Log.i(TAG, "found ${result.device.address} ($name)")
                page.resolve(id, JSONObject().put("deviceId", result.device.address).put("name", name).toString())
            }

            override fun onScanFailed(errorCode: Int) {
                if (scan !== this) return
                scan = null
                page.reject(id, "NetworkError", "Bluetooth scan failed ($errorCode)")
            }
        }
        scan = callback
        val settings = ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build()
        adapter.bluetoothLeScanner?.startScan(filters, settings, callback)
            ?: run { scan = null; page.reject(id, "NotFoundError", context.getString(R.string.bike_status_bluetooth_off)) }
    }

    private fun stopScan() {
        val callback = scan ?: return
        scan = null
        runCatching { manager.adapter?.bluetoothLeScanner?.stopScan(callback) }
    }

    // ---- Connection ----------------------------------------------------------------------

    private fun connect(id: Int, address: String) {
        closeGatt()
        val device: BluetoothDevice = runCatching { manager.adapter.getRemoteDevice(address) }.getOrElse {
            page.reject(id, "NotFoundError", "Unknown reader $address")
            return
        }
        deviceId = address
        pendingConnect = id
        gatt = device.connectGatt(context, false, callback, BluetoothDevice.TRANSPORT_LE)
    }

    private fun disconnect() {
        stopScan()
        val g = gatt ?: return
        runCatching { g.disconnect() }
    }

    private fun closeGatt() {
        failAll("NetworkError", "Disconnected")
        gatt?.let { runCatching { it.close() } }
        gatt = null
        connected = false
    }

    private val callback = object : BluetoothGattCallback() {
        override fun onConnectionStateChange(g: BluetoothGatt, status: Int, newState: Int) {
            main.post {
                if (g !== gatt) return@post
                if (newState == BluetoothProfile.STATE_CONNECTED) {
                    // Bigger packets for the frame stream, then the reader's services.
                    if (!g.requestMtu(247)) g.discoverServices()
                } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                    val address = deviceId
                    val wasPending = pendingConnect
                    pendingConnect = null
                    closeGatt()
                    if (wasPending != null) page.reject(wasPending, "NetworkError", "Could not connect ($status)")
                    else if (address != null) page.disconnected(address)
                }
            }
        }

        override fun onMtuChanged(g: BluetoothGatt, mtu: Int, status: Int) {
            main.post { if (g === gatt) g.discoverServices() }
        }

        override fun onServicesDiscovered(g: BluetoothGatt, status: Int) {
            main.post {
                if (g !== gatt) return@post
                val id = pendingConnect ?: return@post
                pendingConnect = null
                if (status == BluetoothGatt.GATT_SUCCESS) {
                    connected = true
                    page.resolve(id, "null")
                } else {
                    page.reject(id, "NetworkError", "Service discovery failed ($status)")
                    g.disconnect()
                }
            }
        }

        override fun onCharacteristicChanged(g: BluetoothGatt, ch: BluetoothGattCharacteristic, value: ByteArray) {
            val key = key(g.device.address, ch.service.uuid, ch.uuid)
            val data = Base64.encodeToString(value, Base64.NO_WRAP)
            main.post { page.notify(key, data) }
        }

        override fun onCharacteristicRead(g: BluetoothGatt, ch: BluetoothGattCharacteristic, value: ByteArray, status: Int) {
            main.post { finish(status) { JSONObject().put("base64", Base64.encodeToString(value, Base64.NO_WRAP)).toString() } }
        }

        override fun onCharacteristicWrite(g: BluetoothGatt, ch: BluetoothGattCharacteristic, status: Int) {
            main.post { finish(status) { "null" } }
        }

        override fun onDescriptorWrite(g: BluetoothGatt, descriptor: BluetoothGattDescriptor, status: Int) {
            main.post { finish(status) { "null" } }
        }
    }

    // ---- GATT operations, one at a time ------------------------------------------------------

    private fun enqueue(id: Int, start: () -> Unit) {
        if (gatt == null || !connected) {
            page.reject(id, "NetworkError", "Not connected")
            return
        }
        ops.addLast(Op(id, start))
        next()
    }

    private fun next() {
        if (current != null) return
        val op = ops.removeFirstOrNull() ?: return
        current = op
        runCatching(op.start).onFailure { fail(op, "OperationError", it.message ?: it.toString()) }
    }

    private fun finish(status: Int, value: () -> String) {
        val op = current ?: return
        current = null
        if (status == BluetoothGatt.GATT_SUCCESS) page.resolve(op.id, value())
        else page.reject(op.id, "NetworkError", "GATT error $status")
        next()
    }

    private fun fail(op: Op, name: String, message: String) {
        if (current === op) current = null
        page.reject(op.id, name, message)
        next()
    }

    private fun failAll(name: String, message: String) {
        current?.let { page.reject(it.id, name, message) }
        current = null
        while (ops.isNotEmpty()) page.reject(ops.removeFirst().id, name, message)
    }

    private fun characteristic(service: UUID, uuid: UUID): BluetoothGattCharacteristic =
        gatt?.getService(service)?.getCharacteristic(uuid) ?: error("No characteristic $uuid in $service")

    private fun startNotifications(id: Int, service: UUID, uuid: UUID) {
        val g = gatt ?: error("Not connected")
        val ch = characteristic(service, uuid)
        check(g.setCharacteristicNotification(ch, true)) { "Notifications refused" }
        val cccd = ch.getDescriptor(CCCD) ?: run { finish(BluetoothGatt.GATT_SUCCESS) { "null" }; return }
        val code = g.writeDescriptor(cccd, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE)
        check(code == BluetoothStatusCodes.SUCCESS) { "Notifications refused ($code)" }
    }

    private fun read(id: Int, service: UUID, uuid: UUID) {
        check(gatt?.readCharacteristic(characteristic(service, uuid)) == true) { "Read refused" }
    }

    private fun write(id: Int, service: UUID, uuid: UUID, bytes: ByteArray) {
        val code = gatt?.writeCharacteristic(characteristic(service, uuid), bytes, BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT)
        check(code == BluetoothStatusCodes.SUCCESS) { "Write refused ($code)" }
    }

    /** The page is going away: let go of the reader. */
    fun close() {
        stopScan()
        disconnect()
        closeGatt()
    }

    companion object {
        private const val TAG = "BikeDash"
        private const val KEY_LAST = "last_reader"
        private val CCCD: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")

        /** How the page names a notification stream; native-ble-android.js builds the same. */
        fun key(deviceId: String, service: UUID, characteristic: UUID) =
            "$deviceId|$service|$characteristic".lowercase()
    }
}
