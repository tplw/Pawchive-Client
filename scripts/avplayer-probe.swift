// Standalone macOS experiment. Only open a user-selected local movie.
// Run without --probe for interactive playback using AVKit controls.
import AppKit
import AVKit

let args = CommandLine.arguments
guard args.count >= 2, FileManager.default.fileExists(atPath: args[1]) else {
    print("Usage: avplayer-probe /path/to/movie.mp4 [--probe]")
    exit(2)
}
let probe = args.contains("--probe")
let url = URL(fileURLWithPath: args[1])
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 800, height: 450),
                      styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
window.title = "Pawchive • AVPlayer prototype"
let view = AVPlayerView(frame: window.contentView!.bounds)
view.controlsStyle = .floating
view.showsFullScreenToggleButton = true
window.contentView = view
window.center()
window.makeKeyAndOrderFront(nil)
let closed = NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification,
    object: window, queue: .main) { _ in NSApp.terminate(nil) }
let player = AVPlayer()
player.isMuted = probe
view.player = player
let began = ProcessInfo.processInfo.systemUptime
var observed = false
let timer = Timer.scheduledTimer(withTimeInterval: 0.01, repeats: true) { timer in
    let now = ProcessInfo.processInfo.systemUptime
    if player.currentItem?.status == .failed || now - began > 20 {
        print("Could not display or seek movie")
        exit(1)
    }
    guard !observed && view.isReadyForDisplay else { return }
    observed = true
    print("Ready for display in \(Int((now - began) * 1000)) ms")
    guard probe else { timer.invalidate(); return }
    guard let duration = player.currentItem?.duration.seconds, duration.isFinite else { exit(1) }
    player.seek(to: CMTime(seconds: duration / 2, preferredTimescale: 600),
                toleranceBefore: .zero, toleranceAfter: .zero) { ok in
        print("Midpoint seek completed in \(Int((ProcessInfo.processInfo.systemUptime - now) * 1000)) ms")
        exit(ok ? 0 : 1)
    }
}
player.replaceCurrentItem(with: AVPlayerItem(url: url))
player.play()
app.run()
