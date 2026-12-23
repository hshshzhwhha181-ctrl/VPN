import org.gradle.api.DefaultTask
import org.gradle.api.GradleException
import org.gradle.api.file.ConfigurableFileCollection
import org.gradle.api.file.DirectoryProperty
import org.gradle.api.file.FileSystemOperations
import org.gradle.api.provider.Property
import org.gradle.api.tasks.IgnoreEmptyDirectories
import org.gradle.api.tasks.Input
import org.gradle.api.tasks.InputFiles
import org.gradle.api.tasks.OutputDirectory
import org.gradle.api.tasks.PathSensitive
import org.gradle.api.tasks.PathSensitivity
import org.gradle.api.tasks.TaskAction
import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import java.security.MessageDigest
import javax.inject.Inject

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
}

/** A build setting taken from a Gradle property (-Pname=...) or, failing that, the environment. */
fun setting(name: String): String? =
    providers.gradleProperty(name).orElse(providers.environmentVariable(name)).orNull?.trim()?.takeIf { it.isNotEmpty() }

fun buildConfigString(value: String?): String =
    "\"" + (value ?: "").replace("\\", "\\\\").replace("\"", "\\\"") + "\""

/** The comma-separated values of [listName] followed by the single value of its alias [singleName]. */
fun settingList(listName: String, singleName: String): List<String> =
    (setting(listName).orEmpty().split(',') + setting(singleName).orEmpty()).map { it.trim() }.filter { it.isNotEmpty() }

// Baked-in client configuration. All of it is optional; without a server URL the result is a
// developer build that starts in the "setup" state and asks for a server address.
//   VPN_SERVER_URLS     base URLs of every server of the fleet, comma-separated (VPN_SERVER_URL: one more)
//   VPN_SERVER_LOCATIONS  where they stand, in the same order, e.g. Stockholm,Frankfurt: the app
//                       shows the flags before a server has answered
//   VPN_ENROLL_KEY      the enroll key the fleet shares
//   VPN_SERVER_PUBKEYS  server public keys the client accepts, comma-separated (VPN_SERVER_PUBKEY: one more)
val vpnServerUrls = settingList("VPN_SERVER_URLS", "VPN_SERVER_URL").map { it.trimEnd('/') }.also { urls ->
    urls.forEach {
        if (!Regex("^https?://[^\\s/?#@,]+$").matches(it)) {
            throw GradleException("VPN_SERVER_URLS entries must look like https://host[:port], got: $it")
        }
    }
    val servers = urls.distinct().size
    if (servers > 16) throw GradleException("VPN_SERVER_URLS: at most 16 servers, got $servers")
}
// Each belongs to the address at the same place of the list; an empty one is not known.
val vpnServerLocations = setting("VPN_SERVER_LOCATIONS").orEmpty().split(',').map { it.trim() }.also { places ->
    if (places.size > vpnServerUrls.size && places.any { it.isNotEmpty() }) {
        throw GradleException("VPN_SERVER_LOCATIONS: ${places.size} places for ${vpnServerUrls.size} servers")
    }
    if (places.any { it.length > 64 || it.any(Char::isISOControl) }) {
        throw GradleException("VPN_SERVER_LOCATIONS entries must be short names of places")
    }
}
val vpnEnrollKey = setting("VPN_ENROLL_KEY")?.also {
    if (!Regex("^[\\x21-\\x7E]{1,256}$").matches(it)) {
        throw GradleException("VPN_ENROLL_KEY must be 1-256 printable ASCII characters without spaces")
    }
}
val vpnServerPubkeys = settingList("VPN_SERVER_PUBKEYS", "VPN_SERVER_PUBKEY").onEach {
    if (!Regex("^[A-Za-z0-9+/]{43}=$").matches(it)) {
        throw GradleException("VPN_SERVER_PUBKEYS entries must be base64 server public keys (44 characters), got: $it")
    }
}

// The AmneziaWG tunnel library has no official Maven artifact. It is built from pinned upstream
// commits by scripts/build-awg-tunnel.sh and consumed as a file; nothing is downloaded prebuilt.
val awgTunnelVersion: String = providers.gradleProperty("strekoza.awgTunnelVersion").get()
val awgTunnelAar: File = rootProject.file("libs/awg-tunnel-$awgTunnelVersion.aar")
// A library from before the last change of awg-tunnel.patch has the same file name. The app would work
// with it, only without what the change was for.
val awgTunnelInfo: File = rootProject.file("libs/awg-tunnel-$awgTunnelVersion.buildinfo")
fun sha256(file: File): String =
    MessageDigest.getInstance("SHA-256").digest(file.readBytes()).joinToString("") { "%02x".format(it) }
val awgTunnelFits: Boolean = awgTunnelAar.isFile && awgTunnelInfo.isFile && awgTunnelInfo.readText().let {
    "patch=${sha256(rootProject.file("scripts/awg-tunnel.patch"))}" in it && "sha256=${sha256(awgTunnelAar)}" in it
}
if (!awgTunnelFits) {
    throw GradleException(
        "The AmneziaWG tunnel library is missing or older than scripts/awg-tunnel.patch: $awgTunnelAar\n" +
            "Build it from the pinned upstream sources (needs the Android SDK; takes a few minutes):\n" +
            "    ${rootProject.file("scripts/build-awg-tunnel.sh")}"
    )
}

val releaseKeystore = setting("ANDROID_KEYSTORE_FILE")

android {
    namespace = "app.strekoza.vpn"
    compileSdk = 36

    defaultConfig {
        applicationId = "app.strekoza.vpn"
        minSdk = 24
        targetSdk = 36
        versionCode = providers.gradleProperty("strekoza.versionCode").get().toInt()
        versionName = providers.gradleProperty("strekoza.versionName").get()

        buildConfigField("String", "VPN_SERVER_URLS", buildConfigString(vpnServerUrls.joinToString(",")))
        buildConfigField("String", "VPN_SERVER_LOCATIONS", buildConfigString(vpnServerLocations.joinToString(",")))
        buildConfigField("String", "VPN_ENROLL_KEY", buildConfigString(vpnEnrollKey))
        buildConfigField("String", "VPN_SERVER_PUBKEYS", buildConfigString(vpnServerPubkeys.joinToString(",")))
    }

    signingConfigs {
        if (releaseKeystore != null) {
            create("release") {
                storeFile = rootProject.file(releaseKeystore)
                storePassword = setting("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = setting("ANDROID_KEY_ALIAS")
                keyPassword = setting("ANDROID_KEY_PASSWORD") ?: setting("ANDROID_KEYSTORE_PASSWORD")
                // Not on by default. v3 (Android 9+) is what makes it possible to change the key later.
                enableV2Signing = true
                enableV3Signing = true
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            // Without ANDROID_KEYSTORE_FILE the release APK is signed with the debug key, so CI
            // always produces an installable artifact. Consequence: Android only installs an
            // update over an existing app when both are signed with the SAME key, and the debug
            // key differs per machine. Anyone distributing the app must set the ANDROID_KEYSTORE_*
            // variables and keep that keystore, or users will have to uninstall to update.
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        // The AmneziaWG tunnel library uses java.time, streams and records on minSdk 24.
        isCoreLibraryDesugaringEnabled = true
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        buildConfig = true
    }

    androidResources {
        // The app is Russian-only; drop the dozens of translations the AndroidX libraries carry.
        localeFilters += "ru"
    }

    packaging {
        jniLibs {
            // The tunnel AAR also ships the root-only awg / awg-quick command line tools (as
            // libwg.so / libwg-quick.so). This app only uses the userspace GoBackend
            // (libwg-go.so), so they are left out of the APK.
            excludes += setOf("**/libwg.so", "**/libwg-quick.so")
        }
        resources {
            // Build-tool leftovers nothing reads at runtime.
            excludes += setOf("DebugProbesKt.bin", "kotlin-tooling-metadata.json")
        }
    }

    lint {
        abortOnError = true
        checkReleaseBuilds = true
        // Dependency versions are pinned on purpose (AGP 9 needs Gradle 9, for one) and bumped as
        // a deliberate maintenance step. These checks also query the network, which would make
        // the lint result differ from one CI run to the next.
        disable += setOf("GradleDependency", "NewerVersionAvailable", "AndroidGradlePluginVersion")
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_17
    }
}

/**
 * Copies the shared web UI (../web/app and ../web/shared) into a generated assets directory so
 * the APK serves exactly the files the desktop app and the website use. The relative layout is
 * preserved (assets/app, assets/shared), which keeps "../shared/..." references working.
 */
abstract class SyncWebAssets : DefaultTask() {
    @get:Input
    abstract val webDir: Property<String>

    @get:InputFiles
    @get:PathSensitive(PathSensitivity.RELATIVE)
    @get:IgnoreEmptyDirectories
    abstract val sources: ConfigurableFileCollection

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    @get:Inject
    abstract val fs: FileSystemOperations

    @TaskAction
    fun sync() {
        val web = File(webDir.get())
        if (!File(web, "app/index.html").isFile) {
            throw GradleException(
                "The app UI was not found at ${File(web, "app/index.html")}. " +
                    "Build from the monorepo, or point -Pstrekoza.webDir at the web/ directory."
            )
        }
        fs.sync {
            from(File(web, "app")) { into("app") }
            from(File(web, "shared")) { into("shared") }
            // Developer-only files have no place in the shipped app.
            exclude("**/.*", "**/test/**", "**/*.md", "**/*.map")
            into(outputDir)
        }
    }
}

val webSourceDir: File = providers.gradleProperty("strekoza.webDir").orNull?.let { file(it) }
    ?: rootProject.file("../web")

androidComponents {
    onVariants { variant ->
        val taskName = "sync${variant.name.replaceFirstChar(Char::uppercase)}WebAssets"
        val syncWebAssets = tasks.register<SyncWebAssets>(taskName) {
            webDir.set(webSourceDir.absolutePath)
            sources.from(fileTree(File(webSourceDir, "app")), fileTree(File(webSourceDir, "shared")))
        }
        // AGP assigns the output directory (under build/generated) and wires the task into the
        // variant's asset merging.
        variant.sources.assets?.addGeneratedSourceDirectory(syncWebAssets, SyncWebAssets::outputDir)
    }
}

// LiveServerContractTest runs only against a server named in the environment; declaring the
// variables as task inputs re-runs the tests when they change instead of reusing an old result.
tasks.withType<Test>().configureEach {
    // DirectListTest reads the shipped list from here, which Gradle would not notice.
    inputs.dir("src/main/res/raw").withPathSensitivity(PathSensitivity.RELATIVE)
    listOf("STREKOZA_TEST_SERVER_URL", "STREKOZA_TEST_ENROLL_KEY").forEach { name ->
        inputs.property(name, providers.environmentVariable(name).orElse(""))
    }
}

dependencies {
    coreLibraryDesugaring(libs.desugar)

    implementation(files(awgTunnelAar))
    // A file dependency carries no POM: these are what the tunnel library itself depends on.
    implementation(libs.androidx.annotation)
    implementation(libs.androidx.collection)
    implementation(libs.androidx.core)
    implementation(libs.androidx.activity)
    implementation(libs.androidx.webkit)
    implementation(libs.coroutines.android)

    testImplementation(libs.junit)
    testImplementation(libs.coroutines.test)
    testImplementation(libs.json)
}
