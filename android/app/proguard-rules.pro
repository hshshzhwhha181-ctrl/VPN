# Methods of the object exposed to the page as window.StrekozaAndroid are called by name from
# JavaScript, so both the methods and their names must survive shrinking.
-keepclassmembers class app.strekoza.vpn.WebBridge {
    @android.webkit.JavascriptInterface <methods>;
}

# The AmneziaWG tunnel library ships no consumer rules. Its native library (libwg-go.so) binds to
# the native methods by their JNI names (Java_org_amnezia_awg_GoBackend_awgTurnOn and friends), so
# that class and its method names must stay intact. Note the package: the natives live in
# org.amnezia.awg.GoBackend, not in the org.amnezia.awg.backend.GoBackend the app talks to.
-keepclasseswithmembernames class org.amnezia.awg.GoBackend {
    native <methods>;
}

# Readable stack traces from release builds, and readable causes in the diagnostic report.
-keepnames class * extends java.lang.Throwable
-keepattributes SourceFile,LineNumberTable
