package com.remotedesk.android

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.graphics.Path
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.DisplayMetrics
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONObject
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

class RemoteAccessibilityService : AccessibilityService() {

    companion object {
        @Volatile
        var instance: RemoteAccessibilityService? = null
            private set

        fun isEnabled(context: Context): Boolean {
            if (instance != null) return true
            return try {
                val expected = ComponentName(context, RemoteAccessibilityService::class.java).flattenToString()
                val enabled = Settings.Secure.getString(
                    context.contentResolver,
                    Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES,
                ) ?: return false
                enabled.split(':').any { it.equals(expected, ignoreCase = true) }
            } catch (_: Throwable) {
                false
            }
        }
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val heldModifiers = mutableSetOf<String>()

    private var pointerDown = false
    private var pointerButton = 0
    private var pointerStartX = 0f
    private var pointerStartY = 0f
    private var pointerStartAt = 0L
    private val pointerPoints = mutableListOf<Pair<Float, Float>>()

    private var lastWheelAt = 0L
    private var wheelAccumX = 0.0
    private var wheelAccumY = 0.0

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onUnbind(intent: android.content.Intent?): Boolean {
        instance = null
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        instance = null
        super.onDestroy()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        // Only act on explicit user-approved remote control events.
    }

    override fun onInterrupt() {
        heldModifiers.clear()
        pointerDown = false
        pointerPoints.clear()
    }

    private fun screenSize(): Pair<Int, Int> {
        val wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val b = wm.currentWindowMetrics.bounds
            Pair(max(1, b.width()), max(1, b.height()))
        } else {
            val metrics = DisplayMetrics()
            @Suppress("DEPRECATION")
            wm.defaultDisplay.getRealMetrics(metrics)
            Pair(max(1, metrics.widthPixels), max(1, metrics.heightPixels))
        }
    }

    fun handleControlEvent(payload: JSONObject) {
        val type = payload.optString("type", "")
        if (type.isEmpty()) return

        mainHandler.post {
            try {
                when (type) {
                    "android-nav" -> handleAndroidNav(payload.optString("action", ""))
                    "mousedown" -> handlePointerDown(payload)
                    "mousemove" -> handlePointerMove(payload)
                    "mouseup" -> handlePointerUp(payload)
                    "click" -> handleClick(payload)
                    "wheel" -> handleWheel(payload)
                    "text" -> insertText(payload.optString("text", ""))
                    "keydown" -> handleKeyDown(payload.optString("code", ""))
                    "keyup" -> heldModifiers.remove(payload.optString("code", ""))
                    "keytap" -> handleKeyTap(payload)
                    "release-all" -> {
                        heldModifiers.clear()
                        pointerDown = false
                        pointerPoints.clear()
                    }
                }
            } catch (_: Throwable) {
                // Keep service resilient to unexpected accessibility node/window transitions.
            }
        }
    }

    private fun handleAndroidNav(action: String) {
        when (action.lowercase()) {
            "back" -> performGlobalAction(GLOBAL_ACTION_BACK)
            "home" -> performGlobalAction(GLOBAL_ACTION_HOME)
            "recents" -> performGlobalAction(GLOBAL_ACTION_RECENTS)
            "notifications" -> performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS)
        }
    }

    private fun handlePointerDown(payload: JSONObject) {
        val (w, h) = screenSize()
        val (x, y) = ProtocolUtils.normalizedToScreenPx(
            payload.optDouble("x", 0.5),
            payload.optDouble("y", 0.5),
            w,
            h,
        )
        pointerDown = true
        pointerButton = payload.optInt("button", 0)
        pointerStartX = x
        pointerStartY = y
        pointerStartAt = System.currentTimeMillis()
        pointerPoints.clear()
        pointerPoints.add(Pair(x, y))
    }

    private fun handlePointerMove(payload: JSONObject) {
        if (!pointerDown) return
        val (w, h) = screenSize()
        val (x, y) = ProtocolUtils.normalizedToScreenPx(
            payload.optDouble("x", 0.5),
            payload.optDouble("y", 0.5),
            w,
            h,
        )
        val last = pointerPoints.lastOrNull()
        if (last == null || abs(x - last.first) + abs(y - last.second) >= 6f) {
            if (pointerPoints.size < 64) {
                pointerPoints.add(Pair(x, y))
            } else {
                pointerPoints[pointerPoints.lastIndex] = Pair(x, y)
            }
        }
    }

    private fun handlePointerUp(payload: JSONObject) {
        if (!pointerDown) return
        val (w, h) = screenSize()
        val (endX, endY) = ProtocolUtils.normalizedToScreenPx(
            payload.optDouble("x", 0.5),
            payload.optDouble("y", 0.5),
            w,
            h,
        )
        pointerDown = false
        val button = pointerButton
        val duration = max(50L, System.currentTimeMillis() - pointerStartAt)
        val pts = pointerPoints.toMutableList()
        pointerPoints.clear()
        if (pts.isEmpty()) pts.add(Pair(pointerStartX, pointerStartY))
        pts.add(Pair(endX, endY))

        if (button == 2) {
            performGlobalAction(GLOBAL_ACTION_BACK)
            return
        }

        when (ProtocolUtils.classifyPointerGesture(pointerStartX, pointerStartY, endX, endY, duration)) {
            GestureKind.TAP -> dispatchTap(endX, endY, 55L)
            GestureKind.LONG_PRESS -> dispatchTap(endX, endY, 550L)
            GestureKind.SWIPE -> dispatchPathStroke(pts, duration.coerceIn(90L, 800L))
        }
    }

    private fun handleClick(payload: JSONObject) {
        val button = payload.optInt("button", 0)
        if (button == 2) {
            performGlobalAction(GLOBAL_ACTION_BACK)
            return
        }
        val (w, h) = screenSize()
        val (x, y) = ProtocolUtils.normalizedToScreenPx(
            payload.optDouble("x", 0.5),
            payload.optDouble("y", 0.5),
            w,
            h,
        )
        if (payload.optBoolean("double", false)) {
            dispatchTap(x, y, 45L)
            mainHandler.postDelayed({ dispatchTap(x, y, 45L) }, 95L)
        } else {
            dispatchTap(x, y, 55L)
        }
    }

    private fun handleWheel(payload: JSONObject) {
        wheelAccumX += payload.optDouble("deltaX", 0.0)
        wheelAccumY += payload.optDouble("deltaY", 0.0)
        val now = System.currentTimeMillis()
        if (now - lastWheelAt < 140L) return
        if (abs(wheelAccumX) < 18.0 && abs(wheelAccumY) < 18.0) return

        lastWheelAt = now
        val dx = wheelAccumX
        val dy = wheelAccumY
        wheelAccumX = 0.0
        wheelAccumY = 0.0

        val (w, h) = screenSize()
        val cx = w * 0.5f
        val cy = h * 0.5f
        val spanY = (h * 0.24f)
        val spanX = (w * 0.24f)
        val path = Path().apply {
            moveTo(cx, cy)
            if (abs(dy) >= abs(dx)) {
                // Wheel down -> swipe finger UP to scroll content downward.
                val targetY = (cy + if (dy > 0) -spanY else spanY).coerceIn(40f, (h - 40).toFloat())
                lineTo(cx, targetY)
            } else {
                val targetX = (cx + if (dx > 0) -spanX else spanX).coerceIn(40f, (w - 40).toFloat())
                lineTo(targetX, cy)
            }
        }
        val stroke = GestureDescription.StrokeDescription(path, 0L, 180L)
        dispatchGesture(GestureDescription.Builder().addStroke(stroke).build(), null, null)
    }

    private fun dispatchTap(x: Float, y: Float, durationMs: Long) {
        val path = Path().apply { moveTo(x, y) }
        val stroke = GestureDescription.StrokeDescription(path, 0L, durationMs)
        dispatchGesture(GestureDescription.Builder().addStroke(stroke).build(), null, null)
    }

    private fun dispatchPathStroke(points: List<Pair<Float, Float>>, durationMs: Long) {
        if (points.size < 2) return
        val path = Path().apply {
            moveTo(points[0].first, points[0].second)
            for (i in 1 until points.size) {
                lineTo(points[i].first, points[i].second)
            }
        }
        val stroke = GestureDescription.StrokeDescription(path, 0L, durationMs)
        dispatchGesture(GestureDescription.Builder().addStroke(stroke).build(), null, null)
    }

    private fun findFocusedEditable(): AccessibilityNodeInfo? {
        val root = rootInActiveWindow ?: return null
        val focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
        if (focused != null && focused.isEditable) return focused
        return findFirstEditable(root)
    }

    private fun findFirstEditable(node: AccessibilityNodeInfo?): AccessibilityNodeInfo? {
        if (node == null) return null
        if (node.isEditable && node.isFocused) return node
        for (i in 0 until node.childCount) {
            val res = findFirstEditable(node.getChild(i))
            if (res != null) return res
        }
        return null
    }

    private fun currentEditableText(node: AccessibilityNodeInfo): String {
        if (node.isShowingHintText) return ""
        return node.text?.toString() ?: ""
    }

    private fun setNodeText(node: AccessibilityNodeInfo, nextText: String) {
        val args = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, nextText)
        }
        node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
    }

    private fun insertText(rawText: String) {
        val text = rawText.take(200)
        if (text.isEmpty()) return
        val node = findFocusedEditable() ?: return
        val current = currentEditableText(node)
        setNodeText(node, current + text)
    }

    private fun deleteLastChar() {
        val node = findFocusedEditable() ?: return
        val current = currentEditableText(node)
        if (current.isNotEmpty()) {
            setNodeText(node, current.dropLast(1))
        }
    }

    private fun triggerEnter() {
        val node = findFocusedEditable() ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val entered = node.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id)
            if (entered) return
        }
        insertText("\n")
    }

    private fun handleKeyDown(code: String) {
        if (code in setOf("ShiftLeft", "ShiftRight", "ControlLeft", "ControlRight", "MetaLeft", "MetaRight", "AltLeft", "AltRight")) {
            heldModifiers.add(code)
            return
        }
        val ctrlOrMeta = heldModifiers.any { it.startsWith("Control") || it.startsWith("Meta") }
        val shift = heldModifiers.any { it.startsWith("Shift") }
        dispatchKey(code, ctrlOrMeta, shift)
    }

    private fun handleKeyTap(payload: JSONObject) {
        val code = payload.optString("code", "")
        val mods = payload.optJSONArray("modifiers")
        var ctrlOrMeta = false
        var shift = false
        if (mods != null) {
            for (i in 0 until mods.length()) {
                val m = mods.optString(i, "")
                if (m.startsWith("Control") || m.startsWith("Meta")) ctrlOrMeta = true
                if (m.startsWith("Shift")) shift = true
            }
        }
        dispatchKey(code, ctrlOrMeta, shift)
    }

    private fun dispatchKey(code: String, ctrlOrMeta: Boolean, shift: Boolean) {
        if (ctrlOrMeta) {
            val node = findFocusedEditable()
            when (code) {
                "KeyV" -> {
                    val clip = (getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager)
                        .primaryClip?.getItemAt(0)?.coerceToText(this)?.toString()
                    if (!clip.isNullOrEmpty() && node != null) {
                        val pasted = node.performAction(AccessibilityNodeInfo.ACTION_PASTE)
                        if (!pasted) insertText(clip)
                    }
                    return
                }
                "KeyC" -> {
                    node?.performAction(AccessibilityNodeInfo.ACTION_COPY)
                    return
                }
                "KeyA" -> {
                    if (node != null) {
                        val args = Bundle().apply {
                            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, 0)
                            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, currentEditableText(node).length)
                        }
                        node.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, args)
                    }
                    return
                }
            }
        }

        when (code) {
            "Backspace" -> deleteLastChar()
            "Enter", "NumpadEnter" -> triggerEnter()
            "Escape" -> performGlobalAction(GLOBAL_ACTION_BACK)
            "Tab" -> insertText("    ")
            else -> {
                val ch = ProtocolUtils.domCodeToChar(code, shift)
                if (ch != null) insertText(ch.toString())
            }
        }
    }
}
