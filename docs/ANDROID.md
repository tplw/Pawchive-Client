# Android

Pawchive Client builds for Android through Tauri 2 and the shared React
interface. The generated Gradle project is tracked at
`src-tauri/gen/android`; build output and signing material are ignored.

- Application ID: `pw.pawchive.client` (changed from `pw.pawchive.desktop` in 1.0.2; installs as a new app)
- Minimum SDK: 24 (Android 7.0)
- Compile/target SDK: 36 (Android 16)
- Architectures: `arm64-v8a`, `armeabi-v7a`, `x86`, `x86_64`
- UI: the same mobile shell as iOS (bottom tabs, safe areas, small cards)
- Phones below 600 dp smallest width stay in portrait except in the image
  viewer and expanded video player, which follow the user’s rotation setting.
  Closing the last viewer or minimizing video restores portrait.

## App lock

Open **Settings → App lock** and choose a six-digit Pawchive passcode.
The round keys light up as you press them and fade back on release.
Each digit fills a dot. Delete removes the last digit. The sixth digit
submits the code automatically. Enter it again to confirm.
This code is separate from the device passcode. Pawchive cannot recover
a forgotten code. Enter the current code to change it, turn off the lock,
select **Lock now** or adjust the delay.

The default is immediate. You can also allow 30 seconds, 1 minute, 5 minutes
or 15 minutes after leaving the app. A fresh launch always requires the
code. The app switcher hides the content even during the delay.

The failed attempt count appears only after an incorrect passcode. It
survives a restart and disappears when you enter the correct code.
Setup mismatches and attempts during a cooldown do not count. The fifth
incorrect attempt and each subsequent failure start a 30-second wait.

A key in Android Keystore protects the passcode verifier. The app stores
the verifier and delay outside backups. Android blocks screenshots and
screen recording of the protected window while app lock is enabled.

The lock controls access to the app interface. Files in Downloads, media
controls, picture-in-picture and system notifications remain separate.
Settings backups omit the lock and cannot change it.

## Requirements

- Node.js 20.19+ on the 20.x line or 22.12+ and npm. CI uses Node 22.
- Rust 1.96 or newer with the Android targets.
- JDK 17.
- Android SDK command-line tools, platform-tools, Platform 36,
  Build-Tools 36.0.0 and NDK `27.0.12077973`.
- An emulator system image or a physical device for testing.

With NDK 27, `src-tauri/build.rs` requests 16 KB alignment for 64-bit
Android libraries. CI checks the APK layout and each ARM64 library's
ELF load segments, including after release signing. To check a local
build, set `ANDROID_HOME` and run
`bash scripts/check-android-alignment.sh path/to/arm64.apk`.
See [Android’s page size guide](https://developer.android.com/guide/practices/page-sizes).

### macOS setup

```bash
brew install openjdk@17 android-commandlinetools android-platform-tools

export JAVA_HOME="$(brew --prefix openjdk@17)/libexec/openjdk.jdk/Contents/Home"
export ANDROID_HOME="$(brew --prefix)/share/android-commandlinetools"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$PATH"

yes | sdkmanager --licenses
sdkmanager \
  "platform-tools" \
  "platforms;android-36" \
  "build-tools;36.0.0" \
  "ndk;27.0.12077973" \
  "emulator" \
  "system-images;android-35;google_apis;arm64-v8a"

rustup target add \
  aarch64-linux-android \
  armv7-linux-androideabi \
  i686-linux-android \
  x86_64-linux-android
```

On an Intel Mac, use the `x86_64` system image instead of `arm64-v8a`.
`scripts/android.sh` finds Homebrew's JDK/SDK automatically, so exporting the
variables is optional after installation.

### Linux/Windows

Install the Android command-line tools from
[developer.android.com](https://developer.android.com/studio#command-tools),
set `ANDROID_HOME`, and install the same SDK packages. JDK 17 and the Rust
targets above are required on every platform.

## Check the toolchain

```bash
npm run android:doctor
```

This prints the detected Java, SDK, NDK, Rust targets, connected devices and
available emulators.

## Emulator

Create an AVD once (the commands below assume an Apple Silicon Mac):

```bash
avdmanager create avd \
  -n Pawchive_API_35 \
  -k "system-images;android-35;google_apis;arm64-v8a" \
  -d pixel_7
```

Start it and wait for boot:

```bash
npm run android:emulator
```

On Apple Silicon the helper uses the host GPU to avoid stale strips of
post thumbnails when scrolling with SwiftShader. Other hosts use automatic
GPU selection. Close any running emulator before switching renderers.
For example, run `PAWCHIVE_EMULATOR_GPU=software npm run android:emulator`
if hardware rendering is unavailable.

Use a different AVD with `PAWCHIVE_AVD` or an argument:

```bash
PAWCHIVE_AVD=Pixel_9 npm run android:emulator
npm run android:emulator -- Pixel_9
```

## Run in development

```bash
npm run android:dev
```

This starts Vite and the Tauri dev server, builds the Rust library, installs
the app and attaches hot reload. To target a connected device, start it first
and pass the device name/serial:

```bash
adb devices -l
npm run android:dev -- emulator-5554
```

If the Android project is missing, the script runs `tauri android init`
automatically. Regenerate it explicitly after changing app icons, native
dependencies or the Android configuration:

```bash
npm run android:init
```

## Build

Release APKs, split per ABI:

```bash
npm run android:build
```

The unsigned files are written to:

```text
src-tauri/gen/android/app/build/outputs/apk/arm64/release/app-arm64-release-unsigned.apk
src-tauri/gen/android/app/build/outputs/apk/arm/release/app-arm-release-unsigned.apk
src-tauri/gen/android/app/build/outputs/apk/x86/release/app-x86-release-unsigned.apk
src-tauri/gen/android/app/build/outputs/apk/x86_64/release/app-x86_64-release-unsigned.apk
```

Build only ARM64:

```bash
npm run android:build -- --target aarch64
```

Build a debug APK (installable without extra signing):

```bash
npm run android:build -- --debug --target aarch64
```

The debug APK is at
`src-tauri/gen/android/app/build/outputs/apk/arm64/debug/app-arm64-debug.apk`.

Build an Android App Bundle:

```bash
npm run android:bundle
```

## Signing

Local release APKs are unsigned. Before tagging, verify the secrets and
certificate fingerprint in the `android-signing` GitHub Actions environment.
Reuse the same backed-up release key for each run. The environment permits
`v*` tags and manual runs from `main`. Only run the workflow from a reviewed
ref that includes the persistent signing step. Old tags can contain obsolete signing
logic. Never rerun those workflows to release an update.

- `ANDROID_KEYSTORE_BASE64` contains the base64-encoded keystore.
- `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`
  select and unlock the signing key.
- Set the Actions **variable** `ANDROID_CERT_SHA256` to the certificate SHA-256
  digest reported by `keytool -list -v` for that alias. Colons are optional.

The Android job checks for all four secrets and a valid fingerprint format
before installing build tools. This check only receives presence flags for
the secrets. After building, the signing step verifies the certificate of
each APK and stops on a mismatch. Keep the private key outside the repository.
Do not generate a replacement for each release.

For local testing, build the [debug APK](#build). The Android tools sign it
with the developer's debug key. Keep it on a separate device or emulator if
the device already has a release build. Never distribute a debug-signed APK
as a release. Keep the original release keystore and its recovery credentials
outside Git. Generating a fresh key for an existing release line can break
upgrades.

## Install on a device

On a test device with a compatible debug installation or no Pawchive install,
run this from the project root after building the ARM64 debug APK.

```bash
adb install -r src-tauri/gen/android/app/build/outputs/apk/arm64/debug/app-arm64-debug.apk
```

Android requires a compatible signing identity for in-place updates.
Older APKs signed with per-run keys may not be upgradable with the new key.
The published 1.0.8 and 1.0.9 arm64 certificates differ. A new release
key cannot update those installations in place. Do not uninstall an older
version until the user has verified a backup outside app storage. Export
whatever the installed version supports, copy offline files separately,
and verify the backup on another device. Older builds cannot export new
backup fields. Keep the installation if irreplaceable data cannot be
exported. Uninstalling removes app-specific data.

Check both APKs with `apksigner verify --print-certs`. Compare the SHA-256
digest with the offline certificate before distribution. Keep encrypted
keystore copies and the recovery password in separate, backed-up locations.

## Android behavior

[Open in VLC](PLAYER.md#open-in-vlc) targets the installed `org.videolan.vlc` app.

- The launcher icon and launch splash use the Pawchive paw mark. The loading
  screen shows only the logo.
- Home, Discover, Search, Downloads and Settings use a five-item bottom tab
  bar. Each tab keeps its own navigation stack and scroll position.
- The Android system back button closes overlays and the full-screen player,
  walks back through the active tab, returns to Home from another tab, and
  closes the app at the Home root.
- Downloads are stored in app-specific external storage:
  `/storage/emulated/0/Android/data/pw.pawchive.client/files/Documents/Downloads`.
  The desktop folder picker and “Open folder” button are hidden.
- Transcoding is desktop-only and is hidden on Android.
- Local playback uses the loopback media server with HTTP range support, so
  downloaded audio/video plays offline and can seek.
- Automatic chooses between Android MediaPlayer and the system WebView.
  Codec support varies by device. MP4/H.264, WebM/VP8-9, MP3, AAC, FLAC
  and Opus are typically available. MKV/AVI support varies.
- A network security config permits cleartext only for the Tauri asset host and
  the loopback media server (`127.0.0.1`, `localhost`, `tauri.localhost`,
  `ipc.localhost`). Remote archive and media requests still use HTTPS. Debug
  builds allow LAN cleartext so the Vite dev server can be reached.
- Android release builds currently disable R8/minification. The minified build
  rendered a blank WebView; re-enable it only after verifying a release build
  on a device.

## Known limitations

- Android MediaPlayer supplies whole percentages for the buffer indicator.
  The old estimate is cleared on each seek. The calculation and download
  service state can be tested with `./gradlew :app:testArm64DebugUnitTest`
  in `src-tauri/gen/android` after the first arm64 debug build.
- Local release APKs need signing before installation.
- App-specific downloads are removed when the app is uninstalled and are not
  exposed through the system Files app on all devices.
- Watch progress is saved when the app is backgrounded. Native
  playback uses Android MediaPlayer with a TextureView. On Android 8 and
  later, supported devices can put the same activity into picture-in-picture.
  WebView playback requires a compatible WebView API for this feature.
- A foreground service with a quiet notification supports active downloads.
  It stops on system timeout and can restart for pending work on resume.
  See [background limits and recovery](BACKGROUND_DOWNLOADS.md). The option can be
  disabled in Settings. Due schedules are checked on resume. The foreground
  service handles queued transfers and cannot start a closed app on schedule.
- Completion notifications request the Android 13+ notification permission
  when enabled in Settings.
- Keep minification disabled for releases until a device test confirms
  the WebView renders with R8 enabled.

## Troubleshooting

- **`JAVA_HOME`/Java not found** — install JDK 17 and rerun
  `npm run android:doctor`.
- **SDK package missing** — install the exact packages listed in
  [Requirements](#requirements), then rerun the build.
- **Blank release screen** — confirm `isMinifyEnabled = false` in
  `src-tauri/gen/android/app/build.gradle.kts`. If you re-enable R8, test on a
  device and add the required keep rules.
- **Emulator does not boot** — check
  `src-tauri/target/android-emulator.log`, or start the AVD from Android Studio.
- **Device not listed** — enable USB debugging, accept the RSA prompt and run
  `adb devices -l`.
- **Install fails with `INSTALL_FAILED_UPDATE_INCOMPATIBLE`** — preserve the
  installation. Check the signer and follow the [backup and migration
  guidance](#install-on-a-device) before considering removal.
