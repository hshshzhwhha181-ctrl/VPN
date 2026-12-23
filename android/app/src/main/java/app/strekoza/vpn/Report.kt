package app.strekoza.vpn

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.os.Build
import android.os.Process
import android.util.Log
import android.widget.Toast
import app.strekoza.vpn.core.DirectInfo
import app.strekoza.vpn.core.EventLog
import app.strekoza.vpn.core.NetAddr
import app.strekoza.vpn.core.Redactor
import app.strekoza.vpn.core.VpnState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException

/**
 * "Скопировать отчёт": what a developer needs to know about a problem on a phone without a cable.
 * The text contains no keys and no IP addresses except the servers' own (see [Redactor]), is
 * put on the clipboard and is never sent anywhere by the app.
 */
object Report {
    suspend fun copy(context: Context) {
        val text = withContext(Dispatchers.IO) { build(context.applicationContext as StrekozaApp) }
        val copied = try {
            context.getSystemService(ClipboardManager::class.java)
                .setPrimaryClip(ClipData.newPlainText(context.getString(R.string.report_action), text))
            true
        } catch (e: RuntimeException) {
            Log.w(TAG, "Clipboard refused the report", e)
            false
        }
        Toast.makeText(context, if (copied) R.string.report_copied else R.string.report_failed, Toast.LENGTH_LONG).show()
    }

    private fun build(app: StrekozaApp): String {
        val state = app.vpn.state.value
        val hosts = state.servers.map { it.url.substringAfter("://") } + listOfNotNull(state.server.endpoint)
        val redactor = Redactor(
            keepHosts = hosts.flatMapTo(HashSet()) { host -> listOf(host.removeSurrounding("[", "]"), NetAddr.parseHostPort(host)?.host.orEmpty()) },
            secrets = app.controller.reportSecrets(),
        )
        val text = buildString {
            appendLine("Стрекоза VPN: отчёт, ${EventLog.format(System.currentTimeMillis())}")
            appendLine("Приложение ${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE}, ${BuildConfig.BUILD_TYPE})")
            appendLine("Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT}), ${Build.MANUFACTURER} ${Build.MODEL}, ${Build.SUPPORTED_ABIS.firstOrNull()}")
            appendLine("Сборка системы ${Build.DISPLAY}")
            appendState(state, online = app.controller.online)
            section("События", app.controller.events.lines())
            section("Прошлые завершения", pastExits(app))
            section("Последний сбой", CrashNote.read(app))
            section("Журнал", logTail())
        }
        return redactor.redact(text)
    }

    private fun StringBuilder.appendState(state: VpnState, online: Boolean) {
        append("Состояние: ").append(state.status.wire)
        state.error?.let { append(", ошибка ").append(it.code).append(if (it.retrying) " (повторяем)" else "") }
        appendLine(if (online) "" else ", нет сети")
        appendLine("Автоподключение: ${if (state.autoConnect) "да" else "нет"}, выбор сервера: ${state.serverMode.wire}")
        appendLine("Сеть: ${state.networkType?.wire ?: "?"}, пинг через туннель: ${state.pingMs ?: "?"} мс, фильтр рекламы: ${if (state.adblock) "да" else "нет"}")
        // Only how many: which applications and sites somebody uses is nobody's business.
        appendLine("Белый список: ${state.direct?.let(::describe) ?: "?"}")
        appendLine("Принято ${state.rxBytes}, отправлено ${state.txBytes}, рукопожатие ${state.lastHandshake?.let(EventLog::format) ?: "нет"}")
        for (server in state.servers) appendLine("Сервер ${server.url}: ${server.status.wire}, ${server.latencyMs ?: "?"} мс")
    }

    private fun describe(direct: DirectInfo): String = when {
        !direct.enabled -> "выключен"
        direct.blocked -> "не действует, система запрещает соединения без VPN"
        else -> "приложений ${direct.apps}, сайтов ${direct.sites}, своих ${direct.own.size}, наборы ${direct.groups.joinToString("+") { it.wire }.ifEmpty { "нет" }}"
    }

    private fun StringBuilder.section(title: String, lines: List<String>) {
        if (lines.isEmpty()) return
        appendLine().append("== ").append(title).appendLine(" ==")
        lines.forEach(::appendLine)
    }

    /** Why the system or a crash ended the app before: the first question on phones that like to kill apps. */
    private fun pastExits(context: Context): List<String> {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return emptyList()
        return try {
            context.getSystemService(ActivityManager::class.java)
                .getHistoricalProcessExitReasons(null, 0, 0)
                // The others are WebView's helper processes, which come and go.
                .filter { it.processName == context.packageName }
                .take(MAX_EXITS)
                .map { "${EventLog.format(it.timestamp)} ${reason(it)} ${it.description.orEmpty()}".trim() }
        } catch (e: RuntimeException) {
            Log.w(TAG, "Exit reasons are unavailable", e)
            emptyList()
        }
    }

    @androidx.annotation.RequiresApi(Build.VERSION_CODES.R)
    private fun reason(info: ApplicationExitInfo): String = when (info.reason) {
        ApplicationExitInfo.REASON_ANR -> "ANR"
        ApplicationExitInfo.REASON_CRASH -> "CRASH"
        ApplicationExitInfo.REASON_CRASH_NATIVE -> "CRASH_NATIVE"
        ApplicationExitInfo.REASON_LOW_MEMORY -> "LOW_MEMORY"
        ApplicationExitInfo.REASON_SIGNALED -> "SIGNALED ${info.status}"
        ApplicationExitInfo.REASON_USER_REQUESTED -> "USER_REQUESTED"
        ApplicationExitInfo.REASON_USER_STOPPED -> "USER_STOPPED"
        else -> "reason ${info.reason}"
    }

    /** The app's own part of the system log; reading it needs no permission. */
    private fun logTail(): List<String> = try {
        val process = ProcessBuilder("logcat", "-d", "-v", "time", "--pid=${Process.myPid()}", "-t", "3000").redirectErrorStream(true).start()
        val tail = ArrayDeque<String>()
        process.inputStream.bufferedReader().useLines { lines ->
            for (line in lines) {
                if (LOG_TAGS.none { it in line } || "): \tat " in line) continue
                tail.addLast(line.take(MAX_LINE))
                if (tail.size > MAX_LOG_LINES) tail.removeFirst()
            }
        }
        tail
    } catch (e: IOException) {
        listOf("Журнал недоступен: ${e.message}")
    }

    private const val TAG = "Strekoza/Report"
    private const val MAX_EXITS = 5
    private const val MAX_LOG_LINES = 150
    private const val MAX_LINE = 300
    private val LOG_TAGS = listOf("AmneziaWG/", "Strekoza/")
}

/** Remembers the last crash across the restart it causes, for the report. */
object CrashNote {
    fun install(context: Context) {
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            try {
                file(context).writeText("${EventLog.format(System.currentTimeMillis())} ${thread.name}\n${Log.getStackTraceString(error)}")
            } catch (_: Throwable) {
                // Out of memory or disk: the crash itself matters more.
            }
            previous?.uncaughtException(thread, error)
        }
    }

    fun read(context: Context): List<String> = try {
        file(context).takeIf { it.exists() }?.useLines { it.take(MAX_LINES).toList() }.orEmpty()
    } catch (_: IOException) {
        emptyList()
    }

    private fun file(context: Context) = File(context.noBackupFilesDir, "last_crash.txt")

    private const val MAX_LINES = 40
}
