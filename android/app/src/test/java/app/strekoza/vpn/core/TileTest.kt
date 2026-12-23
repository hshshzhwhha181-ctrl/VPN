package app.strekoza.vpn.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TileTest {
    private fun failed(code: ErrorCode, retrying: Boolean) = VpnState(status = Status.ERROR, error = VpnError(code.code, "x", retrying))

    @Test
    fun oneTapTurnsItOnAndOneTapTurnsItOff() {
        assertEquals(TileView(lit = false, TileHint.OFF, TileTap.CONNECT), TileView.of(VpnState(Status.DISCONNECTED)))
        assertEquals(TileView(lit = true, TileHint.CONNECTING, TileTap.DISCONNECT), TileView.of(VpnState(Status.CONNECTING)))
        assertEquals(TileView(lit = true, TileHint.CONNECTED, TileTap.DISCONNECT), TileView.of(VpnState(Status.CONNECTED)))
        // Whatever the state, a lit tile can be switched off and a dark one never is.
        for (status in Status.entries) for (retrying in listOf(true, false)) {
            val state = if (status == Status.ERROR) failed(ErrorCode.NETWORK, retrying) else VpnState(status)
            val view = TileView.of(state)
            assertEquals("$state", state.tunnelWanted, view.lit)
            assertEquals("$state", view.lit, view.tap == TileTap.DISCONNECT)
        }
    }

    @Test
    fun aPauseIsNamedAndATapEndsIt() {
        val paused = VpnState(Status.DISCONNECTED, pausedUntil = 1_000)
        assertEquals(TileView(lit = false, TileHint.PAUSE, TileTap.CONNECT), TileView.of(paused))
    }

    @Test
    fun onlyAWorkingTunnelIsCalledConnected() {
        for (status in Status.entries) assertEquals("$status", status == Status.CONNECTED, TileView.of(VpnState(status)).hint == TileHint.CONNECTED)
    }

    @Test
    fun aClientThatKeepsTryingSaysWhyItIsNotThereYet() {
        assertEquals(TileHint.WHITELIST, TileView.of(failed(ErrorCode.WHITELIST, retrying = true)).hint)
        assertEquals(TileHint.OFFLINE, TileView.of(failed(ErrorCode.OFFLINE, retrying = true)).hint)
        assertEquals(TileHint.NO_CONNECTION, TileView.of(failed(ErrorCode.ALL_SERVERS_DOWN, retrying = true)).hint)
        assertTrue(TileView.of(failed(ErrorCode.WHITELIST, retrying = true)).lit)
    }

    @Test
    fun whatTheUserHasToSettleOpensTheApp() {
        assertEquals(TileTap.OPEN_APP, TileView.of(VpnState(Status.SETUP)).tap)
        assertEquals(TileTap.OPEN_APP, TileView.of(failed(ErrorCode.ENROLL_KEY_INVALID, retrying = false)).tap)
        assertEquals(TileTap.OPEN_APP, TileView.of(failed(ErrorCode.UPDATE_REQUIRED, retrying = false)).tap)
        // These are asked for, or tried again, right from the panel.
        assertEquals(TileTap.CONNECT, TileView.of(VpnState(Status.PERMISSION)).tap)
        assertEquals(TileTap.CONNECT, TileView.of(failed(ErrorCode.BACKGROUND_START, retrying = false)).tap)
        assertFalse(TileView.of(failed(ErrorCode.BACKGROUND_START, retrying = false)).lit)
    }
}
