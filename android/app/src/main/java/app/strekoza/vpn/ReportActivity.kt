package app.strekoza.vpn

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch

/**
 * The launcher shortcut "Скопировать отчёт" (long press on the app icon). An activity of its own
 * so that it works even when the main screen does not, and so that no other app can trigger it.
 */
class ReportActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        lifecycleScope.launch {
            Report.copy(this@ReportActivity)
            finish()
        }
    }
}
