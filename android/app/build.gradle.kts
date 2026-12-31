import java.util.Properties

plugins { id("com.android.application"); id("org.jetbrains.kotlin.android") }

// Release signing: android/keystore.properties (git-ignored) with KEYSTORE_FILE,
// KEYSTORE_PASSWORD, KEY_ALIAS and KEY_PASSWORD. Without it only the debug
// build can be installed.
val keystore = Properties().apply {
    val f = rootProject.file("keystore.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}

android {
    namespace = "id.nms.mobile"
    compileSdk = 34
    defaultConfig {
        applicationId = "id.nms.mobile"
        minSdk = 26
        targetSdk = 34
        versionCode = 10
        versionName = "2.8.0"
    }
    if (keystore.isNotEmpty()) {
        signingConfigs.create("release") {
            storeFile = rootProject.file(keystore.getProperty("KEYSTORE_FILE"))
            storePassword = keystore.getProperty("KEYSTORE_PASSWORD")
            keyAlias = keystore.getProperty("KEY_ALIAS")
            keyPassword = keystore.getProperty("KEY_PASSWORD")
        }
        buildTypes.getByName("release").signingConfig = signingConfigs.getByName("release")
    }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    kotlinOptions { jvmTarget = "17" }
    lint { checkReleaseBuilds = false }        // needs a large download; the tests run instead
    buildFeatures { buildConfig = true }
    testOptions { unitTests.isIncludeAndroidResources = true }
}

dependencies {
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.robolectric:robolectric:4.12.2")
}
