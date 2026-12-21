package com.remotedesk.android

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProtocolUtilsTest {

    @Test
    fun formatsDeviceIdsAndGeneratesSixDigitPin() {
        assertEquals("123-456-789", ProtocolUtils.formatDeviceId("123456789"))
        assertEquals("123-456-789", ProtocolUtils.formatDeviceId("123-456-789000"))
        assertEquals("123", ProtocolUtils.formatDeviceId("123"))
        assertEquals("123-4", ProtocolUtils.formatDeviceId("1234"))
        val pin = ProtocolUtils.generateLocalPin()
        assertEquals(6, pin.length)
        assertTrue(pin.all { it.isDigit() })
    }

    @Test
    fun mapsNormalizedCoordsAndClampsEdges() {
        val (x0, y0) = ProtocolUtils.normalizedToScreenPx(-0.5, 0.0, 1080, 2400)
        assertEquals(0f, x0, 0.01f)
        assertEquals(0f, y0, 0.01f)

        val (x1, y1) = ProtocolUtils.normalizedToScreenPx(1.5, 0.5, 1080, 2400)
        assertEquals(1079f, x1, 0.01f)
        assertEquals(1199.5f, y1, 0.5f)
    }

    @Test
    fun classifiesTapLongPressAndSwipeGestures() {
        assertEquals(
            GestureKind.TAP,
            ProtocolUtils.classifyPointerGesture(100f, 100f, 106f, 105f, 90L),
        )
        assertEquals(
            GestureKind.LONG_PRESS,
            ProtocolUtils.classifyPointerGesture(100f, 100f, 104f, 102f, 520L),
        )
        assertEquals(
            GestureKind.SWIPE,
            ProtocolUtils.classifyPointerGesture(100f, 500f, 100f, 180f, 200L),
        )
    }

    @Test
    fun convertsDomKeyboardCodesToCharacters() {
        assertEquals('a', ProtocolUtils.domCodeToChar("KeyA", false))
        assertEquals('A', ProtocolUtils.domCodeToChar("KeyA", true))
        assertEquals('5', ProtocolUtils.domCodeToChar("Digit5", false))
        assertEquals('%', ProtocolUtils.domCodeToChar("Digit5", true))
        assertEquals(' ', ProtocolUtils.domCodeToChar("Space", false))
        assertEquals('?', ProtocolUtils.domCodeToChar("Slash", true))
        assertNull(ProtocolUtils.domCodeToChar("ArrowLeft", false))
    }

    @Test
    fun roundTripsLittleEndianPcm16AndComputesRms() {
        val original = shortArrayOf(-32768, -12345, -1, 0, 1, 12345, 32767)
        val packed = ProtocolUtils.packLittleEndianPcm16(original)
        val unpacked = ProtocolUtils.unpackLittleEndianPcm16(packed)
        assertArrayEquals(original, unpacked)

        val silence = ShortArray(128)
        assertEquals(0.0, ProtocolUtils.computeRmsShort(silence), 0.0001)

        val loud = ShortArray(128) { 16384 }
        assertTrue(kotlin.math.abs(ProtocolUtils.computeRmsShort(loud) - 0.5) < 0.001)
    }

    @Test
    fun computesEvenScaledDimensions() {
        val (w, h) = ProtocolUtils.computeScaledSize(1440, 3200, 1080)
        assertEquals(1080, h)
        assertTrue(w % 2 == 0 && h % 2 == 0)
        assertEquals(Pair(720, 1080), ProtocolUtils.computeScaledSize(720, 1080, 1080))
    }
}
