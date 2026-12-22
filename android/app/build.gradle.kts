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

// Baked-in client configuration. All three are optional; an empty server URL produces a
// developer build that starts in the "setup" state and asks for a server address.
val vpnServerUrl = setting("VPN_SERVER_URL")?.also {
    if (!Regex("^https?://[^\\s/?#@]+/?$").matches(it)) {
        throw GradleException("VPN_SERVER_URL must look like https://host[:port], got: $it")
    }
}
val vpnEnrollKey = setting("VPN_ENROLL_KEY")?.also {
    if (!Regex("^[\\x21-\\x7E]{1,256}$").matches(it)) {
        throw GradleException("VPN_ENROLL_KEY must be 1-256 printable ASCII characters without spaces")
    }
}
val vpnServerPubkey = setting("VPN_SERVER_PUBKEY")?.also {
    if (!Regex("^[A-Za-z0-9+/]{43}=$").matches(it)) {
        throw GradleException("VPN_SERVER_PUBKEY must be a base64 WireGuard public key (44 characters)")
    }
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

        buildConfigField("String", "VPN_SERVER_URL", buildConfigString(vpnServerUrl))
        buildConfigField("String", "VPN_ENROLL_KEY", buildConfigString(vpnEnrollKey))
        buildConfigField("String", "VPN_SERVER_PUBKEY", buildConfigString(vpnServerPubkey))
    }

    signingConfigs {
        if (releaseKeystore != null) {
            create("release") {
                storeFile = rootProject.file(releaseKeystore)
                storePassword = setting("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = setting("ANDROID_KEY_ALIAS")
                keyPassword = setting("ANDROID_KEY_PASSWORD") ?: setting("ANDROID_KEYSTORE_PASSWORD")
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
        // The WireGuard tunnel library uses java.time, streams and records on minSdk 24.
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
            // The tunnel AAR also ships the root-only wg / wg-quick command line tools. This app
            // only uses the userspace GoBackend (libwg-go.so), so they are left out of the APK.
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
    listOf("STREKOZA_TEST_SERVER_URL", "STREKOZA_TEST_ENROLL_KEY").forEach { name ->
        inputs.property(name, providers.environmentVariable(name).orElse(""))
    }
}

dependencies {
    coreLibraryDesugaring(libs.desugar)

    implementation(libs.wireguard.tunnel)
    implementation(libs.androidx.core)
    implementation(libs.androidx.activity)
    implementation(libs.androidx.webkit)
    implementation(libs.coroutines.android)

    testImplementation(libs.junit)
    testImplementation(libs.coroutines.test)
    testImplementation(libs.json)
}
