# Methods of the object exposed to the page as window.StrekozaAndroid are called by name from
# JavaScript, so both the methods and their names must survive shrinking.
-keepclassmembers class app.strekoza.vpn.WebBridge {
    @android.webkit.JavascriptInterface <methods>;
}

# The WireGuard tunnel library ships no consumer rules. Its native library (libwg-go.so) binds to
# GoBackend's native methods by their JNI names, so the class and method names must stay intact.
-keepclasseswithmembernames class com.wireguard.android.backend.GoBackend {
    native <methods>;
}

# Readable stack traces from release builds.
-keepattributes SourceFile,LineNumberTable
