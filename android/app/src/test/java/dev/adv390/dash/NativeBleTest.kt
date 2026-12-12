package dev.adv390.dash

import org.junit.Assert.assertEquals
import org.junit.Test
import java.util.UUID

class NativeBleTest {
    /** native-ble-android.js builds the same key, lower case, from the page's own UUID strings. */
    @Test
    fun notificationKeyMatchesThePage() {
        val key = NativeBle.key(
            "AA:BB:CC:DD:EE:FF",
            UUID.fromString("4B544D39-0000-4A10-8C00-CA0000000001"),
            UUID.fromString("4b544d39-0001-4a10-8c00-ca0000000001"),
        )
        assertEquals("aa:bb:cc:dd:ee:ff|4b544d39-0000-4a10-8c00-ca0000000001|4b544d39-0001-4a10-8c00-ca0000000001", key)
    }
}
