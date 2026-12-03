package org.xinutec.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** A link opens in the app only when it is the app's own origin. */
class OwnLinkTest {
    private val view = "android.intent.action.VIEW"
    private val app = "https://travel.example/"

    @Test fun theAppsOwnPageOpensInTheApp() {
        assertEquals(
            "https://travel.example/trips?x=1",
            ownLink(app, view, "https://travel.example/trips?x=1"),
        )
        assertEquals(
            "https://TRAVEL.example:443/",
            ownLink(app, view, "https://TRAVEL.example:443/"),
        )
    }

    @Test fun anotherOriginDoesNot() {
        assertNull(ownLink(app, view, "https://evil.example/"))
        assertNull(ownLink(app, view, "http://travel.example/"))
        assertNull(ownLink(app, view, "https://travel.example:8443/"))
        assertNull(ownLink(app, view, "https://travel.example.evil.example/"))
        assertNull(ownLink(app, view, "not a url"))
    }

    @Test fun onlyAView() {
        assertNull(ownLink(app, "android.intent.action.MAIN", "https://travel.example/"))
        assertNull(ownLink(app, view, null))
    }

    @Test fun aCleartextLanAppKeepsItsPort() {
        val lan = "http://192.168.1.81:8089/"
        assertEquals("http://192.168.1.81:8089/x", ownLink(lan, view, "http://192.168.1.81:8089/x"))
        assertNull(ownLink(lan, view, "http://192.168.1.81/x"))
    }
}
