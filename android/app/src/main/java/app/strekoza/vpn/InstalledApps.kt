package app.strekoza.vpn

import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.util.Log
import android.webkit.WebResourceResponse
import androidx.core.graphics.drawable.toBitmap
import androidx.webkit.WebViewAssetLoader
import app.strekoza.vpn.core.DirectChoice
import app.strekoza.vpn.core.LaunchableApp
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream

/**
 * The applications of this device, for the white list. Android 11+ shows an app only those
 * others its manifest asks for; ours asks for everything that has a launcher icon, which is all a
 * user could look for in the list. What is found is shown to the user and never leaves the device.
 */
class InstalledApps(context: Context) {
    private val packages: PackageManager = context.applicationContext.packageManager

    /** Their package names. */
    fun launchable(): Set<String> = query().mapTo(HashSet()) { it.packageName }

    /** With their names, which takes a second or two on a phone with many applications. */
    fun list(): List<LaunchableApp> =
        query().map { LaunchableApp(it.packageName, it.loadLabel(packages).toString().trim().ifEmpty { it.packageName }) }

    private fun query(): List<ApplicationInfo> {
        val launcher = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        return packages.queryIntentActivities(launcher, 0).map { it.activityInfo.applicationInfo }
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
        path.takeIf(DirectChoice::isPackage)?.let(::icon)?.let { png ->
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
