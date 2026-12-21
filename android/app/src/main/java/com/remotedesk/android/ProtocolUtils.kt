package com.remotedesk.android

import android.util.Base64
import java.security.SecureRandom
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt

enum class GestureKind {
    TAP,
    LONG_PRESS,
    SWIPE,
}

object ProtocolUtils {
    private val secureRandom = SecureRandom()

    fun formatDeviceId(raw: String): String {
        val digits = raw.filter { it.isDigit() }.take(9)
        return when {
            digits.length <= 3 -> digits
            digits.length <= 6 -> "${digits.substring(0, 3)}-${digits.substring(3)}"
            else -> "${digits.substring(0, 3)}-${digits.substring(3, 6)}-${digits.substring(6)}"
        }
    }

    fun generateLocalPin(): String {
        val num = secureRandom.nextInt(1_000_000)
        return num.toString().padStart(6, '0')
    }

    fun clamp01(value: Double): Double = max(0.0, min(1.0, value))

    fun normalizedToScreenPx(nx: Double, ny: Double, widthPx: Int, heightPx: Int): Pair<Float, Float> {
        val safeW = max(1, widthPx)
        val safeH = max(1, heightPx)
        val x = (clamp01(nx) * (safeW - 1)).toFloat()
        val y = (clamp01(ny) * (safeH - 1)).toFloat()
        return Pair(x, y)
    }

    fun classifyPointerGesture(
        startX: Float,
        startY: Float,
        endX: Float,
        endY: Float,
        durationMs: Long,
        touchSlopPx: Float = 24f,
    ): GestureKind {
        val dist = hypot((endX - startX).toDouble(), (endY - startY).toDouble())
        return when {
            dist >= touchSlopPx -> GestureKind.SWIPE
            durationMs >= 450L -> GestureKind.LONG_PRESS
            else -> GestureKind.TAP
        }
    }

    private val unshiftedPunctuation = mapOf(
        "Minus" to '-',
        "Equal" to '=',
        "BracketLeft" to '[',
        "BracketRight" to ']',
        "Backslash" to '\\',
        "Semicolon" to ';',
        "Quote" to '\'',
        "Backquote" to '`',
        "Comma" to ',',
        "Period" to '.',
        "Slash" to '/',
        "Space" to ' ',
    )

    private val shiftedPunctuation = mapOf(
        "Minus" to '_',
        "Equal" to '+',
        "BracketLeft" to '{',
        "BracketRight" to '}',
        "Backslash" to '|',
        "Semicolon" to ':',
        "Quote" to '"',
        "Backquote" to '~',
        "Comma" to '<',
        "Period" to '>',
        "Slash" to '?',
        "Space" to ' ',
    )

    private val shiftedDigits = mapOf(
        '0' to ')',
        '1' to '!',
        '2' to '@',
        '3' to '#',
        '4' to '$',
        '5' to '%',
        '6' to '^',
        '7' to '&',
        '8' to '*',
        '9' to '(',
    )

    fun domCodeToChar(code: String, shift: Boolean): Char? {
        if (code.length == 4 && code.startsWith("Key")) {
            val ch = code[3]
            if (ch in 'A'..'Z') {
                return if (shift) ch else ch.lowercaseChar()
            }
        }
        if (code.length == 6 && code.startsWith("Digit")) {
            val d = code[5]
            if (d in '0'..'9') {
                return if (shift) shiftedDigits[d] else d
            }
        }
        return if (shift) shiftedPunctuation[code] else unshiftedPunctuation[code]
    }

    fun computeRmsShort(samples: ShortArray, length: Int = samples.size): Double {
        val count = min(length, samples.size)
        if (count <= 0) return 0.0
        var sumSq = 0.0
        for (i in 0 until count) {
            val s = samples[i].toDouble()
            sumSq += s * s
        }
        return sqrt(sumSq / count) / 32768.0
    }

    fun packLittleEndianPcm16(samples: ShortArray, length: Int = samples.size): ByteArray {
        val count = min(length, samples.size)
        val out = ByteArray(count * 2)
        for (i in 0 until count) {
            val v = samples[i].toInt() and 0xFFFF
            out[i * 2] = (v and 0xFF).toByte()
            out[i * 2 + 1] = ((v ushr 8) and 0xFF).toByte()
        }
        return out
    }

    fun unpackLittleEndianPcm16(bytes: ByteArray): ShortArray {
        val sampleCount = bytes.size / 2
        val out = ShortArray(sampleCount)
        for (i in 0 until sampleCount) {
            val lo = bytes[i * 2].toInt() and 0xFF
            val hi = bytes[i * 2 + 1].toInt() and 0xFF
            out[i] = (lo or (hi shl 8)).toShort()
        }
        return out
    }

    fun encodePcm16Base64(samples: ShortArray, length: Int = samples.size): String {
        val bytes = packLittleEndianPcm16(samples, length)
        if (bytes.isEmpty()) return ""
        return Base64.encodeToString(bytes, Base64.NO_WRAP)
    }

    fun decodePcm16Base64(base64Str: String): ShortArray {
        if (base64Str.isEmpty()) return ShortArray(0)
        return try {
            val bytes = Base64.decode(base64Str, Base64.DEFAULT)
            unpackLittleEndianPcm16(bytes)
        } catch (_: Throwable) {
            ShortArray(0)
        }
    }

    fun computeScaledSize(srcWidth: Int, srcHeight: Int, maxLongEdge: Int = 1080): Pair<Int, Int> {
        val safeW = max(2, srcWidth)
        val safeH = max(2, srcHeight)
        val longEdge = max(safeW, safeH)
        if (longEdge <= maxLongEdge) {
            return Pair((safeW / 2) * 2, (safeH / 2) * 2)
        }
        val scale = maxLongEdge.toDouble() / longEdge.toDouble()
        val outW = max(2, ((safeW * scale) / 2.0).roundToInt() * 2)
        val outH = max(2, ((safeH * scale) / 2.0).roundToInt() * 2)
        return Pair(outW, outH)
    }
}
