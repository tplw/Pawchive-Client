// macOS integration check. Supply a local video at least 10 seconds long.
// Compile as described in docs/PLAYER.md. Playback is muted.
#import "../src-tauri/native/NativePlayback.m"

static int phase, polls;
static double requested = 1;
static BOOL toggle;

static void finished(void *ctx, int reason, double position, double duration) {
    BOOL passed = reason == 1 && phase == 6 && position >= 9;
    fprintf(stderr, "PiP check %s (phase %d, position %.2f)\n",
            passed ? "passed" : "failed", phase, position);
    exit(passed ? 0 : 1);
}

// Mirror the React control loop. Pausing in PiP must survive several
// acknowledgments from the page, then a system resume must advance time.
static void sample(void *ctx, int status, double time, double duration, double buffered,
                   double aspect, double width, double height, double bitrate, uint32_t codec) {
    if (status & 8) exit(1);
    BOOL active = (status & 16) != 0;
    if (active) requested = (status & 32) ? 0 : 1;
    switch (phase) {
        case 0:
            if ((status & 4) && time > 0) { toggle = YES; phase++; }
            break;
        case 1:
            if (active) { [current.player pause]; phase++; }
            break;
        case 2:
            if (!active || requested || current.player.rate != 0) exit(1);
            if (++polls >= 4) { [current.player play]; phase++; }
            break;
        case 3:
            if (active && requested && current.player.rate > 0) { toggle = YES; phase++; }
            break;
        case 4:
            if (!active && time > 0) { requested = 0; polls = 0; phase++; }
            break;
        case 5:
            if (++polls < 4) break;
            if (current.player.rate != 0 || current.timer.fireDate.timeIntervalSinceNow < 0.5) {
                fprintf(stderr, "Paused inline watchdog did not back off\n");
                exit(1);
            }
            requested = 1;
            phase++;
            break;
    }
}

int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc != 2 || ![AVPictureInPictureController isPictureInPictureSupported]) return 2;
        NSURL *url = [NSURL fileURLWithPath:[NSString stringWithUTF8String:argv[1]]];
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 320, 180)
            styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
        [window.contentView addSubview:[[WKWebView alloc] initWithFrame:window.contentView.bounds]];
        [window orderFront:nil];
        pawchive_native_play("probe", url.absoluteString.UTF8String, 0, 0, 1, finished, NULL);
        [NSTimer scheduledTimerWithTimeInterval:0.25 repeats:YES block:^(NSTimer *timer) {
            pawchive_native_sync("probe", requested, 0, -1, 0, 0, 320, 180, 1, toggle,
                                 NULL, NULL, NULL, 0, sample, NULL);
            toggle = NO;
        }];
        [NSApp run];
    }
}
