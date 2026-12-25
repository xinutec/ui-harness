# org.xinutec:shell — the fleet's Android WebView shell

Eight apps (coach, fleetwatch, health, home, life, messages, thoth, and recall's
web viewer) are the same thing: an Angular SPA shown full-screen in a `WebView` —
no address bar, no tabs, a home-screen icon. Each used to keep its own copy of that
Activity. This is the copy they share.

Note the eighth. recall is a capture app, so it reads as out of scope — but it has
two modules, and `web/` is exactly this wrapper. It had drifted to insetting for
`systemBars()` alone, so the keyboard drew over the page: the precise bug the other
seven had already fixed, sitting in the repo nobody thought to look in.

## Consuming it

In the app's `android/settings.gradle.kts`, at the top level:

```kotlin
includeBuild("../../ui-harness/android") {
    dependencySubstitution {
        substitute(module("org.xinutec:shell")).using(project(":main"))
    }
}
```

In `app/build.gradle.kts`:

```kotlin
// Fail in a sentence rather than a stacktrace when the shell isn't beside us.
// Resolved against rootDir (android/) so it is the same path settings.gradle.kts
// includes; a bare file() here would resolve against app/ and never match.
require(rootDir.resolve("../../ui-harness/android").isDirectory) {
    "ui-harness must be checked out beside this repo (~/Code/ui-harness)"
}

dependencies {
    implementation("org.xinutec:shell")
}
```

**No version, ever.** The build resolves by path against whatever is checked out —
the same roll-forward stance as `:latest` for the fleet's images. There is no
publishing step, no submodule and no pin to bump, so a fix here is live in every
app at its next build, and an app that would break the shell breaks it *here*,
where the change is.

The included build brings its own `pluginManagement`, but AGP and Kotlin must
agree with the app's version catalog — one Gradle invocation cannot load two
Android plugins. They diverge loudly rather than silently; that is the feature.

## Writing an app

The smallest one is its URL:

```kotlin
class MainActivity : WebShellActivity() {
    override val shell = ShellConfig(url = "https://home.xinutec.org/")
}
```

**An app is confined to its own authority by default** — scheme, host *and* port.
`Restore` calls the same two functions to decide what may be remembered, so
"the app" is one definition rather than two that agree until they don't.

A chromeless view has no address bar, so a foreign page opening in place still
looks like the app; anything not in `allowedHosts` is handed to the real browser
instead. Sub-frames are never ejected: a frame is part of the page, not a
navigation away from it. Three consequences worth knowing before you copy a
config:

- **An app behind a login must list its identity provider**, or the login hop is
  ejected to the browser and the app can never sign in — a failure that surfaces
  months later, when the session finally expires, not on the day you change it.
  The fleet's is `dash.xinutec.org`.
- **The port counts.** On a box running several of the fleet's services — the Mac
  (thoth on :8089), isis (recall's viewer on :8000) — a host-only entry would let
  every neighbour open in place. A bare host means the scheme's default port.
- `allowedHosts = emptySet()` declines confinement entirely. That is a visible
  choice, not the default.

Everything else is an override rather than a flag, because a flag can only express
what was anticipated:

| you need | override |
|---|---|
| JS bridges, extra `WebSettings` | `onWebViewCreated(web)` |
| a notification's deep link | `startUrl(intent)` |
| anything else on the page's lifecycle | `createWebViewClient()` → subclass `ShellWebViewClient` |
| camera grants, file chooser, console | `createWebChromeClient()` → subclass `ShellWebChromeClient` |
| an overlay that swallows back | `onBackBeforeHistory()` + `hasExtraBackTargets()` + `syncBack()` |
| work on launch (schedule a poll, arm a geofence) | `onCreate`, after `super` |
| hardware keys | `onKeyDown` / `onKeyUp`, as on any Activity |

Back from the screen the app was opened on (a reopen, a deep link) goes to its
`data.up` without an override: @xinutec/ui-scaffold puts up beneath it and answers
`xinutecUpBeneath`, and the shell goes there with `history.back()`, because
WebView's own back skips an entry a page added before the user touched it. There
is deliberately no Kotlin hook for up: a second path would disagree with the route
table, and as a fallback it would hide the shared one breaking.

The two client classes are `open inner class`es, so an app subclasses them and
calls `super` — it extends the shell's behaviour rather than replacing it.

## What the app's manifest still owns

A library cannot set attributes on the app's own `<application>` and `<activity>`,
so these stay in each manifest (and are held identical across apps by dev-lint's
`DL-ANDROID-WEBVIEW-MANIFEST`):

- `theme="@style/Theme.Shell"` — the shell's theme, light in `res/values` and dark
  in `res/values-night`, which is how an app follows the phone: a WebView tells its
  page `prefers-color-scheme` by whether the app's theme is a light one, and by
  nothing else. The page does the rest with `color-scheme: light dark`.
- `configChanges="orientation|screenSize|keyboardHidden|screenLayout|uiMode"` —
  keeps the WebView, its route, its scroll position and whatever is half typed when
  the phone turns or goes light or dark. The shell checks this one at runtime and
  warns in logcat under `web-shell`, because without it nothing fails: the page
  just reloads each time.
- `windowSoftInputMode="adjustResize"` — pre-35 devices resize the window for the
  keyboard; 35+ get the shell's `Type.ime()` padding instead.
- `enableOnBackInvokedCallback="true"` — predictive back on API 33+.

## Building it

```sh
nix develop .#android --command ./android/gradlew -p android :main:test
```

Building any consuming app builds this too, through the composite. The gate
(`gate.dhall`) runs the library's own unit tests and then builds life against it, so a breaking
change lands in this repo rather than in eight apps at once.

## Getting a shell change onto the phone

An app's page updates with each deploy; its shell only when its APK is rebuilt.
Every wrapper's versionCode counts this tree's commits, so a shell change committed
here makes each app on the Pixel 11 stale to xinutec-infra's android plan, which
rebuilds and installs them all:

```sh
cd ~/Code/xinutec-infra/plan && plan-run android-pixel11 --settings settings.json --apply
```

Each shell reports the commit it was built from (`XinutecShell/<commit>`, sent once
per launch), and fleetwatch's `phone-shells` collector warns about any app still
running an older one.
