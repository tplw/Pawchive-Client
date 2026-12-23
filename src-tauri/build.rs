fn main() {
    tauri_build::build();
    let os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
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
        cc::Build::new()
            .file("native/NativePlayback.m")
            .flag("-fobjc-arc")
            .compile("pawchive_native_playback");
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("ios") {
        println!("cargo:rerun-if-changed=native/OpenInVlc.m");
        cc::Build::new()
            .file("native/OpenInVlc.m")
            .flag("-fobjc-arc")
            .compile("pawchive_open_in_vlc");
    }
}
