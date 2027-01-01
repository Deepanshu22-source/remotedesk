package com.remotedesk.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.DownloadListener
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat

class MainActivity : AppCompatActivity() {

    private lateinit var hostScroll: ScrollView
    private lateinit var webViewContainer: FrameLayout
    private var webView: WebView? = null

    private lateinit var tabHostBtn: Button
    private lateinit var tabControlBtn: Button

    private lateinit var statusPill: TextView
    private lateinit var accBadge: TextView
    private lateinit var accHint: TextView
    private lateinit var btnHostToggle: Button
    private lateinit var codeArea: LinearLayout
    private lateinit var tvDeviceId: TextView
    private lateinit var tvPin: TextView
    private lateinit var tvStatusNote: TextView

    private lateinit var activeBar: LinearLayout
    private lateinit var tvPeerLabel: TextView
    private lateinit var btnSound: Button
    private lateinit var btnMic: Button
    private lateinit var btnSpeaker: Button
    private lateinit var btnPause: Button

    private lateinit var chkUnattended: CheckBox
    private lateinit var etUnattendedPw: EditText

    private var fileUploadCallback: ValueCallback<Array<Uri>>? = null
    private var shownRequestId: String? = null
    private var approvalDialog: AlertDialog? = null

    private val captureLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        if (result.resultCode == Activity.RESULT_OK && result.data != null) {
            val svc = Intent(this, ScreenHostService::class.java).apply {
                action = ScreenHostService.ACTION_START
                putExtra(ScreenHostService.EXTRA_RESULT_CODE, result.resultCode)
                putExtra(ScreenHostService.EXTRA_RESULT_DATA, result.data)
            }
            ContextCompat.startForegroundService(this, svc)
        } else {
            Toast.makeText(this, "Screen sharing cancelled.", Toast.LENGTH_SHORT).show()
        }
    }

    private val permLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) {
        launchMediaProjectionPrompt()
    }

    private val micOnlyLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) {
            sendServiceAction(ScreenHostService.ACTION_TOGGLE_MIC)
        } else {
            Toast.makeText(this, "Microphone permission denied.", Toast.LENGTH_SHORT).show()
        }
    }

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val cb = fileUploadCallback ?: return@registerForActivityResult
        fileUploadCallback = null
        val uri = if (result.resultCode == Activity.RESULT_OK) result.data?.data else null
        cb.onReceiveValue(if (uri != null) arrayOf(uri) else null)
    }

    private val hostStateListener: (HostUiState) -> Unit = { st -> renderState(st) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(buildRootView())
        ScreenHostService.addListener(hostStateListener)
    }

    override fun onResume() {
        super.onResume()
        updateAccessibilityCard()
    }

    override fun onDestroy() {
        ScreenHostService.removeListener(hostStateListener)
        approvalDialog?.dismiss()
        webView?.destroy()
        super.onDestroy()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (webViewContainer.visibility == View.VISIBLE && webView?.canGoBack() == true) {
            webView?.goBack()
        } else {
            @Suppress("DEPRECATION")
            super.onBackPressed()
        }
    }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()

    private fun roundedBg(fillHex: String, strokeHex: String? = null, radiusDp: Int = 12): GradientDrawable {
        return GradientDrawable().apply {
            setColor(Color.parseColor(fillHex))
            cornerRadius = dp(radiusDp).toFloat()
            if (strokeHex != null) setStroke(dp(1), Color.parseColor(strokeHex))
        }
    }

    private fun makeCard(): LinearLayout {
        return LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = roundedBg("#292a2d", "#3c4043", 12)
            setPadding(dp(18), dp(18), dp(18), dp(18))
            val lp = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            )
            lp.bottomMargin = dp(14)
            layoutParams = lp
        }
    }

    private fun makeButton(label: String, bgHex: String, textHex: String = "#ffffff"): Button {
        return Button(this).apply {
            text = label
            isAllCaps = false
            textSize = 13.5f
            setTextColor(Color.parseColor(textHex))
            background = roundedBg(bgHex, null, 8)
            setPadding(dp(14), dp(8), dp(14), dp(8))
            minHeight = dp(40)
        }
    }

    private fun buildRootView(): View {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#202124"))
        }

        // Top Header
        val topBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16), dp(12), dp(16), dp(12))
            setBackgroundColor(Color.parseColor("#202124"))
        }
        val title = TextView(this).apply {
            text = "Duo"
            textSize = 19f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#e8eaed"))
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        statusPill = TextView(this).apply {
            text = "Ready"
            textSize = 12f
            setTextColor(Color.parseColor("#9aa0a6"))
            setPadding(dp(10), dp(4), dp(10), dp(4))
            background = roundedBg("#292a2d", "#3c4043", 20)
        }
        topBar.addView(title)
        topBar.addView(statusPill)
        root.addView(topBar)

        // Tab Row
        val tabRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(dp(16), 0, dp(16), dp(10))
        }
        tabHostBtn = makeButton("Share This Phone", "#1a73e8").apply {
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginEnd = dp(6)
            }
            setOnClickListener { switchTab(true) }
        }
        tabControlBtn = makeButton("Control Remote", "#35363a", "#e8eaed").apply {
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginStart = dp(6)
            }
            setOnClickListener { switchTab(false) }
        }
        tabRow.addView(tabHostBtn)
        tabRow.addView(tabControlBtn)
        root.addView(tabRow)

        // Host View
        hostScroll = ScrollView(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0,
                1f,
            )
        }
        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16), dp(4), dp(16), dp(24))
        }

        // Active Session Transparency Bar
        activeBar = makeCard().apply {
            background = roundedBg("#1b3a28", "#81c995", 12)
            visibility = View.GONE
        }
        tvPeerLabel = TextView(this).apply {
            text = "Sharing live"
            textSize = 14f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#81c995"))
        }
        val controlsRow1 = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            val lp = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
            lp.topMargin = dp(10)
            layoutParams = lp
        }
        btnSound = makeButton("Sound On", "#35363a", "#e8eaed").apply {
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dp(6) }
            setOnClickListener { sendServiceAction(ScreenHostService.ACTION_TOGGLE_SOUND) }
        }
        btnMic = makeButton("Mic Off", "#35363a", "#e8eaed").apply {
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dp(6) }
            setOnClickListener {
                if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                    micOnlyLauncher.launch(Manifest.permission.RECORD_AUDIO)
                } else {
                    sendServiceAction(ScreenHostService.ACTION_TOGGLE_MIC)
                }
            }
        }
        btnSpeaker = makeButton("Speaker On", "#35363a", "#e8eaed").apply {
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
            setOnClickListener { sendServiceAction(ScreenHostService.ACTION_TOGGLE_SPEAKER) }
        }
        controlsRow1.addView(btnSound)
        controlsRow1.addView(btnMic)
        controlsRow1.addView(btnSpeaker)

        val controlsRow2 = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            val lp = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
            lp.topMargin = dp(8)
            layoutParams = lp
        }
        btnPause = makeButton("Pause", "#5c4a12", "#fdd663").apply {
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dp(6) }
            setOnClickListener { sendServiceAction(ScreenHostService.ACTION_TOGGLE_PAUSE) }
        }
        val btnDisconnect = makeButton("Stop Session", "#d93025").apply {
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
            setOnClickListener { sendServiceAction(ScreenHostService.ACTION_DISCONNECT) }
        }
        controlsRow2.addView(btnPause)
        controlsRow2.addView(btnDisconnect)
        activeBar.addView(tvPeerLabel)
        activeBar.addView(controlsRow1)
        activeBar.addView(controlsRow2)
        content.addView(activeBar)

        // Accessibility Card
        val accCard = makeCard()
        val accHeader = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val accTitle = TextView(this).apply {
            text = "Touch & Key Control"
            textSize = 15.5f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#e8eaed"))
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        accBadge = TextView(this).apply {
            text = "View Only"
            textSize = 11.5f
            setPadding(dp(8), dp(3), dp(8), dp(3))
            background = roundedBg("#35363a", null, 14)
        }
        accHeader.addView(accTitle)
        accHeader.addView(accBadge)
        accHint = TextView(this).apply {
            textSize = 12.5f
            setTextColor(Color.parseColor("#9aa0a6"))
            setPadding(0, dp(6), 0, dp(10))
        }
        val accBtnRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        val btnOpenAcc = makeButton("Enable Touch Control", "#35363a", "#8ab4f8").apply {
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dp(6) }
            setOnClickListener {
                startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
            }
        }
        val btnAppInfo = makeButton("App Info", "#35363a", "#e8eaed").apply {
            setOnClickListener {
                val i = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                    data = Uri.fromParts("package", packageName, null)
                }
                startActivity(i)
            }
        }
        accBtnRow.addView(btnOpenAcc)
        accBtnRow.addView(btnAppInfo)
        accCard.addView(accHeader)
        accCard.addView(accHint)
        accCard.addView(accBtnRow)
        content.addView(accCard)

        // Share This Phone Card
        val shareCard = makeCard()
        shareCard.addView(TextView(this).apply {
            text = "Share this phone"
            textSize = 16f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#e8eaed"))
        })
        shareCard.addView(TextView(this).apply {
            text = "Generate a one-time code to view or control this Android phone from your Mac, PC, or browser."
            textSize = 12.5f
            setTextColor(Color.parseColor("#9aa0a6"))
            setPadding(0, dp(4), 0, dp(12))
        })
        btnHostToggle = makeButton("Generate Code", "#1a73e8").apply {
            setOnClickListener {
                if (ScreenHostService.currentState.isHosting) {
                    sendServiceAction(ScreenHostService.ACTION_STOP)
                } else {
                    requestPermissionsAndStart()
                }
            }
        }
        shareCard.addView(btnHostToggle)

        codeArea = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            visibility = View.GONE
            setPadding(0, dp(14), 0, 0)
        }
        tvDeviceId = TextView(this).apply {
            text = "--- --- ---"
            textSize = 24f
            typeface = Typeface.MONOSPACE
            setTextColor(Color.parseColor("#e8eaed"))
        }
        tvPin = TextView(this).apply {
            text = "------"
            textSize = 24f
            typeface = Typeface.MONOSPACE
            setTextColor(Color.parseColor("#8ab4f8"))
        }
        val idRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = roundedBg("#202124", "#3c4043", 8)
            setPadding(dp(12), dp(10), dp(12), dp(10))
        }
        idRow.addView(TextView(this).apply {
            text = "ACCESS ID\n"
            textSize = 10.5f
            setTextColor(Color.parseColor("#9aa0a6"))
        })
        idRow.addView(tvDeviceId.apply {
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply { marginStart = dp(10) }
        })
        idRow.addView(makeButton("Copy", "#35363a", "#8ab4f8").apply {
            setOnClickListener { copyText("Access ID", ScreenHostService.currentState.deviceId) }
        })

        val pinRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = roundedBg("#202124", "#3c4043", 8)
            setPadding(dp(12), dp(10), dp(12), dp(10))
            val lp = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
            lp.topMargin = dp(8)
            layoutParams = lp
        }
        pinRow.addView(TextView(this).apply {
            text = "PIN CODE\n"
            textSize = 10.5f
            setTextColor(Color.parseColor("#9aa0a6"))
        })
        pinRow.addView(tvPin.apply {
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply { marginStart = dp(10) }
        })
        pinRow.addView(makeButton("Copy", "#35363a", "#8ab4f8").apply {
            setOnClickListener { copyText("PIN", ScreenHostService.currentState.pin) }
        })
        pinRow.addView(makeButton("New", "#35363a", "#e8eaed").apply {
            val lp = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT)
            lp.marginStart = dp(6)
            layoutParams = lp
            setOnClickListener { sendServiceAction(ScreenHostService.ACTION_REGEN_PIN) }
        })

        tvStatusNote = TextView(this).apply {
            text = "Ready"
            textSize = 12f
            setTextColor(Color.parseColor("#9aa0a6"))
            setPadding(0, dp(10), 0, 0)
        }
        codeArea.addView(idRow)
        codeArea.addView(pinRow)
        codeArea.addView(tvStatusNote)
        shareCard.addView(codeArea)
        content.addView(shareCard)

        // Unattended Password Card
        val prefs = getSharedPreferences(ScreenHostService.PREFS_NAME, Context.MODE_PRIVATE)
        val unattCard = makeCard()
        unattCard.addView(TextView(this).apply {
            text = "Unattended access (optional)"
            textSize = 15.5f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#e8eaed"))
        })
        chkUnattended = CheckBox(this).apply {
            text = "Allow connecting with a saved password"
            setTextColor(Color.parseColor("#e8eaed"))
            isChecked = prefs.getBoolean("unattendedEnabled", false)
        }
        etUnattendedPw = EditText(this).apply {
            hint = "Password (min 8 characters)"
            setHintTextColor(Color.parseColor("#9aa0a6"))
            setTextColor(Color.parseColor("#e8eaed"))
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            background = roundedBg("#202124", "#3c4043", 8)
            setPadding(dp(12), dp(10), dp(12), dp(10))
            setText(prefs.getString("unattendedPassword", ""))
        }
        val btnSaveUnatt = makeButton("Save Password", "#35363a", "#8ab4f8").apply {
            val lp = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT)
            lp.topMargin = dp(8)
            layoutParams = lp
            setOnClickListener {
                val enabled = chkUnattended.isChecked
                val pw = etUnattendedPw.text.toString()
                if (enabled && pw.length < 8) {
                    Toast.makeText(this@MainActivity, "Password must be at least 8 characters.", Toast.LENGTH_SHORT).show()
                    return@setOnClickListener
                }
                prefs.edit()
                    .putBoolean("unattendedEnabled", enabled)
                    .putString("unattendedPassword", if (enabled) pw else "")
                    .apply()
                if (ScreenHostService.currentState.isHosting) {
                    startService(Intent(this@MainActivity, ScreenHostService::class.java).apply {
                        action = ScreenHostService.ACTION_UPDATE_UNATTENDED
                        putExtra(ScreenHostService.EXTRA_UNATTENDED_ENABLED, enabled)
                        putExtra(ScreenHostService.EXTRA_UNATTENDED_PASSWORD, pw)
                    })
                }
                Toast.makeText(this@MainActivity, if (enabled) "Unattended access saved." else "Unattended access disabled.", Toast.LENGTH_SHORT).show()
            }
        }
        unattCard.addView(chkUnattended)
        unattCard.addView(etUnattendedPw)
        unattCard.addView(btnSaveUnatt)
        content.addView(unattCard)

        hostScroll.addView(content)
        root.addView(hostScroll)

        // Controller WebView Container (lazy initialized on tab tap)
        webViewContainer = FrameLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f)
            visibility = View.GONE
        }
        root.addView(webViewContainer)

        updateAccessibilityCard()
        return root
    }

    private fun switchTab(showHost: Boolean) {
        hostScroll.visibility = if (showHost) View.VISIBLE else View.GONE
        webViewContainer.visibility = if (showHost) View.GONE else View.VISIBLE
        tabHostBtn.background = roundedBg(if (showHost) "#1a73e8" else "#35363a", null, 8)
        tabHostBtn.setTextColor(Color.parseColor(if (showHost) "#ffffff" else "#e8eaed"))
        tabControlBtn.background = roundedBg(if (!showHost) "#1a73e8" else "#35363a", null, 8)
        tabControlBtn.setTextColor(Color.parseColor(if (!showHost) "#ffffff" else "#e8eaed"))
        if (!showHost && webView == null) {
            initControllerWebView()
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun initControllerWebView() {
        val wv = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.cacheMode = WebSettings.LOAD_DEFAULT
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(
                    view: WebView?,
                    request: WebResourceRequest?,
                ): Boolean {
                    val uri = request?.url ?: return false
                    val scheme = uri.scheme?.lowercase() ?: return false
                    if (scheme == "http" || scheme == "https") {
                        return false
                    }
                    return try {
                        val extIntent = if (scheme == "intent") {
                            Intent.parseUri(uri.toString(), Intent.URI_INTENT_SCHEME)
                        } else {
                            Intent(Intent.ACTION_VIEW, uri)
                        }
                        startActivity(extIntent)
                        true
                    } catch (_: Exception) {
                        Toast.makeText(
                            this@MainActivity,
                            "No installed app found to open $scheme payment link.",
                            Toast.LENGTH_SHORT,
                        ).show()
                        true
                    }
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onPermissionRequest(request: PermissionRequest) {
                    runOnUiThread {
                        val allowed = request.resources.filter { it == PermissionRequest.RESOURCE_AUDIO_CAPTURE }.toTypedArray()
                        if (allowed.isNotEmpty() && ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                            request.grant(allowed)
                        } else {
                            request.deny()
                        }
                    }
                }

                override fun onShowFileChooser(
                    view: WebView?,
                    callback: ValueCallback<Array<Uri>>?,
                    params: FileChooserParams?,
                ): Boolean {
                    fileUploadCallback = callback
                    val pick = Intent(Intent.ACTION_GET_CONTENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "*/*"
                    }
                    fileChooserLauncher.launch(Intent.createChooser(pick, "Send file"))
                    return true
                }
            }
            setDownloadListener(DownloadListener { url, _, _, _, _ ->
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
            })
            loadUrl(ScreenHostService.SIGNALING_URL)
        }
        webView = wv
        webViewContainer.addView(wv)
    }

    private fun updateAccessibilityCard() {
        val enabled = RemoteAccessibilityService.isEnabled(this)
        if (enabled) {
            accBadge.text = "Full Control"
            accBadge.setTextColor(Color.parseColor("#81c995"))
            accBadge.background = roundedBg("#1b3a28", "#81c995", 14)
            accHint.text = "Touch, swipe, scroll, Back/Home/Apps, and typing are ready during approved sessions."
        } else {
            accBadge.text = "View Only"
            accBadge.setTextColor(Color.parseColor("#8ab4f8"))
            accBadge.background = roundedBg("#203048", "#8ab4f8", 14)
            accHint.text = "Turn on 'Duo Touch Control' in Accessibility for full control. On Android 13–15, tap App Info → ⋮ → Allow restricted settings first."
        }
    }

    private fun requestPermissionsAndStart() {
        val needed = mutableListOf<String>()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            needed.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.RECORD_AUDIO)
        }
        if (needed.isNotEmpty()) {
            permLauncher.launch(needed.toTypedArray())
        } else {
            launchMediaProjectionPrompt()
        }
    }

    private fun launchMediaProjectionPrompt() {
        val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        captureLauncher.launch(mpm.createScreenCaptureIntent())
    }

    private fun sendServiceAction(action: String) {
        startService(Intent(this, ScreenHostService::class.java).apply { this.action = action })
    }

    private fun copyText(label: String, value: String) {
        if (value.isBlank()) return
        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        cm.setPrimaryClip(ClipData.newPlainText(label, value))
        Toast.makeText(this, "$label copied", Toast.LENGTH_SHORT).show()
    }

    private fun renderState(st: HostUiState) {
        statusPill.text = when {
            st.sessionActive -> if (st.paused) "Paused" else "Live"
            st.isHosting -> if (st.connectedToServer) "Online" else "Connecting…"
            else -> "Ready"
        }
        statusPill.setTextColor(
            Color.parseColor(
                when {
                    st.sessionActive && !st.paused -> "#81c995"
                    st.paused -> "#fdd663"
                    st.isHosting && st.connectedToServer -> "#81c995"
                    else -> "#9aa0a6"
                },
            ),
        )

        btnHostToggle.text = if (st.isHosting) "Stop Sharing" else "Generate Code"
        btnHostToggle.background = roundedBg(if (st.isHosting) "#d93025" else "#1a73e8", null, 8)
        codeArea.visibility = if (st.isHosting) View.VISIBLE else View.GONE
        tvDeviceId.text = st.deviceId.ifEmpty { "--- --- ---" }
        tvPin.text = st.pin.ifEmpty { "------" }
        tvStatusNote.text = st.statusNote

        activeBar.visibility = if (st.sessionActive) View.VISIBLE else View.GONE
        tvPeerLabel.text = if (st.paused) "Paused with ${st.peerName}" else "Sharing live with ${st.peerName}"
        btnSound.isEnabled = st.hasSystemAudio
        btnSound.text = if (!st.hasSystemAudio) "No Sound" else if (st.systemAudioMuted) "Sound Off" else "Sound On"
        btnMic.text = if (st.micEnabled) "Mic On" else "Mic Off"
        btnMic.background = roundedBg(if (st.micEnabled) "#1e8e3e" else "#35363a", null, 8)
        btnSpeaker.text = if (st.speakerMuted) "Speaker Off" else if (st.peerMicEnabled) "Speaker · Live" else "Speaker On"
        btnPause.text = if (st.paused) "Resume" else "Pause"

        val pending = st.pendingRequest
        if (pending != null && pending.requestId != shownRequestId) {
            shownRequestId = pending.requestId
            approvalDialog?.dismiss()
            val canCtrl = RemoteAccessibilityService.isEnabled(this)
            val builder = AlertDialog.Builder(this)
                .setTitle("Share this phone?")
                .setMessage(
                    "${pending.controllerName} entered your code and wants to connect." +
                        if (canCtrl) "" else "\n\nTouch Control is off — this session will be View Only.",
                )
                .setCancelable(false)
                .setNegativeButton("Cancel") { _, _ ->
                    sendRespond(pending.requestId, accepted = false, allowControl = false)
                }
                .setNeutralButton("View Only") { _, _ ->
                    sendRespond(pending.requestId, accepted = true, allowControl = false)
                }
            if (canCtrl) {
                builder.setPositiveButton("Allow Control") { _, _ ->
                    sendRespond(pending.requestId, accepted = true, allowControl = true)
                }
            }
            approvalDialog = builder.show()
        } else if (pending == null) {
            shownRequestId = null
            approvalDialog?.dismiss()
            approvalDialog = null
        }
    }

    private fun sendRespond(requestId: String, accepted: Boolean, allowControl: Boolean) {
        startService(Intent(this, ScreenHostService::class.java).apply {
            action = ScreenHostService.ACTION_RESPOND
            putExtra(ScreenHostService.EXTRA_REQUEST_ID, requestId)
            putExtra(ScreenHostService.EXTRA_ACCEPTED, accepted)
            putExtra(ScreenHostService.EXTRA_ALLOW_CONTROL, allowControl)
        })
    }
}
