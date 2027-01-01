fn main() {
    tauri_build::build();
    println!("cargo:rerun-if-changed=native/Storage.c");
    cc::Build::new()
        .file("native/Storage.c")
        .compile("pawchive_storage");
    let os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if os == "android" && std::env::var("CARGO_CFG_TARGET_POINTER_WIDTH").as_deref() == Ok("64") {
        // NDK 27 defaults to 4 KiB. ZIP alignment alone cannot change
        // the ELF LOAD segments of the library packaged by Gradle.
        println!("cargo:rustc-link-arg-cdylib=-Wl,-z,max-page-size=16384");
        println!("cargo:rustc-link-arg-cdylib=-Wl,-z,common-page-size=16384");
    }
    if os == "windows" {
        println!("cargo:rerun-if-changed=native/WindowsPlayback.c");
        cc::Build::new()
            .file("native/WindowsPlayback.c")
            .compile("pawchive_mf");
        for lib in ["mfplay", "mfuuid", "user32", "ole32", "uuid"] {
            println!("cargo:rustc-link-lib={lib}");
        }
    }
    if os == "linux" {
        println!("cargo:rerun-if-changed=native/LinuxPlayback.c");
        let flags = std::process::Command::new("pkg-config")
            .args(["--cflags", "gtk+-3.0", "gstreamer-1.0"])
            .output()
            .expect("pkg-config");
        assert!(
            flags.status.success(),
            "Install GTK3 and GStreamer development headers"
        );
        let mut build = cc::Build::new();
        for flag in String::from_utf8_lossy(&flags.stdout).split_whitespace() {
            build.flag(flag);
        }
        build.file("native/LinuxPlayback.c").compile("pawchive_gst");
        for lib in [
            "gstreamer-1.0",
            "gtk-3",
            "gdk-3",
            "gdk_pixbuf-2.0",
            "cairo",
            "gobject-2.0",
            "glib-2.0",
        ] {
            println!("cargo:rustc-link-lib={lib}");
        }
    }
    if matches!(os.as_str(), "macos" | "ios") {
        println!("cargo:rerun-if-changed=native/NativePlayback.m");
        for framework in [
            "AVKit",
            "WebKit",
            "QuartzCore",
            "AVFoundation",
            "CoreMedia",
            if os == "ios" { "UIKit" } else { "AppKit" },
        ] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
        let mut playback = cc::Build::new();
        if os == "ios" {
            // Embed MediaPlayer's linker directive in the static archive for Xcode.
            playback.flag("-fmodules");
        }
        playback
            .file("native/NativePlayback.m")
            .flag("-fobjc-arc")
            .compile("pawchive_native_playback");
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("ios") {
        println!("cargo:rerun-if-changed=native/AppLock.m");
        println!("cargo:rustc-link-lib=framework=Security");
        cc::Build::new()
            .file("native/AppLock.m")
            .flag("-fobjc-arc")
            .compile("pawchive_app_lock");
        println!("cargo:rerun-if-changed=native/Orientation.m");
        cc::Build::new()
            .file("native/Orientation.m")
            .flag("-fobjc-arc")
            .compile("pawchive_orientation");
        println!("cargo:rerun-if-changed=native/OpenInVlc.m");
        cc::Build::new()
            .file("native/OpenInVlc.m")
            .flag("-fobjc-arc")
            .compile("pawchive_open_in_vlc");
    }
}
