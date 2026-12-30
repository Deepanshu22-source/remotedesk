package com.remotedesk.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.ImageReader
import android.media.MediaRecorder
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Base64
import android.util.DisplayMetrics
import android.view.WindowManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import io.socket.client.Ack
import io.socket.client.IO
import io.socket.client.Socket
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

data class IncomingRequestInfo(
    val requestId: String,
    val controllerName: String,
)

data class HostUiState(
    val connectedToServer: Boolean = false,
    val isHosting: Boolean = false,
    val sessionActive: Boolean = false,
    val deviceId: String = "",
    val pin: String = "",
    val peerName: String = "",
    val allowControl: Boolean = false,
    val paused: Boolean = false,
    val hasSystemAudio: Boolean = false,
    val systemAudioMuted: Boolean = false,
    val micEnabled: Boolean = false,
    val speakerMuted: Boolean = false,
    val peerMicEnabled: Boolean = false,
    val pendingRequest: IncomingRequestInfo? = null,
    val statusNote: String = "Ready",
)

class ScreenHostService : Service() {

    companion object {
        const val SIGNALING_URL = "https://remotedesk-signal-server.onrender.com"
        const val CHANNEL_ID = "remotedesk_host_channel"
        const val NOTIFICATION_ID = 4201
        const val PREFS_NAME = "remotedesk_android_prefs"

        const val ACTION_START = "com.remotedesk.android.action.START"
        const val ACTION_STOP = "com.remotedesk.android.action.STOP"
        const val ACTION_REGEN_PIN = "com.remotedesk.android.action.REGEN_PIN"
        const val ACTION_RESPOND = "com.remotedesk.android.action.RESPOND"
        const val ACTION_TOGGLE_PAUSE = "com.remotedesk.android.action.TOGGLE_PAUSE"
        const val ACTION_TOGGLE_SOUND = "com.remotedesk.android.action.TOGGLE_SOUND"
        const val ACTION_TOGGLE_MIC = "com.remotedesk.android.action.TOGGLE_MIC"
        const val ACTION_TOGGLE_SPEAKER = "com.remotedesk.android.action.TOGGLE_SPEAKER"
        const val ACTION_DISCONNECT = "com.remotedesk.android.action.DISCONNECT"
        const val ACTION_UPDATE_UNATTENDED = "com.remotedesk.android.action.UPDATE_UNATTENDED"

        const val EXTRA_RESULT_CODE = "result_code"
        const val EXTRA_RESULT_DATA = "result_data"
        const val EXTRA_REQUEST_ID = "request_id"
        const val EXTRA_ACCEPTED = "accepted"
        const val EXTRA_ALLOW_CONTROL = "allow_control"
        const val EXTRA_UNATTENDED_ENABLED = "unattended_enabled"
        const val EXTRA_UNATTENDED_PASSWORD = "unattended_password"

        private const val SAMPLE_RATE = 16000
        private const val AUDIO_CHUNK_SAMPLES = 2048

        @Volatile
        var currentState: HostUiState = HostUiState()
            private set

        private val listeners = CopyOnWriteArraySet<(HostUiState) -> Unit>()
        private val mainHandler = Handler(Looper.getMainLooper())

        fun addListener(listener: (HostUiState) -> Unit) {
            listeners.add(listener)
            listener(currentState)
        }

        fun removeListener(listener: (HostUiState) -> Unit) {
            listeners.remove(listener)
        }

        private fun publishState(next: HostUiState) {
            currentState = next
            mainHandler.post {
                for (l in listeners) {
                    l(next)
                }
            }
        }
    }

    private var socket: Socket? = null
    private var mediaProjection: MediaProjection? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var imageReader: ImageReader? = null
    private var captureThread: HandlerThread? = null
    private var captureHandler: Handler? = null
    private var wakeLock: PowerManager.WakeLock? = null

    private var sessionId: String? = null
    private var rejoinToken: String = ""
    private var keepAliveTick: Int = 0
    private var captureWidth = 720
    private var captureHeight = 1280
    private var captureDpi = 320

    private val keepAliveRunnable = object : Runnable {
        override fun run() {
            val sock = socket
            if (currentState.isHosting) {
                keepAliveTick += 1
                if (sock?.connected() == true && sessionId == null && currentState.deviceId.isNotEmpty()) {
                    sock.emit("host:heartbeat", JSONObject().apply { put("deviceId", currentState.deviceId) })
                }
                if (keepAliveTick % 8 == 0) { // Every ~4 min keeps Render warm during hosting/sessions
                    Thread {
                        try {
                            val conn = (URL("$SIGNALING_URL/health").openConnection() as HttpURLConnection).apply {
                                connectTimeout = 5000
                                readTimeout = 5000
                                requestMethod = "GET"
                            }
                            conn.responseCode
                            conn.disconnect()
                        } catch (_: Throwable) {}
                    }.start()
                }
                mainHandler.postDelayed(this, 30_000L)
            }
        }
    }

    private val frameSeq = AtomicInteger(0)
    private val ackedSeq = AtomicInteger(0)
    private val lastAckAt = AtomicLong(0L)
    private val lastFrameSentAt = AtomicLong(0L)
    private val audioSeq = AtomicInteger(0)
    private val duckUntilMs = AtomicLong(0L)
    private val streamingActive = AtomicBoolean(false)

    private var peerListening = false
    private var systemAudioRecord: AudioRecord? = null
    private var systemAudioThread: Thread? = null
    private var micRecord: AudioRecord? = null
    private var micThread: Thread? = null
    private var audioTrack: AudioTrack? = null
    private val audioMixLock = Any()

    private val projectionCallback = object : MediaProjection.Callback() {
        override fun onStop() {
            stopHostingInternal("Screen sharing stopped by Android.")
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> {
                val resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED)
                @Suppress("DEPRECATION")
                val data = intent.getParcelableExtra<Intent>(EXTRA_RESULT_DATA)
                if (resultCode == Activity.RESULT_OK && data != null) {
                    startHostingInternal(resultCode, data)
                } else {
                    stopSelf()
                }
            }
            ACTION_STOP -> stopHostingInternal("Stopped sharing.")
            ACTION_REGEN_PIN -> regeneratePin()
            ACTION_RESPOND -> {
                val reqId = intent.getStringExtra(EXTRA_REQUEST_ID) ?: ""
                val accepted = intent.getBooleanExtra(EXTRA_ACCEPTED, false)
                val allowControl = intent.getBooleanExtra(EXTRA_ALLOW_CONTROL, false) &&
                    RemoteAccessibilityService.isEnabled(this)
                respondToRequest(reqId, accepted, allowControl)
            }
            ACTION_TOGGLE_PAUSE -> togglePause()
            ACTION_TOGGLE_SOUND -> toggleSystemAudio()
            ACTION_TOGGLE_MIC -> toggleMic()
            ACTION_TOGGLE_SPEAKER -> toggleSpeaker()
            ACTION_DISCONNECT -> disconnectSession("Host stopped sharing")
            ACTION_UPDATE_UNATTENDED -> {
                val enabled = intent.getBooleanExtra(EXTRA_UNATTENDED_ENABLED, false)
                val pw = intent.getStringExtra(EXTRA_UNATTENDED_PASSWORD) ?: ""
                updateUnattended(enabled, pw)
            }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        stopHostingInternal("Service destroyed.")
        super.onDestroy()
    }

    private fun hasRecordAudioPermission(): Boolean {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val ch = NotificationChannel(
                CHANNEL_ID,
                "RemoteDesk Screen Sharing",
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = "Visible notification while your phone screen is being shared."
            }
            nm.createNotificationChannel(ch)
        }
    }

    private fun buildNotification(text: String): Notification {
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val stopIntent = PendingIntent.getService(
            this,
            1,
            Intent(this, ScreenHostService::class.java).apply { action = ACTION_STOP },
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_upload_done)
            .setContentTitle("RemoteDesk")
            .setContentText(text)
            .setOngoing(true)
            .setContentIntent(openIntent)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Stop Sharing", stopIntent)
            .build()
    }

    private fun updateNotification(text: String) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(NOTIFICATION_ID, buildNotification(text))
    }

    private fun startForegroundProperly(text: String) {
        val notification = buildNotification(text)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            var type = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            if (hasRecordAudioPermission()) {
                type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            }
            startForeground(NOTIFICATION_ID, notification, type)
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun startHostingInternal(resultCode: Int, data: Intent) {
        try {
            stopCaptureResources()
            startForegroundProperly("Starting screen sharing…")

            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            if (wakeLock == null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "RemoteDesk::HostWakeLock")
            }
            wakeLock?.let { if (!it.isHeld) it.acquire(4 * 60 * 60 * 1000L) }

            val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
            val projection = mpm.getMediaProjection(resultCode, data)
            if (projection == null) {
                stopHostingInternal("Android denied screen capture.")
                return
            }
            mediaProjection = projection

            captureThread = HandlerThread("RemoteDeskCapture").apply { start() }
            captureHandler = Handler(captureThread!!.looper)
            // Mandatory on Android 14/15: register callback BEFORE createVirtualDisplay.
            projection.registerCallback(projectionCallback, mainHandler)

            val wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
            val realW: Int
            val realH: Int
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val bounds = wm.currentWindowMetrics.bounds
                realW = bounds.width()
                realH = bounds.height()
                captureDpi = resources.displayMetrics.densityDpi
            } else {
                val dm = DisplayMetrics()
                @Suppress("DEPRECATION")
                wm.defaultDisplay.getRealMetrics(dm)
                realW = dm.widthPixels
                realH = dm.heightPixels
                captureDpi = dm.densityDpi
            }
            val (scaledW, scaledH) = ProtocolUtils.computeScaledSize(realW, realH, 1080)
            captureWidth = scaledW
            captureHeight = scaledH

            imageReader = ImageReader.newInstance(captureWidth, captureHeight, PixelFormat.RGBA_8888, 2)
            imageReader!!.setOnImageAvailableListener({ reader ->
                handleImageAvailable(reader)
            }, captureHandler)

            virtualDisplay = projection.createVirtualDisplay(
                "RemoteDeskScreen",
                captureWidth,
                captureHeight,
                captureDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                imageReader!!.surface,
                null,
                captureHandler,
            )

            val hasSysAudio = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && hasRecordAudioPermission()
            val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val savedId = prefs.getString("deviceId", "") ?: ""
            val pin = ProtocolUtils.generateLocalPin()

            publishState(
                currentState.copy(
                    isHosting = true,
                    deviceId = savedId,
                    pin = pin,
                    hasSystemAudio = hasSysAudio,
                    systemAudioMuted = !hasSysAudio,
                    micEnabled = false,
                    speakerMuted = false,
                    statusNote = "Connecting to server…",
                ),
            )
            updateNotification("Waiting for remote connection…")
            keepAliveTick = 0
            mainHandler.removeCallbacks(keepAliveRunnable)
            mainHandler.postDelayed(keepAliveRunnable, 30_000L)
            connectSocket(savedId, pin)
        } catch (e: Throwable) {
            stopHostingInternal("Could not start hosting: ${e.message ?: "error"}")
        }
    }

    private fun connectSocket(preferredDeviceId: String, pin: String) {
        socket?.disconnect()
        socket?.off()

        val opts = IO.Options().apply {
            transports = arrayOf("websocket", "polling")
            reconnection = true
            reconnectionDelay = 1500
        }
        val sock = IO.socket(SIGNALING_URL, opts)
        socket = sock

        sock.on(Socket.EVENT_CONNECT) {
            val activeSid = sessionId
            val activeToken = rejoinToken
            if (activeSid != null && activeToken.isNotEmpty()) {
                publishState(currentState.copy(connectedToServer = true, statusNote = "Restoring active session…"))
                val payload = JSONObject().apply {
                    put("sessionId", activeSid)
                    put("role", "host")
                    put("rejoinToken", activeToken)
                }
                sock.emit("session:rejoin", payload, Ack { ackArgs ->
                    val ack = ackArgs.firstOrNull() as? JSONObject
                    if (ack?.optBoolean("ok") == true) {
                        publishState(currentState.copy(statusNote = "Sharing live (reconnected)"))
                    } else {
                        cleanupActiveSession("Session expired while offline")
                        registerHost(sock, preferredDeviceId.ifEmpty { currentState.deviceId }, pin.ifEmpty { currentState.pin })
                    }
                })
                return@on
            }
            publishState(currentState.copy(connectedToServer = true, statusNote = "Registering phone…"))
            registerHost(sock, preferredDeviceId.ifEmpty { currentState.deviceId }, pin.ifEmpty { currentState.pin })
        }

        sock.on(Socket.EVENT_DISCONNECT) {
            publishState(currentState.copy(connectedToServer = false, statusNote = "Reconnecting…"))
        }

        sock.on("host:incoming-request") { args ->
            val obj = args.firstOrNull() as? JSONObject ?: return@on
            if (sessionId != null) return@on
            val reqId = obj.optString("requestId", "")
            val name = obj.optString("controllerName", "Remote Device")
            publishState(
                currentState.copy(
                    pendingRequest = IncomingRequestInfo(reqId, name),
                    statusNote = "Incoming request from $name",
                ),
            )
            updateNotification("Connection request from $name")
        }

        sock.on("host:request-cancelled") {
            publishState(currentState.copy(pendingRequest = null, statusNote = "Waiting for peer…"))
        }

        sock.on("session:approved") { args ->
            val obj = args.firstOrNull() as? JSONObject ?: return@on
            if (obj.optString("role") != "host") return@on
            val sid = obj.optString("sessionId", "")
            val token = obj.optString("rejoinToken", "")
            val peer = obj.optString("peerName", "Controller")
            val allowCtrl = obj.optBoolean("allowControl", false) && RemoteAccessibilityService.isEnabled(this)

            sessionId = sid
            rejoinToken = token
            peerListening = false
            frameSeq.set(0)
            ackedSeq.set(0)
            lastAckAt.set(System.currentTimeMillis())
            streamingActive.set(true)

            publishState(
                currentState.copy(
                    sessionActive = true,
                    peerName = peer,
                    allowControl = allowCtrl,
                    paused = false,
                    micEnabled = false, // Always starts OFF on every session
                    speakerMuted = false,
                    peerMicEnabled = false,
                    pendingRequest = null,
                    statusNote = "Sharing live with $peer",
                ),
            )
            updateNotification("Sharing live with $peer — tap Stop to end")
            broadcastAudioStatus()
            startSystemAudioCaptureIfReady()
        }

        sock.on("webrtc:fallback-ack") { args ->
            val obj = args.firstOrNull() as? JSONObject ?: return@on
            if (obj.optString("sessionId") != sessionId) return@on
            val seq = obj.optInt("seq", 0)
            ackedSeq.updateAndGet { prev -> maxOf(prev, seq) }
            lastAckAt.set(System.currentTimeMillis())
        }

        sock.on("webrtc:fallback-control") { args ->
            val obj = args.firstOrNull() as? JSONObject ?: return@on
            if (obj.optString("sessionId") != sessionId) return@on
            val payload = obj.optJSONObject("payload") ?: return@on
            handleControlPayload(payload)
        }

        sock.on("webrtc:fallback-audio") { args ->
            val obj = args.firstOrNull() as? JSONObject ?: return@on
            if (obj.optString("sessionId") != sessionId) return@on
            if (currentState.speakerMuted) return@on
            val pcmB64 = obj.optString("pcm16", "")
            if (pcmB64.isEmpty()) return@on
            val samples = ProtocolUtils.decodePcm16Base64(pcmB64)
            if (samples.isEmpty()) return@on
            if (ProtocolUtils.computeRmsShort(samples) >= 0.008) {
                duckUntilMs.set(System.currentTimeMillis() + 320L)
            }
            playIncomingPcm(samples, obj.optInt("sampleRate", SAMPLE_RATE))
        }

        sock.on("session:ended") { args ->
            val obj = args.firstOrNull() as? JSONObject
            val reason = obj?.optString("reason", "Peer disconnected") ?: "Peer disconnected"
            cleanupActiveSession(reason)
        }

        sock.connect()
    }

    private fun registerHost(sock: Socket, preferredId: String, pin: String) {
        val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val unattendedEnabled = prefs.getBoolean("unattendedEnabled", false)
        val unattendedPassword = prefs.getString("unattendedPassword", "") ?: ""
        val hostName = "${Build.MANUFACTURER.replaceFirstChar { it.uppercase() }} ${Build.MODEL}".trim()

        val payload = JSONObject().apply {
            put("deviceId", preferredId)
            put("pin", pin)
            put("hostName", hostName)
            put("hostPlatform", "android")
            put("platform", "android")
            put("unattendedEnabled", unattendedEnabled)
            put("unattendedPassword", unattendedPassword)
            put("unattendedAllowControl", RemoteAccessibilityService.isEnabled(this@ScreenHostService))
        }

        sock.emit("host:register", payload, Ack { ackArgs ->
            val ack = ackArgs.firstOrNull() as? JSONObject
            if (ack?.optBoolean("ok") == true) {
                val assignedId = ack.optString("deviceId", preferredId)
                val assignedPin = ack.optString("pin", pin)
                prefs.edit().putString("deviceId", assignedId).apply()
                publishState(
                    currentState.copy(
                        isHosting = true,
                        deviceId = assignedId,
                        pin = assignedPin,
                        statusNote = "Ready — share Access ID & PIN",
                    ),
                )
            } else {
                publishState(currentState.copy(statusNote = ack?.optString("error") ?: "Registration failed"))
            }
        })
    }

    private fun handleControlPayload(payload: JSONObject) {
        val type = payload.optString("type", "")
        if (type == "viewer-audio-state") {
            peerListening = payload.optBoolean("listening", false)
            val peerMic = payload.optBoolean("micEnabled", false)
            publishState(currentState.copy(peerMicEnabled = peerMic))
            return
        }
        if (!currentState.allowControl || currentState.paused) return

        when (type) {
            "clipboard-push" -> {
                val text = payload.optString("text", "")
                if (text.isNotEmpty()) {
                    mainHandler.post {
                        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                        cm.setPrimaryClip(ClipData.newPlainText("RemoteDesk", text))
                    }
                }
            }
            "clipboard-pull" -> {
                mainHandler.post {
                    val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    val text = cm.primaryClip?.getItemAt(0)?.coerceToText(this)?.toString() ?: ""
                    sendControl(JSONObject().apply {
                        put("type", "clipboard-data")
                        put("text", text)
                    })
                }
            }
            else -> RemoteAccessibilityService.instance?.handleControlEvent(payload)
        }
    }

    private fun handleImageAvailable(reader: ImageReader) {
        val image = try {
            reader.acquireLatestImage()
        } catch (_: Throwable) {
            null
        } ?: return

        try {
            if (!streamingActive.get() || sessionId == null || socket?.connected() != true) return
            val now = System.currentTimeMillis()
            if (now - lastFrameSentAt.get() < 80L) return // ~12 FPS cap
            if (frameSeq.get() - ackedSeq.get() > 2 && now - lastAckAt.get() < 1500L) return

            val bitmap = if (currentState.paused) {
                createPausedBitmap(captureWidth, captureHeight)
            } else {
                val plane = image.planes[0]
                val buffer = plane.buffer
                val pixelStride = plane.pixelStride
                val rowStride = plane.rowStride
                val rowPadding = rowStride - pixelStride * image.width
                val paddedWidth = image.width + rowPadding / pixelStride
                val raw = Bitmap.createBitmap(paddedWidth, image.height, Bitmap.Config.ARGB_8888)
                raw.copyPixelsFromBuffer(buffer)
                if (rowPadding == 0) {
                    raw
                } else {
                    val cropped = Bitmap.createBitmap(raw, 0, 0, image.width, image.height)
                    raw.recycle()
                    cropped
                }
            }

            val baos = ByteArrayOutputStream()
            bitmap.compress(Bitmap.CompressFormat.JPEG, 62, baos)
            bitmap.recycle()
            val b64 = Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP)
            val seq = frameSeq.incrementAndGet()
            lastFrameSentAt.set(now)

            socket?.emit(
                "webrtc:fallback-frame",
                JSONObject().apply {
                    put("sessionId", sessionId)
                    put("seq", seq)
                    put("width", captureWidth)
                    put("height", captureHeight)
                    put("dataUrl", "data:image/jpeg;base64,$b64")
                },
            )
        } catch (_: Throwable) {
            // Skip malformed frame safely.
        } finally {
            try { image.close() } catch (_: Throwable) {}
        }
    }

    private fun createPausedBitmap(w: Int, h: Int): Bitmap {
        val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        val c = Canvas(bmp)
        c.drawColor(Color.parseColor("#0b1120"))
        val p = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.parseColor("#fcd34d")
            textAlign = Paint.Align.CENTER
            textSize = (w * 0.055f).coerceIn(24f, 52f)
            isFakeBoldText = true
        }
        c.drawText("Phone Paused Sharing", w / 2f, h / 2f, p)
        return bmp
    }

    @SuppressLint("MissingPermission")
    private fun startSystemAudioCaptureIfReady() {
        stopSystemAudioCapture()
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
        if (!hasRecordAudioPermission() || mediaProjection == null) return
        val sid = sessionId ?: return

        try {
            val config = AudioPlaybackCaptureConfiguration.Builder(mediaProjection!!)
                .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                .addMatchingUsage(AudioAttributes.USAGE_GAME)
                .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
                .build()
            val format = AudioFormat.Builder()
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setSampleRate(SAMPLE_RATE)
                .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                .build()
            val minBuf = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            val recorder = AudioRecord.Builder()
                .setAudioFormat(format)
                .setBufferSizeInBytes(maxOf(minBuf, AUDIO_CHUNK_SAMPLES * 4))
                .setAudioPlaybackCaptureConfig(config)
                .build()
            recorder.startRecording()
            systemAudioRecord = recorder

            systemAudioThread = Thread({
                val buf = ShortArray(AUDIO_CHUNK_SAMPLES)
                while (streamingActive.get() && sessionId == sid && systemAudioRecord === recorder) {
                    val read = recorder.read(buf, 0, buf.size)
                    if (read <= 0) continue
                    if (currentState.paused || currentState.systemAudioMuted || !peerListening) continue
                    if (System.currentTimeMillis() < duckUntilMs.get()) continue
                    emitAudioChunkIfLoud(sid, buf, read)
                }
            }, "RemoteDeskSysAudio").apply { start() }
        } catch (_: Throwable) {
            publishState(currentState.copy(hasSystemAudio = false, systemAudioMuted = true))
        }
    }

    private fun stopSystemAudioCapture() {
        val rec = systemAudioRecord
        systemAudioRecord = null
        systemAudioThread?.interrupt()
        systemAudioThread = null
        if (rec != null) {
            try { rec.stop() } catch (_: Throwable) {}
            try { rec.release() } catch (_: Throwable) {}
        }
    }

    @SuppressLint("MissingPermission")
    private fun startMicCapture() {
        stopMicCapture()
        if (!hasRecordAudioPermission()) {
            publishState(currentState.copy(statusNote = "Allow Microphone permission first."))
            return
        }
        val sid = sessionId ?: return
        try {
            val minBuf = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            val rec = AudioRecord(
                MediaRecorder.AudioSource.VOICE_COMMUNICATION,
                SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                maxOf(minBuf, AUDIO_CHUNK_SAMPLES * 4),
            )
            rec.startRecording()
            micRecord = rec
            publishState(currentState.copy(micEnabled = true, statusNote = "Phone mic ON"))
            broadcastAudioStatus()

            micThread = Thread({
                val buf = ShortArray(AUDIO_CHUNK_SAMPLES)
                while (streamingActive.get() && sessionId == sid && micRecord === rec) {
                    val read = rec.read(buf, 0, buf.size)
                    if (read <= 0) continue
                    if (currentState.paused || !currentState.micEnabled || !peerListening) continue
                    emitAudioChunkIfLoud(sid, buf, read)
                }
            }, "RemoteDeskMic").apply { start() }
        } catch (e: Throwable) {
            stopMicCapture()
            publishState(currentState.copy(micEnabled = false, statusNote = "Mic error: ${e.message}"))
        }
    }

    private fun stopMicCapture() {
        val rec = micRecord
        micRecord = null
        micThread?.interrupt()
        micThread = null
        if (rec != null) {
            try { rec.stop() } catch (_: Throwable) {}
            try { rec.release() } catch (_: Throwable) {}
        }
    }

    private fun emitAudioChunkIfLoud(sid: String, samples: ShortArray, count: Int) {
        if (ProtocolUtils.computeRmsShort(samples, count) < 0.0012) return
        val b64 = ProtocolUtils.encodePcm16Base64(samples, count)
        if (b64.isEmpty()) return
        synchronized(audioMixLock) {
            socket?.emit(
                "webrtc:fallback-audio",
                JSONObject().apply {
                    put("sessionId", sid)
                    put("seq", audioSeq.incrementAndGet())
                    put("sampleRate", SAMPLE_RATE)
                    put("pcm16", b64)
                },
            )
        }
    }

    private fun playIncomingPcm(samples: ShortArray, sampleRate: Int) {
        val rate = sampleRate.coerceIn(8000, 48000)
        if (audioTrack == null) {
            val minBuf = AudioTrack.getMinBufferSize(rate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
            audioTrack = AudioTrack.Builder()
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build(),
                )
                .setAudioFormat(
                    AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(rate)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                        .build(),
                )
                .setBufferSizeInBytes(maxOf(minBuf, AUDIO_CHUNK_SAMPLES * 4))
                .setTransferMode(AudioTrack.MODE_STREAM)
                .build().apply { play() }
        }
        try {
            audioTrack?.write(samples, 0, samples.size)
        } catch (_: Throwable) {}
    }

    private fun stopAudioPlayback() {
        val tr = audioTrack
        audioTrack = null
        if (tr != null) {
            try { tr.stop() } catch (_: Throwable) {}
            try { tr.release() } catch (_: Throwable) {}
        }
    }

    private fun sendControl(payload: JSONObject) {
        val sid = sessionId ?: return
        socket?.emit(
            "webrtc:fallback-control",
            JSONObject().apply {
                put("sessionId", sid)
                put("payload", payload)
            },
        )
    }

    private fun broadcastAudioStatus() {
        sendControl(
            JSONObject().apply {
                put("type", "audio-status")
                put("hasAudio", true)
                put("hasSystemAudio", currentState.hasSystemAudio)
                put("systemAudioMuted", currentState.systemAudioMuted || !currentState.hasSystemAudio)
                put("hostMicEnabled", currentState.micEnabled && !currentState.paused)
                put("hostSpeakerMuted", currentState.speakerMuted)
            },
        )
    }

    private fun respondToRequest(requestId: String, accepted: Boolean, allowControl: Boolean) {
        socket?.emit(
            "host:respond-request",
            JSONObject().apply {
                put("requestId", requestId)
                put("accepted", accepted)
                put("allowControl", allowControl)
            },
        )
        if (!accepted) {
            publishState(currentState.copy(pendingRequest = null, statusNote = "Request declined."))
        }
    }

    private fun regeneratePin() {
        val newPin = ProtocolUtils.generateLocalPin()
        socket?.emit("host:update-pin", JSONObject().apply { put("pin", newPin) })
        publishState(currentState.copy(pin = newPin, statusNote = "New PIN generated."))
    }

    private fun updateUnattended(enabled: Boolean, password: String) {
        val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        prefs.edit()
            .putBoolean("unattendedEnabled", enabled)
            .putString("unattendedPassword", if (enabled) password else "")
            .apply()
        if (socket?.connected() == true) {
            socket?.emit(
                "host:update-unattended",
                JSONObject().apply {
                    put("enabled", enabled)
                    put("password", password)
                    put("allowControl", RemoteAccessibilityService.isEnabled(this@ScreenHostService))
                },
            )
        }
    }

    private fun togglePause() {
        if (sessionId == null) return
        val nextPaused = !currentState.paused
        publishState(currentState.copy(paused = nextPaused, statusNote = if (nextPaused) "Paused" else "Sharing live"))
        socket?.emit(
            "host:session-state",
            JSONObject().apply {
                put("paused", nextPaused)
                put("allowControl", currentState.allowControl)
            },
        )
        broadcastAudioStatus()
    }

    private fun toggleSystemAudio() {
        if (!currentState.hasSystemAudio) return
        publishState(currentState.copy(systemAudioMuted = !currentState.systemAudioMuted))
        broadcastAudioStatus()
    }

    private fun toggleMic() {
        if (sessionId == null) return
        if (currentState.micEnabled || micRecord != null) {
            stopMicCapture()
            publishState(currentState.copy(micEnabled = false, statusNote = "Phone mic OFF"))
            broadcastAudioStatus()
        } else {
            startMicCapture()
        }
    }

    private fun toggleSpeaker() {
        val nextMuted = !currentState.speakerMuted
        publishState(currentState.copy(speakerMuted = nextMuted))
        broadcastAudioStatus()
    }

    private fun disconnectSession(reason: String) {
        if (sessionId != null) {
            socket?.emit("session:end", JSONObject().apply { put("reason", reason) })
        }
        cleanupActiveSession(reason)
    }

    private fun cleanupActiveSession(note: String) {
        streamingActive.set(false)
        sessionId = null
        rejoinToken = ""
        peerListening = false
        stopSystemAudioCapture()
        stopMicCapture()
        stopAudioPlayback()
        publishState(
            currentState.copy(
                sessionActive = false,
                peerName = "",
                allowControl = false,
                paused = false,
                micEnabled = false,
                speakerMuted = false,
                peerMicEnabled = false,
                pendingRequest = null,
                statusNote = note,
            ),
        )
        if (currentState.isHosting) {
            updateNotification("Waiting for remote connection…")
        }
    }

    private fun stopCaptureResources() {
        streamingActive.set(false)
        stopSystemAudioCapture()
        stopMicCapture()
        stopAudioPlayback()
        try { virtualDisplay?.release() } catch (_: Throwable) {}
        virtualDisplay = null
        try { imageReader?.close() } catch (_: Throwable) {}
        imageReader = null
        try { mediaProjection?.unregisterCallback(projectionCallback) } catch (_: Throwable) {}
        try { mediaProjection?.stop() } catch (_: Throwable) {}
        mediaProjection = null
        captureThread?.quitSafely()
        captureThread = null
        captureHandler = null
    }

    private fun stopHostingInternal(note: String) {
        mainHandler.removeCallbacks(keepAliveRunnable)
        sessionId?.let {
            socket?.emit("session:end", JSONObject().apply { put("reason", note) })
        }
        socket?.emit("host:unregister", JSONObject())
        socket?.disconnect()
        socket?.off()
        socket = null
        sessionId = null
        rejoinToken = ""
        stopCaptureResources()
        wakeLock?.let { if (it.isHeld) it.release() }
        publishState(
            HostUiState(
                deviceId = currentState.deviceId,
                pin = currentState.pin,
                statusNote = note,
            ),
        )
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }
}
