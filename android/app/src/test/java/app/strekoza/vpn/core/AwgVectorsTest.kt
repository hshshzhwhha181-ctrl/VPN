package app.strekoza.vpn.core

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Runs the validation vectors shared with the server, the web setup page and the desktop client
 * (tests/contract/awg-vectors.json at the repository root): one truth for what a valid `awg`
 * object is. Each case is fed through [EnrollResponse.parse] as a complete enroll response.
 */
class AwgVectorsTest {
    private fun vectors(): File {
        var dir: File? = File(System.getProperty("user.dir")).absoluteFile
        while (dir != null) {
            val candidate = File(dir, "tests/contract/awg-vectors.json")
            if (candidate.isFile) return candidate
            dir = dir.parentFile
        }
        throw AssertionError("tests/contract/awg-vectors.json not found above ${System.getProperty("user.dir")}")
    }

    private fun verdict(body: String): String = try {
        EnrollResponse.parse(body, Fixtures.SERVER_URL, pinnedServerKeys = emptySet(), ownPublicKey = null)
        "ok"
    } catch (e: InvalidEnrollmentException) {
        when (e.reason) {
            InvalidEnrollmentException.Reason.UPDATE_REQUIRED -> "update_required"
            InvalidEnrollmentException.Reason.MALFORMED -> "invalid"
            InvalidEnrollmentException.Reason.KEY_MISMATCH -> throw AssertionError("unexpected key mismatch", e)
        }
    }

    @Test
    fun everySharedCaseGetsTheAgreedVerdict() {
        val cases = JSONObject(vectors().readText()).getJSONArray("cases")
        assertTrue(cases.length() > 150)
        val wrong = mutableListOf<String>()
        for (index in 0 until cases.length()) {
            val case = cases.getJSONObject(index)
            val body = JSONObject(Fixtures.response(peer = { put("mtu", case.getInt("mtu")) }))
            if (case.has("awg")) body.put("awg", case.get("awg")) else body.remove("awg")
            val got = verdict(body.toString())
            if (got != case.getString("expect")) wrong += "${case.getString("name")}: expected ${case.getString("expect")}, got $got"
        }
        assertEquals(emptyList<String>(), wrong)
    }
}
