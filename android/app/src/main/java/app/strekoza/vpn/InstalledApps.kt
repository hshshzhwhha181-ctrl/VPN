package app.strekoza.vpn

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.util.Log
import android.webkit.WebResourceResponse
import androidx.core.graphics.drawable.toBitmap
import androidx.webkit.WebViewAssetLoader
import app.strekoza.vpn.core.AppList
import app.strekoza.vpn.core.BypassApps
import app.strekoza.vpn.core.LaunchableApp
import org.json.JSONArray
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream

/**
 * The applications of this device, for "Приложения мимо VPN". Android 11+ shows an app only those
 * others its manifest asks for; ours asks for everything that has a launcher icon, which is all a
 * user could look for in the list. The list is shown to the user and never leaves the device.
 */
class InstalledApps(context: Context) {
    private val context = context.applicationContext
    private val packages: PackageManager = this.context.packageManager

    /** Those of [ids] that are installed. A package this app cannot see cannot be excluded either. */
    fun installed(ids: Set<String>): Set<String> = ids.filterTo(LinkedHashSet()) { id ->
        try {
            packages.getApplicationInfo(id, 0)
            true
        } catch (_: PackageManager.NameNotFoundException) {
            false
        }
    }

    /** The list for the page; takes a second or two on a phone with many applications. */
    fun list(selected: Set<String>): JSONArray {
        val launcher = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val apps = packages.queryIntentActivities(launcher, 0).map {
            val info = it.activityInfo.applicationInfo
            LaunchableApp(info.packageName, info.loadLabel(packages).toString().trim().ifEmpty { info.packageName })
        }
        val recommended = context.resources.getStringArray(R.array.recommended_bypass_apps).asList()
        return AppList.toJson(apps, recommended, selected, context.packageName)
    }

    /** The icon of an application as PNG, or null when there is no such application. */
    private fun icon(id: String): ByteArray? = try {
        val bitmap = packages.getApplicationIcon(id).toBitmap(ICON_PX, ICON_PX, Bitmap.Config.ARGB_8888)
        ByteArrayOutputStream().also { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }.toByteArray()
    } catch (_: PackageManager.NameNotFoundException) {
        null
    } catch (e: RuntimeException) {
        // Icons are drawn from other people's resources.
        Log.w(TAG, "No icon for $id", e)
        null
    }

    /** Serves `/appicon/<package id>` to the page. */
    val iconHandler = WebViewAssetLoader.PathHandler { path ->
        path.takeIf(BypassApps::isPackage)?.let(::icon)?.let { png ->
            WebResourceResponse("image/png", null, ByteArrayInputStream(png)).apply {
                responseHeaders = mapOf("Cache-Control" to "max-age=3600")
            }
        }
    }

    private companion object {
        const val TAG = "Strekoza/Apps"
        const val ICON_PX = 96
    }
}
