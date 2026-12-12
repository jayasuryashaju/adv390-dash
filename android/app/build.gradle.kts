import org.gradle.api.DefaultTask
import org.gradle.api.file.DirectoryProperty
import org.gradle.api.tasks.InputDirectory
import org.gradle.api.tasks.InputFile
import org.gradle.api.tasks.OutputDirectory
import org.gradle.api.tasks.PathSensitive
import org.gradle.api.tasks.PathSensitivity
import org.gradle.api.tasks.TaskAction
import org.gradle.api.file.RegularFileProperty

plugins {
    id("com.android.application")
}

// The version code comes from the GitHub build (-PbikeDashVersion=N); local builds stay below it.
val bikeDashVersion = (findProperty("bikeDashVersion") as String?)?.toInt() ?: 5

android {
    namespace = "dev.adv390.dash"
    compileSdk {
        version = release(37) { minorApiLevel = 1 }
    }

    defaultConfig {
        applicationId = "dev.adv390.dash"
        minSdk = 33
        targetSdk = 37
        versionCode = bikeDashVersion
        versionName = "0.4.$bikeDashVersion"
    }

    buildTypes {
        debug {
            // Installs beside the built-in Bike Dash for trying changes on the unit.
            applicationIdSuffix = ".test"
        }
        release {
            optimization { enable = true }
            // Signed with the debug key here; the GitHub build and the ROM sign it with the platform key.
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

/**
 * The dashboard itself: the repo's web/ folder, without the service worker (the app serves the files),
 * and with native-ble-android.js loaded before app.js so the page finds window.NativeBle.
 */
abstract class BundleWeb : DefaultTask() {
    @get:InputDirectory @get:PathSensitive(PathSensitivity.RELATIVE) abstract val web: DirectoryProperty
    @get:InputFile @get:PathSensitive(PathSensitivity.NONE) abstract val shim: RegularFileProperty
    @get:OutputDirectory abstract val outputDir: DirectoryProperty

    @TaskAction
    fun bundle() {
        val out = outputDir.get().asFile.resolve("web")
        out.parentFile.deleteRecursively()
        web.get().asFile.copyRecursively(out)
        out.resolve("sw.js").delete()
        shim.get().asFile.copyTo(out.resolve("native-ble-android.js"))
        val index = out.resolve("index.html")
        val tag = "<script type=\"module\" src=\"app.js\">"
        val html = index.readText()
        check(html.contains(tag)) { "web/index.html: app.js script tag not found" }
        index.writeText(html.replace(tag, "<script src=\"native-ble-android.js\"></script>\n  $tag"))
    }
}

val bundleWeb = tasks.register<BundleWeb>("bundleWeb") {
    web.set(rootProject.layout.projectDirectory.dir("../web"))
    shim.set(layout.projectDirectory.file("src/main/js/native-ble-android.js"))
    outputDir.set(layout.buildDirectory.dir("generated/web-assets"))
}

androidComponents {
    onVariants { variant ->
        variant.sources.assets?.addGeneratedSourceDirectory(bundleWeb, BundleWeb::outputDir)
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.19.1")
    implementation("androidx.activity:activity-ktx:1.13.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.11.1")
    testImplementation("junit:junit:4.13.2")
}
