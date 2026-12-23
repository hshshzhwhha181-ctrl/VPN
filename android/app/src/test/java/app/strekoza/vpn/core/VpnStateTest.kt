package app.strekoza.vpn.core

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class VpnStateTest {
    private val url = Fixtures.SERVER_URL
    private val idle = VpnState(status = Status.DISCONNECTED, server = ServerInfo(url = url))
    private val error = VpnError("network", "Нет связи с сервером.")

    private fun VpnState.on(vararg events: Event): VpnState = events.fold(this, ::reduce)

    @Test
    fun happyPath() {
        val enrollment = Fixtures.enrollment()
        val connecting = idle.on(Event.SessionStarted, Event.Enrolled(enrollment))
        assertEquals(Status.CONNECTING, connecting.status)
        assertEquals(ServerInfo(url, "Стрекоза", "Амстердам", "vpn.example.com:51820"), connecting.server)
        assertEquals("10.66.0.7", connecting.assignedIp)
        assertNull(connecting.connectedSince)

        val connected = connecting.on(Event.Traffic(10, 20, 5_000), Event.Connected(6_000))
        assertEquals(Status.CONNECTED, connected.status)
        assertEquals(6_000L, connected.connectedSince)
        assertEquals(10L, connected.rxBytes)
        assertEquals(20L, connected.txBytes)
        assertEquals(5_000L, connected.lastHandshake)

        val stopping = connected.on(Event.Disconnecting)
        assertEquals(Status.DISCONNECTING, stopping.status)
        val stopped = stopping.on(Event.Disconnected)
        assertEquals(Status.DISCONNECTED, stopped.status)
        assertNull(stopped.connectedSince)
        assertNull(stopped.lastHandshake)
        // The server stays known and the last totals stay visible after disconnecting.
        assertEquals("Стрекоза", stopped.server.name)
        assertEquals(10L, stopped.rxBytes)
    }

    @Test
    fun connectedIsReportedOnceAndKeepsItsTimestamp() {
        val connected = idle.on(Event.SessionStarted, Event.Connected(1_000))
        assertSame(connected, connected.on(Event.Connected(9_000)))
    }

    @Test
    fun newSessionStartsCountersFromZero() {
        val first = idle.on(Event.SessionStarted, Event.Connected(1), Event.Traffic(500, 600, 1), Event.Disconnected)
        assertEquals(500L, first.rxBytes)
        val second = first.on(Event.SessionStarted)
        assertEquals(0L, second.rxBytes)
        assertEquals(0L, second.txBytes)
    }

    @Test
    fun theSessionClockRunsForAsLongAsTheTunnelStays() {
        val connected = idle.on(Event.SessionStarted, Event.Connected(1_000), Event.Traffic(7, 8, 900))
        val reconnecting = connected.on(Event.Reconnecting)
        assertEquals(Status.CONNECTING, reconnecting.status)
        assertEquals(7L, reconnecting.rxBytes)
        // Back through the same tunnel it is the same connection.
        assertEquals(Status.CONNECTED, reconnecting.on(Event.Connected(2_000)).status)
        assertEquals(1_000L, reconnecting.on(Event.Connected(2_000)).connectedSince)

        val replaced = reconnecting.on(Event.TunnelUp(false), Event.TunnelUp(true))
        assertNull(replaced.connectedSince)
        assertEquals(7L, replaced.rxBytes)
        assertEquals(2_000L, replaced.on(Event.Connected(2_000)).connectedSince)
        // Settings that need a new tunnel take effect within a second and are not worth a word.
        assertEquals(1_000L, connected.on(Event.TunnelUp(false), Event.TunnelUp(true)).connectedSince)
    }

    @Test
    fun failureShowsTheErrorAndRetryClearsIt() {
        val failed = idle.on(Event.SessionStarted, Event.Failed(error))
        assertEquals(Status.ERROR, failed.status)
        assertEquals(error, failed.error)
        assertNull(failed.connectedSince)

        val retrying = failed.on(Event.Reconnecting)
        assertEquals(Status.CONNECTING, retrying.status)
        assertNull(retrying.error)

        assertNull(failed.on(Event.SessionStarted).error)
        assertEquals(Status.DISCONNECTED, failed.on(Event.Disconnecting, Event.Disconnected).status)
    }

    @Test
    fun permissionRequired() {
        val waiting = idle.on(Event.SessionStarted, Event.PermissionRequired)
        assertEquals(Status.PERMISSION, waiting.status)
        assertEquals(Status.CONNECTING, waiting.on(Event.SessionStarted).status)
    }

    @Test
    fun lateEventsFromAnEndedSessionAreIgnored() {
        assertSame(idle, idle.on(Event.Traffic(1, 2, 3)))
        assertSame(idle, idle.on(Event.Connected(5)))
        assertSame(idle, idle.on(Event.Reconnecting))
        assertSame(idle, idle.on(Event.Disconnecting))
        val other = Fixtures.enrollment().copy(serverUrl = "https://other.example.com")
        assertSame(idle, idle.on(Event.Enrolled(other)))
    }

    @Test
    fun setupStateOnlyLeavesWhenAServerIsSet() {
        val setup = VpnState(status = Status.SETUP)
        assertSame(setup, setup.on(Event.SessionStarted))
        assertSame(setup, setup.on(Event.PermissionRequired))
        assertSame(setup, setup.on(Event.Disconnected))
        assertEquals(Status.SETUP, setup.on(Event.Failed(error)).status)

        val rejected = setup.on(Event.InputRejected(error))
        assertEquals(Status.SETUP, rejected.status)
        assertEquals(error, rejected.error)

        val configured = rejected.on(Event.ServerChanged(url))
        assertEquals(Status.DISCONNECTED, configured.status)
        assertNull(configured.error)
        assertEquals(url, configured.server.url)
    }

    @Test
    fun changingTheServerDropsEverythingAboutTheOldOne() {
        val connected = idle.on(Event.SessionStarted, Event.Enrolled(Fixtures.enrollment()), Event.Connected(1), Event.Traffic(5, 6, 1))
            .on(Event.AutoConnectChanged(false))
        val changed = connected.on(Event.ServerChanged("https://other.example.com"))
        assertEquals(VpnState(status = Status.DISCONNECTED, autoConnect = false, server = ServerInfo(url = "https://other.example.com")), changed)
        assertEquals(Status.SETUP, changed.on(Event.ServerChanged(null)).status)
    }

    @Test
    fun autoConnectToggleTouchesNothingElse() {
        val connected = idle.on(Event.SessionStarted, Event.Connected(1))
        assertEquals(connected.copy(autoConnect = false), connected.on(Event.AutoConnectChanged(false)))
    }

    @Test
    fun jsonMatchesTheContract() {
        val json = idle.on(Event.SessionStarted, Event.Enrolled(Fixtures.enrollment()), Event.Traffic(1, 2, 3_000), Event.Connected(4_000))
            .toJson("1.2.3")
        assertEquals(
            setOf(
                "status", "error", "autoConnect", "connectedSince", "rxBytes", "txBytes", "lastHandshake", "server", "assignedIp",
                "appVersion", "platform", "servers", "serverMode", "pingMs", "pingAt", "testing", "pausedUntil", "features", "adblock", "direct",
                "holdOnBreak", "tunnelUp", "bypassRoute", "networkType", "step", "weak",
            ),
            json.keys().asSequence().toSet(),
        )
        assertEquals("connected", json.getString("status"))
        assertTrue(json.isNull("error"))
        assertEquals(true, json.getBoolean("autoConnect"))
        assertEquals(4_000L, json.getLong("connectedSince"))
        assertEquals(1L, json.getLong("rxBytes"))
        assertEquals(2L, json.getLong("txBytes"))
        assertEquals(3_000L, json.getLong("lastHandshake"))
        assertEquals("10.66.0.7", json.getString("assignedIp"))
        assertEquals("1.2.3", json.getString("appVersion"))
        assertEquals("android", json.getString("platform"))
        val server = json.getJSONObject("server")
        assertEquals(setOf("url", "name", "location", "endpoint"), server.keys().asSequence().toSet())
        assertEquals(url, server.getString("url"))
        assertEquals("auto", json.getString("serverMode"))
        assertEquals(0, json.getJSONArray("servers").length())
    }

    @Test
    fun jsonOfTheFieldsAddedInVersion11MatchesTheContract() {
        val fresh = VpnState(status = Status.DISCONNECTED).toJson("1.1.0")
        for (key in listOf("pingMs", "pingAt", "direct", "networkType", "step", "weak")) assertTrue(key, fresh.has(key) && fresh.isNull(key))
        for (key in listOf("testing", "adblock", "bypassRoute", "holdOnBreak", "tunnelUp")) assertEquals(key, false, fresh.getBoolean(key))
        assertEquals(0, fresh.getJSONArray("features").length())

        val json = idle.copy(features = listOf("adblock", "tile")).on(
            Event.SessionStarted, Event.Connected(4_000), Event.Pinged(34, 5_000), Event.Testing(true), Event.AdblockChanged(true),
            Event.DirectChanged(DirectInfo(enabled = true, groups = setOf(DirectGroup.BANKS), apps = 3, sites = 150, own = listOf("example.ru"), blocked = true)), Event.NetworkDescribed(NetworkType.CELLULAR),
        ).toJson("1.1.0")
        assertEquals(34L, json.getLong("pingMs"))
        assertEquals(5_000L, json.getLong("pingAt"))
        assertEquals(true, json.getBoolean("testing"))
        assertEquals(true, json.getBoolean("adblock"))
        assertEquals("""["adblock","tile"]""", json.getJSONArray("features").toString())
        val direct = json.getJSONObject("direct")
        assertEquals(setOf("enabled", "groups", "apps", "sites", "own", "blocked"), direct.keys().asSequence().toSet())
        assertEquals(true, direct.getBoolean("enabled"))
        assertEquals(mapOf("banks" to true, "markets" to false, "max" to false), direct.getJSONObject("groups").let { groups -> groups.keys().asSequence().associateWith(groups::getBoolean) })
        assertEquals(listOf(3, 150), listOf(direct.getInt("apps"), direct.getInt("sites")))
        assertEquals("""["example.ru"]""", direct.getJSONArray("own").toString())
        assertEquals(true, direct.getBoolean("blocked"))
        assertEquals("no route around a white list yet", false, json.getBoolean("bypassRoute"))
        assertEquals("cellular", json.getString("networkType"))
        assertEquals(listOf("wifi", "cellular", "other"), NetworkType.entries.map { it.wire })
        assertEquals("whitelist", ErrorCode.WHITELIST.code)
        assertEquals("offline", ErrorCode.OFFLINE.code)
    }

    @Test
    fun pingExistsOnlyWhileConnected() {
        val connecting = idle.on(Event.SessionStarted)
        assertSame(connecting, connecting.on(Event.Pinged(34, 5_000)))
        val pinged = connecting.on(Event.Connected(1_000), Event.Pinged(34, 5_000))
        assertEquals(34L, pinged.pingMs)
        // A sample without an answer is a sample all the same.
        val lost = pinged.on(Event.Pinged(null, 7_000))
        assertNull(lost.pingMs)
        assertEquals(7_000L, lost.pingAt)
        for (event in listOf(Event.Reconnecting, Event.Disconnecting, Event.Disconnected, Event.Failed(error), Event.PermissionRequired, Event.SessionStarted)) {
            assertNull("$event", pinged.on(event).pingMs)
            assertNull("$event", pinged.on(event).pingAt)
        }
    }

    @Test
    fun aStepExistsOnlyWhileConnecting() {
        assertEquals(listOf("servers", "key", "handshake"), Step.entries.map { it.wire })
        assertSame(idle, idle.on(Event.StepChanged(Step.SERVERS)))
        val connecting = idle.on(Event.SessionStarted)
        assertNull("none is invented", connecting.step)
        for (step in Step.entries) assertEquals(step.wire, connecting.on(Event.StepChanged(step)).toJson("1.1.0").getString("step"))
        val waiting = connecting.on(Event.StepChanged(Step.HANDSHAKE))
        assertNull(waiting.on(Event.StepChanged(null)).step)
        for (event in listOf(Event.Connected(1_000), Event.Disconnecting, Event.Disconnected, Event.Failed(error), Event.PermissionRequired, Event.SessionStarted)) {
            assertNull("$event", waiting.on(event).step)
        }
        val connected = waiting.on(Event.Connected(1_000))
        assertSame(connected, connected.on(Event.StepChanged(Step.SERVERS)))
    }

    @Test
    fun whatATunnelDoesWithoutIsToldForAsLongAsItIsUp() {
        assertEquals(listOf("offline", "servers"), Weak.entries.map { it.wire })
        assertSame(idle, idle.on(Event.WeakChanged(Weak.OFFLINE)))
        val connected = idle.on(Event.SessionStarted, Event.TunnelUp(true), Event.Connected(1_000))
        assertTrue(connected.toJson("1.1.0").isNull("weak"))
        for (weak in Weak.entries) assertEquals(weak.wire, connected.on(Event.WeakChanged(weak)).toJson("1.1.0").getString("weak"))
        val waiting = connected.on(Event.WeakChanged(Weak.OFFLINE))
        assertEquals("nothing else changes", waiting, connected.copy(weak = Weak.OFFLINE))
        assertEquals("also once it is no longer called connected", Weak.OFFLINE, waiting.on(Event.Reconnecting).weak)
        for (event in listOf(Event.WeakChanged(null), Event.TunnelUp(false), Event.Disconnecting, Event.Disconnected, Event.Failed(error), Event.SessionStarted)) {
            assertNull("$event", waiting.on(event).weak)
        }
    }

    /** The reason may be on screen before the last server has been tried. */
    @Test
    fun anAttemptMaySucceedBehindAnErrorThatIsBeingRetried() {
        val explained = idle.on(Event.SessionStarted, Event.Failed(error.copy(retrying = true)))
        val connected = explained.on(Event.Traffic(10, 20, 5_000), Event.Connected(6_000))
        assertEquals(Status.CONNECTED, connected.status)
        assertNull(connected.error)
        assertEquals(6_000L, connected.connectedSince)
        assertEquals(5_000L, connected.lastHandshake)
        // Behind one that is final there is no attempt.
        val final = idle.on(Event.SessionStarted, Event.Failed(error))
        assertSame(final, final.on(Event.Traffic(10, 20, 5_000), Event.Connected(6_000)))
    }

    @Test
    fun settingsOfTheDeviceSurviveAChangeOfTheServer() {
        val settings = idle.copy(features = listOf("adblock")).on(
            Event.AdblockChanged(true), Event.DirectChanged(DirectInfo(true, apps = 2)), Event.NetworkDescribed(NetworkType.WIFI),
        )
        val changed = settings.on(Event.ServerChanged("https://other.example.com"))
        assertEquals(settings.copy(server = ServerInfo(url = "https://other.example.com")), changed)
    }

    @Test
    fun serverListJsonMatchesTheContract() {
        val entries = listOf(
            ServerEntry(url, "Стрекоза", "Амстердам", 42, ServerStatus.ACTIVE, latencyAt = 5_000),
            ServerEntry("https://b.example.com", null, null, null, ServerStatus.UNKNOWN),
            ServerEntry("https://c.example.com", "C", null, 7, ServerStatus.AVAILABLE),
            ServerEntry("https://d.example.com", null, "Хельсинки", null, ServerStatus.DOWN, latencyAt = 6_000),
        )
        val json = idle.on(Event.Servers(entries, ServerMode.MANUAL)).toJson("1.0.0")
        assertEquals("manual", json.getString("serverMode"))
        val servers = json.getJSONArray("servers")
        assertEquals(4, servers.length())
        for (index in 0 until servers.length()) {
            val entry = servers.getJSONObject(index)
            assertEquals(setOf("url", "name", "location", "latencyMs", "latencyAt", "status"), entry.keys().asSequence().toSet())
            assertEquals(entries[index].url, entry.getString("url"))
        }
        assertEquals(listOf("active", "unknown", "available", "down"), (0 until 4).map { servers.getJSONObject(it).getString("status") })
        assertEquals(42L, servers.getJSONObject(0).getLong("latencyMs"))
        assertEquals(5_000L, servers.getJSONObject(0).getLong("latencyAt"))
        assertEquals("a silent server has a time as well", 6_000L, servers.getJSONObject(3).getLong("latencyAt"))
        assertEquals("Амстердам", servers.getJSONObject(0).getString("location"))
        // Unknown values are explicit nulls, never missing keys.
        for (key in listOf("name", "location", "latencyMs", "latencyAt")) {
            assertTrue(key, servers.getJSONObject(1).has(key) && servers.getJSONObject(1).isNull(key))
        }
        assertEquals(listOf("active", "available", "down", "unknown"), ServerStatus.entries.map { it.wire })
        assertEquals(listOf("auto", "manual"), ServerMode.entries.map { it.wire })
    }

    @Test
    fun errorCarriesWhetherTheClientKeepsTrying() {
        val retrying = idle.on(Event.SessionStarted, Event.Failed(VpnError("all_servers_down", "Сейчас ни один сервер не отвечает.", retrying = true)))
        val json = retrying.toJson("1.0.0").getJSONObject("error")
        assertEquals(setOf("code", "message", "retrying"), json.keys().asSequence().toSet())
        assertEquals(true, json.getBoolean("retrying"))
        assertEquals("all_servers_down", json.getString("code"))
        assertEquals(false, idle.on(Event.Failed(error)).toJson("1.0.0").getJSONObject("error").getBoolean("retrying"))
    }

    @Test
    fun activeServerAndServerListEvents() {
        val enrolled = idle.on(Event.SessionStarted, Event.Enrolled(Fixtures.enrollment()))
        assertEquals("10.66.0.7", enrolled.assignedIp)
        // The same server described again keeps the address; another server drops it.
        assertEquals("10.66.0.7", enrolled.on(Event.ActiveServer(ServerInfo(url, "Стрекоза", "Амстердам", null))).assignedIp)
        val other = enrolled.on(Event.ActiveServer(ServerInfo("https://b.example.com", "B", null, null)))
        assertNull(other.assignedIp)
        assertEquals("https://b.example.com", other.server.url)
        assertEquals(Status.CONNECTING, other.status)

        // Neither means anything before a server is configured.
        val setup = VpnState(status = Status.SETUP)
        assertSame(setup, setup.on(Event.ActiveServer(ServerInfo(url))))
        assertSame(setup, setup.on(Event.Servers(listOf(ServerEntry(url)), ServerMode.MANUAL)))

        // Changing the root server empties the list until the engine publishes the new one.
        val listed = idle.on(Event.Servers(listOf(ServerEntry(url)), ServerMode.MANUAL))
        val changed = listed.on(Event.ServerChanged("https://other.example.com"))
        assertEquals(emptyList<ServerEntry>(), changed.servers)
        assertEquals(ServerMode.AUTO, changed.serverMode)
    }

    @Test
    fun jsonUsesExplicitNullsAndEscapesHostileText() {
        val setup = VpnState(status = Status.SETUP).toJson("1.0.0")
        for (key in listOf("error", "connectedSince", "lastHandshake", "assignedIp")) assertTrue(key, setup.isNull(key) && setup.has(key))
        for (key in listOf("url", "name", "location", "endpoint")) assertTrue(key, setup.getJSONObject("server").isNull(key))

        val hostile = "\"); alert(1); (\"</script>\n\u2028"
        val text = idle.on(Event.Failed(VpnError("x", hostile))).toJson("1.0.0").toString()
        // Still one valid JSON document, and the text comes back unchanged.
        assertEquals(hostile, JSONObject(text).getJSONObject("error").getString("message"))
        assertTrue(!text.contains('\n'))
    }

    @Test
    fun statusWireNamesMatchTheContract() {
        assertEquals(
            listOf("setup", "permission", "disconnected", "connecting", "connected", "disconnecting", "error"),
            Status.entries.map { it.wire },
        )
    }

    @Test
    fun tunnelIsWantedWhileTheClientTriesByItself() {
        val wanted = Status.entries.filter { VpnState(status = it).tunnelWanted }
        assertEquals(listOf(Status.CONNECTING, Status.CONNECTED), wanted)
        assertEquals(true, VpnState(status = Status.ERROR, error = VpnError("network", "x", retrying = true)).tunnelWanted)
        assertEquals(false, VpnState(status = Status.ERROR, error = VpnError("rejected", "x", retrying = false)).tunnelWanted)
    }
}
