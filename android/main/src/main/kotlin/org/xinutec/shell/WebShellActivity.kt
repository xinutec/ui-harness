package org.xinutec.shell

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.ActivityInfo
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.content.edit
import androidx.core.graphics.ColorUtils
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

/**
 * The Activity every one of the fleet's WebView wrapper apps is.
 *
 * Each app is an Angular SPA presented as a native one: a single full-screen
 * [WebView], no address bar, no tabs, a home-screen icon. Deliberately tiny — one
 * WebView in one wrapper, no Compose, no AppCompat. A subclass declares its
 * [ShellConfig] and, if it needs anything beyond a viewer, overrides a hook.
 *
 * This exists because eight apps each kept their own copy of it, and copies drift:
 * by the time it was extracted, `parseCssColor` was byte-identical in all eight,
 * `Restore` existed five times under two different implementations, back-press had
 * split into two idioms — three apps on the modern dispatcher, five still overriding
 * the deprecated `onBackPressed`, a *behavioural* difference on API 33+ — and one
 * copy had lost `Type.ime()` from its insets, so its keyboard drew over the page.
 *
 * ## What the shell owns
 *
 * - **Fullscreen video.** WebView greys out a video's fullscreen button unless the
 *   chrome client takes the view; back leaves it.
 * - **Insets, including the IME.** With edge-to-edge enforced at targetSdk 35+ the
 *   window no longer resizes for the keyboard, so the padding is applied here or
 *   the IME draws straight over the page and buries bottom sheets.
 * - **Light or dark as the phone is**, by `Theme.Shell` in `res/values` and
 *   `res/values-night`: a WebView tells its page `prefers-color-scheme` by
 *   whether the app's theme is a light one, and by nothing else.
 * - **Bars painted with the page's own colour**, read from its `body` background
 *   after load and after the phone goes light or dark, and their icons made to
 *   stand out on it.
 * - **Restore-on-reopen**, filtered through [Restore] so a spent login callback can
 *   never become the page every cold launch reloads.
 * - **Back through SPA history**, on [androidx.activity.OnBackPressedDispatcher].
 *
 * ## What an app still owns
 *
 * Anything that is not "a viewer": notifications, reminders, geofencing, file
 * chooser, permission prompts, hardware keys, extra WebViews. Those are overrides
 * ([onWebViewCreated], [createWebViewClient], [createWebChromeClient],
 * [startUrl], [onBackBeforeHistory], [hasExtraBackTargets]) rather
 * than configuration flags — a flag can only express what was anticipated.
 *
 * ## What the app's manifest still owns
 *
 * `theme="@style/Theme.Shell"` on the application;
 * `configChanges="orientation|screenSize|keyboardHidden|screenLayout|uiMode"` on the
 * activity, so turning the phone, or its going light or dark, keeps the WebView with
 * its route, its scroll position and whatever is half typed;
 * `windowSoftInputMode="adjustResize"` for pre-35 devices; and
 * `enableOnBackInvokedCallback="true"` for predictive back. A library cannot set
 * attributes on the app's own elements, so the shell checks `configChanges` at
 * runtime and says so in logcat rather than letting the page silently reload. Held
 * identical across apps by dev-lint's `DL-ANDROID-WEBVIEW-MANIFEST`.
 */
abstract class WebShellActivity : ComponentActivity() {
    /** What this app is. Read once, in [onCreate]. */
    protected abstract val shell: ShellConfig

    /** The WebView showing the app. Valid from [onWebViewCreated] onwards. */
    protected lateinit var web: WebView
        private set

    /**
     * The wrapper the insets are applied to and the bars are painted on. Add
     * anything that must sit over the page (a banner, an overlay) here, and
     * anything that must sit behind it at index 0.
     */
    protected lateinit var root: FrameLayout
        private set

    /** Where the restore point is kept; an app may use it for its own keys too. */
    protected lateinit var prefs: SharedPreferences
        private set

    // Modern back handling (predictive back on API 33+, opted into via the
    // manifest's enableOnBackInvokedCallback). Enabled only while there is
    // somewhere in-app to go, so at the root the system shows its own predictive
    // "exit to launcher" gesture instead of the app swallowing the gesture.
    private val backCallback =
        object : OnBackPressedCallback(false) {
            override fun handleOnBackPressed() {
                if (leaveFullscreen()) return
                if (onBackBeforeHistory()) return
                if (web.canGoBack()) {
                    web.goBack()
                    return
                }
                if (upBeneath) {
                    web.evaluateJavascript("history.back()", null)
                    return
                }
                // Nothing left in-app: hand back to the system to finish.
                isEnabled = false
                onBackPressedDispatcher.onBackPressed()
            }
        }

    /**
     * Escape hatch from a page that hangs the renderer.
     *
     * ⚠ **[Restore] CANNOT COVER THIS CASE.** It refuses pages known in advance
     * to be transient; health's map tab on 2026-09-14 was a perfectly ordinary
     * page that spun Android WebView's synchronous compositor at a full core and
     * killed JavaScript. Since [restorePoint] reopens the last page on every
     * cold launch, the app reloaded it forever — force-stopping did not help and
     * reinstalling would not have. The rule is in [Liveness]; this is the wiring.
     */
    private val liveness = Liveness()
    private val ticker = Handler(Looper.getMainLooper())
    private var probeId = 0L

    private val tick =
        object : Runnable {
            override fun run() {
                // ⚠ The callback runs on the APP's main thread, which is alive
                // even when the renderer is not — that asymmetry is the whole
                // detector. A wedged renderer simply never answers.
                val mine = ++probeId
                web.postVisualStateCallback(
                    mine,
                    object : WebView.VisualStateCallback() {
                        override fun onComplete(requestId: Long) = liveness.onAnswered()
                    },
                )
                if (liveness.onResumedElapsed(Liveness.PROBE_INTERVAL_MS)) onRendererWedged()
                ticker.postDelayed(this, Liveness.PROBE_INTERVAL_MS)
            }
        }

    /**
     * The renderer has stopped answering. Drop the restore point so the user's
     * next launch is not the same hanging page.
     *
     * ⚠ **IT DOES NOT NAVIGATE.** Reloading a safe page would be a nicer rescue
     * and would also yank a user whose renderer was merely slow. Discarding the
     * restore point is the smaller act and the one that actually unbricks: it
     * makes force-stop-and-reopen — what a person does anyway — work again.
     */
    private fun onRendererWedged() {
        Log.w(
            TAG,
            "renderer unresponsive for ${Liveness.WEDGED_AFTER_MS} ms — dropping the restore point",
        )
        prefs.edit { remove(KEY_LAST_URL) }
        Toast.makeText(this, "Page stopped responding — reopen the app", Toast.LENGTH_LONG).show()
    }

    @SuppressLint("SetJavaScriptEnabled") // the shell runs the app's own bundle
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        applyWebDebugging()
        warnIfRecreated()
        prefs = getSharedPreferences(shell.prefsName, Context.MODE_PRIVATE)
        val paper = getColor(R.color.shell_paper)
        web =
            WebView(this).apply {
                layoutParams =
                    ViewGroup.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT,
                    )
                settings.javaScriptEnabled = true // Angular needs JS
                settings.domStorageEnabled = true // localStorage / sessionStorage
                // WebView blocks autoplay without a user gesture by DEFAULT, which
                // no <video autoplay muted> can override from the page side. A
                // silent looping demo then renders as a grey box with a play
                // button, which looks like a broken video rather than a policy.
                settings.mediaPlaybackRequiresUserGesture = false
                settings.useWideViewPort = true
                settings.loadWithOverviewMode = true
                // No pinch zoom, in every app: an app's layout is its scale. Said
                // here, not left to the defaults: life's WebView was found
                // pinch-zoomable mid-session with the same defaults as the rest.
                settings.setSupportZoom(false)
                settings.builtInZoomControls = false
                settings.displayZoomControls = false
                settings.userAgentString =
                    shellUserAgent(settings.userAgentString, BuildConfig.SHELL_COMMIT)
                sendBeacon(shellBeacon(shell.url, settings.userAgentString))
                // Every app here loads one remote origin over https and nothing
                // off the device. `allowFileAccess` defaults to *true* below API
                // 30, and minSdk is 26 — so on an Android 8–10 phone the WebView
                // will follow a `file://` into the app's own storage. Nothing
                // wants that, and the way to not want it is to say so rather than
                // to rely on nobody ever calling loadUrl with one.
                settings.allowFileAccess = false
                settings.allowContentAccess = false
                webViewClient = createWebViewClient()
                webChromeClient = createWebChromeClient()
                // A WebView is white until the page paints: a flash on a dark phone.
                setBackgroundColor(paper)
            }
        onWebViewCreated(web)
        // Inset the WebView from the system bars by padding a wrapper ViewGroup
        // (WebView.setPadding() doesn't offset content under wide-viewport mode).
        // Once the WebView no longer underlaps the bars its env(safe-area-inset-*)
        // collapse to 0, so the page's own safe-area CSS adds nothing on top.
        root =
            FrameLayout(this).apply {
                addView(web)
                setBackgroundColor(paper)
            }
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            // ime() included: with enforced edge-to-edge (targetSdk 35+) the window
            // no longer auto-resizes for the keyboard — without this the IME just
            // draws over the page and bottom sheets stay buried under it.
            val bars =
                insets.getInsets(
                    WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime(),
                )
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }
        setContentView(root)
        onBackPressedDispatcher.addCallback(this, backCallback)
        // An intent may name the page to open (a link to the app's own site, a
        // tapped notification); otherwise reopen where we left off. The configured
        // URL is only the first-run default.
        web.loadUrl(opened(intent) ?: restorePoint() ?: shell.url)
    }

    /**
     * A notification tapped while we're already running arrives here rather than
     * through a fresh [onCreate] — navigate the live WebView to whatever it names.
     */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        opened(intent)?.let { web.loadUrl(it) }
    }

    /** The page an intent asks for: a link to the app's own origin, else the app's [startUrl]. */
    private fun opened(intent: Intent?): String? =
        ownLink(shell.url, intent?.action, intent?.dataString) ?: startUrl(intent)

    /**
     * Commit cookies to disk before the process can be killed.
     *
     * WebView's cookie store is in memory and writes through lazily. Swiping the
     * app away kills the process outright, and anything not yet committed is
     * simply gone — including a freshly-set login cookie. The symptom is having
     * to sign in on every cold start while the server-side session is still
     * perfectly valid for days.
     *
     * `onPause` and not `onStop`: it is the last callback Android guarantees
     * before a process may be killed.
     */
    override fun onPause() {
        CookieManager.getInstance().flush()
        // ⚠ Stop counting: a backgrounded WebView is not expected to paint, and
        // treating that as a hang would discard the restore point of every app
        // the user simply left.
        ticker.removeCallbacks(tick)
        liveness.onPaused()
        super.onPause()
    }

    /**
     * The phone may have gone light or dark. The WebView hears it after this and
     * tells the page, which follows in place; the bars wait until the page has drawn
     * itself so, or they would be read in the colour it is leaving.
     */
    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        web.setBackgroundColor(getColor(R.color.shell_paper))
        web.post {
            if (isDestroyed) return@post
            web.postVisualStateCallback(
                0,
                object : WebView.VisualStateCallback() {
                    override fun onComplete(requestId: Long) = paintBars()
                },
            )
        }
    }

    override fun onResume() {
        super.onResume()
        liveness.onAnswered()
        ticker.removeCallbacks(tick)
        ticker.postDelayed(tick, Liveness.PROBE_INTERVAL_MS)
    }

    // `configChanges` keeps the Activity when the phone turns or goes dark, so this
    // only fires on a real finish — release the WebView instead of leaking it. A subclass with its
    // own views to release overrides this and calls super LAST.
    override fun onDestroy() {
        ticker.removeCallbacks(tick)
        root.removeView(web)
        web.destroy()
        super.onDestroy()
    }

    /**
     * The page a cold launch reopens on, or null to use [ShellConfig.url].
     *
     * Re-checked against the *current* configured URL rather than trusted: a point
     * saved before the app was repointed at another host would otherwise pin every
     * launch to the old one, which no amount of restarting could clear. Same test
     * as on the way in, so a restore point written by an older build that predates
     * the login-hop filter is dropped rather than replayed.
     */
    private fun restorePoint(): String? =
        prefs.getString(KEY_LAST_URL, null)?.takeIf { Restore.isRestorable(shell.url, it) }

    // ---- hooks ----

    /**
     * The WebView exists and its clients are set, but nothing has loaded yet.
     * Attach `@JavascriptInterface` bridges and any extra settings here — after
     * the page starts loading is too late for a bridge the first render uses.
     */
    protected open fun onWebViewCreated(web: WebView) {}

    /**
     * The in-app URL this intent asks to open, or null for none — a tapped
     * notification's deep link. Returning null falls back to the restore point.
     *
     * An implementation must confine the result to the app's own URL: an intent is
     * an external input, and a wrapper with no address bar gives no way to notice
     * that it is showing somewhere else.
     */
    protected open fun startUrl(intent: Intent?): String? = null

    /** Handle back before the SPA's history is walked; true if it was consumed. */
    protected open fun onBackBeforeHistory(): Boolean = false

    /**
     * Whether back has somewhere to go beyond the WebView's own history — an open
     * overlay [onBackBeforeHistory] closes. Up from a first screen is not one: the
     * scaffold's route table answers that, through [upBeneath]. Consulted by
     * [syncBack]; an app whose answer changes must call [syncBack] when it does.
     */
    protected open fun hasExtraBackTargets(): Boolean = false

    /**
     * Re-check whether back should be intercepted. Called by the shell on every
     * navigation; call it yourself when app state changes the answer.
     */
    protected fun syncBack() {
        backCallback.isEnabled =
            web.canGoBack() || upBeneath || hasExtraBackTargets() || fullscreen != null
    }

    /**
     * Whether the page put its parent screen beneath the screen it was opened on
     * (@xinutec/ui-scaffold's `putUpBeneath`). WebView's own back cannot reach
     * that entry: Chromium skips history a page added before the user touched it,
     * which is its defence against pages that trap back. So the page is asked, on
     * every change to its history, and back goes there with `history.back()`,
     * which the skip does not apply to.
     */
    private var upBeneath = false

    private fun askUpBeneath() {
        web.evaluateJavascript(UP_BENEATH_PROBE) { answer ->
            upBeneath = answer == "true"
            syncBack()
        }
    }

    /**
     * What the page made fullscreen (a video), drawn over it, and how to tell the
     * page it is over. Without a chrome client that takes this view, WebView greys
     * out every fullscreen button.
     */
    private var fullscreen: Pair<View, WebChromeClient.CustomViewCallback>? = null

    /** Back out of fullscreen, if in it; true if it was. */
    private fun leaveFullscreen(): Boolean {
        val (view, done) = fullscreen ?: return false
        fullscreen = null
        root.removeView(view)
        WindowCompat
            .getInsetsController(window, window.decorView)
            .show(WindowInsetsCompat.Type.systemBars())
        done.onCustomViewHidden()
        syncBack()
        return true
    }

    /** The client driving the main WebView. Override returning a subclass of
     *  [ShellWebViewClient], so the shell's own behaviour can't be dropped. */
    protected open fun createWebViewClient(): ShellWebViewClient = ShellWebViewClient()

    /** As [createWebViewClient], for the chrome client. */
    protected open fun createWebChromeClient(): ShellWebChromeClient = ShellWebChromeClient()

    // ---- the shell's clients ----

    open inner class ShellWebViewClient : WebViewClient() {
        override fun shouldOverrideUrlLoading(
            view: WebView,
            request: WebResourceRequest,
        ): Boolean {
            val url = request.url
            val inApp =
                staysInApp(
                    appUrl = shell.url,
                    allowed = shell.allowedHosts,
                    isMainFrame = request.isForMainFrame,
                    scheme = url.scheme,
                    host = url.host,
                    port = url.port,
                )
            if (inApp) return false
            try {
                startActivity(Intent(Intent.ACTION_VIEW, url))
            } catch (_: ActivityNotFoundException) {
                // No handler for this URL — drop the navigation.
            }
            return true
        }

        // Remember the current in-app page so a cold reopen returns to it. SPA route
        // changes fire this too, which is the only reason a route is restorable at all.
        override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
            super.doUpdateVisitedHistory(view, url, isReload)
            if (Restore.isRestorable(shell.url, url)) {
                prefs.edit { putString(KEY_LAST_URL, url) }
            }
            syncBack()
            askUpBeneath()
        }

        override fun onPageFinished(view: WebView, url: String) {
            super.onPageFinished(view, url)
            paintBars()
        }
    }

    open inner class ShellWebChromeClient : WebChromeClient() {
        // Mirror the page's console to logcat, keeping its levels: an error that
        // arrives as Log.i is invisible to `adb logcat *:W`, which is how anyone
        // actually reads this.
        override fun onConsoleMessage(msg: ConsoleMessage): Boolean {
            val tag = shell.consoleTag ?: return super.onConsoleMessage(msg)
            val line = "${msg.message()} (${msg.sourceId()}:${msg.lineNumber()})"
            when (msg.messageLevel()) {
                ConsoleMessage.MessageLevel.ERROR -> Log.e(tag, line)
                ConsoleMessage.MessageLevel.WARNING -> Log.w(tag, line)
                ConsoleMessage.MessageLevel.DEBUG -> Log.d(tag, line)
                else -> Log.i(tag, line)
            }
            return true
        }

        // A video's fullscreen button: its view over the page, the bars hidden
        // until a swipe. Back or the page's own exit leaves.
        override fun onShowCustomView(view: View, callback: CustomViewCallback) {
            if (fullscreen != null) {
                callback.onCustomViewHidden()
                return
            }
            fullscreen = view to callback
            view.setBackgroundColor(Color.BLACK)
            root.addView(
                view,
                ViewGroup.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT,
                ),
            )
            WindowCompat.getInsetsController(window, window.decorView).apply {
                systemBarsBehavior =
                    WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                hide(WindowInsetsCompat.Type.systemBars())
            }
            syncBack()
        }

        override fun onHideCustomView() {
            leaveFullscreen()
        }
    }

    // ---- setup ----

    /**
     * Paint the strips behind the system bars in the page's own surface colour, its
     * `body` background, and their icons dark on a light one. The page is asked,
     * not the phone: a page may have a light/dark choice of its own.
     */
    private fun paintBars() {
        // Guarded, because a page that failed to load still finishes: Chromium's
        // own error page has no `body`, so the unguarded read threw a TypeError
        // that surfaced through onConsoleMessage as an app error. Harmless, and
        // it appears at exactly the moment somebody is reading the log to find
        // out why the page did not load — which is the worst time for a red
        // herring. `null` here is already the "no colour of its own" answer (see
        // parseRgb), and such a page is on the shell's paper.
        web.evaluateJavascript(
            "document.body ? getComputedStyle(document.body).backgroundColor : null",
        ) { result ->
            val color = parseCssColor(result) ?: getColor(R.color.shell_paper)
            val light = ColorUtils.calculateLuminance(color) > 0.5
            root.setBackgroundColor(color)
            WindowCompat.getInsetsController(window, window.decorView).apply {
                isAppearanceLightStatusBars = light
                isAppearanceLightNavigationBars = light
            }
        }
    }

    /** Off the main thread, once; a failure is dropped, the app does not need it. */
    private fun sendBeacon(beacon: Beacon) {
        Thread {
            try {
                val conn = java.net.URL(beacon.url).openConnection() as java.net.HttpURLConnection
                conn.requestMethod = beacon.method
                conn.connectTimeout = 10_000
                conn.readTimeout = 10_000
                beacon.headers.forEach { (k, v) -> conn.setRequestProperty(k, v) }
                conn.responseCode
                conn.disconnect()
            } catch (_: java.io.IOException) {
                // No network now: the next launch reports.
            }
        }.start()
    }

    private fun applyWebDebugging() {
        val on =
            when (shell.webDebugging) {
                WebDebugging.NEVER -> {
                    false
                }

                WebDebugging.ALWAYS -> {
                    true
                }

                WebDebugging.DEBUG_BUILDS -> {
                    (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
                }
            }
        if (on) WebView.setWebContentsDebuggingEnabled(true)
    }

    /**
     * Say so in logcat if the activity will be recreated when the phone is turned or
     * goes light or dark. Without the `configChanges` declaration nothing fails — the
     * app simply reloads the page and loses the scroll position each time, which reads
     * as a slow app rather than as a missing manifest attribute.
     */
    private fun warnIfRecreated() {
        val wanted =
            ActivityInfo.CONFIG_ORIENTATION or
                ActivityInfo.CONFIG_SCREEN_SIZE or
                ActivityInfo.CONFIG_KEYBOARD_HIDDEN or
                ActivityInfo.CONFIG_SCREEN_LAYOUT or
                ActivityInfo.CONFIG_UI_MODE
        val declared =
            try {
                packageManager.getActivityInfo(componentName, 0).configChanges
            } catch (_: PackageManager.NameNotFoundException) {
                return
            }
        if (wanted and declared.inv() != 0) {
            Log.w(
                TAG,
                "$componentName does not declare configChanges for " +
                    "orientation|screenSize|keyboardHidden|screenLayout|uiMode — the " +
                    "WebView will be recreated (and the page reloaded) when one changes",
            )
        }
    }

    private companion object {
        const val TAG = "web-shell"
        const val KEY_LAST_URL = "last_url"

        /** The scaffold's answer, `UP_BENEATH_PROBE` in its `history.ts`; false on a page without it. */
        const val UP_BENEATH_PROBE =
            "typeof xinutecUpBeneath === 'function' && xinutecUpBeneath() === true"
    }
}
