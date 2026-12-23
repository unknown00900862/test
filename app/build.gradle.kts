plugins {
    alias(libs.plugins.android.application)
    // Applies the google-services.json config at build time
    id("com.google.gms.google-services")
}

android {
    namespace = "com.example.familysafety"
    compileSdk {
        version = release(37)
    }

    defaultConfig {
        applicationId = "com.example.familysafety"
        minSdk = 26
        targetSdk = 37
        versionCode = 53
        versionName = "1.52"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    buildTypes {
        release {
            optimization {
                enable = true
                packageScope = setOf("androidx.**", "kotlin.**", "kotlinx.**")
            }
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
}

dependencies {
    implementation(libs.androidx.activity.ktx)
    implementation(libs.androidx.appcompat)
    implementation(libs.androidx.constraintlayout)
    implementation(libs.androidx.core.ktx)
    implementation(libs.material)

    // Firebase (versions managed by the BoM)
    implementation(platform("com.google.firebase:firebase-bom:34.19.0"))
    implementation("com.google.firebase:firebase-firestore")
    implementation("com.google.firebase:firebase-auth")
    implementation("com.google.firebase:firebase-storage")

    // Google Play services location (for continuous location updates)
    implementation("com.google.android.gms:play-services-location:21.3.0")

    // Kotlin coroutines (for background work)
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")


    testImplementation(libs.junit)
    androidTestImplementation(libs.androidx.espresso.core)
    androidTestImplementation(libs.androidx.junit)
}