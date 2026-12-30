// Use with compare_cloud_players. Both decoders receive a fresh registration.
#import "../src-tauri/native/NativePlayback.m"
static double began, first, seekBegan, seekLatency, lastTime, lastAdvance, maxGap;
static BOOL seek, paused, resumed, soak, pausedSeek, stopping;
static double lastReport;
static int stalls, sampleGaps;
static __weak PawchivePlayback *observed;
static double pauseStart, pauseTime, pauseBuffer;

static void finish(void *ctx, int code, double pos, double dur) {
    fprintf(stderr, "first %.3fs seek %.3fs longest sample gap %.3fs end %.2fs\n",
            first, seekLatency, maxGap, pos);
    if (soak || pausedSeek) {
        BOOL completed = pausedSeek ? code == 0 && stopping && fabs(pos - lastTime) < 0.2 :
            code == 1 && first > 0 && dur > 0 && fabs(pos - dur) < 2;
        fprintf(stderr, "completed=%d reason=%d stalls=%d sample_gaps=%d duration=%.2fs\n", completed, code, stalls, sampleGaps, dur);
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
            fprintf(stderr, "released=%d\n", observed == nil);
            exit(completed && !observed ? 0 : 1);
        });
        return;
    }
    exit(code == 1 && first > 0 && resumed && seekLatency > 0 && pos >= 9 ? 0 : 1);
}
static void sample(void *ctx, int status, double time, double dur, double buffered,
                   double aspect, double w, double h, double bit, uint32_t codec) {
    if (current) observed = current;
    static BOOL displayed;
    if (!displayed && current.video.readyForDisplay && [current canPresent]) {
        displayed = YES;
        fprintf(stderr, "displayable %.3fs\n", CACurrentMediaTime() - began);
    }
    if (soak) {
        double elapsed = CACurrentMediaTime() - began;
        if (elapsed - lastReport >= 30 || (lastReport == 0 && time > 0)) {
            fprintf(stderr,"elapsed=%.2f position=%.2f duration=%.2f buffer=%.2f width=%.0f stalls=%d\n",
                    elapsed,time,dur,buffered,w,stalls);
            lastReport = elapsed;
        }
    }
    if (!(status & 2)) return;
    if (time + 0.25 < lastTime) {
        fprintf(stderr, "unexpected rewind %.3f -> %.3f\n", lastTime, time);
        exit(1);
    }
    if (!soak && !paused && !resumed && time >= 0.5) {
        pauseStart = CACurrentMediaTime();
        pauseTime = time;
        pauseBuffer = buffered;
        paused = YES;
    }
    if (pausedSeek && paused) {
        if (!seekBegan && CACurrentMediaTime() - pauseStart > 0.5) {
            seek = YES;
            seekBegan = CACurrentMediaTime();
        }
        if (seekBegan && fabs(time - 6) < 0.6 && !stopping) {
            seekLatency = CACurrentMediaTime() - seekBegan;
            fprintf(stderr,"closing while paused at %.3fs\n",time);
            lastTime = time;
            stopping = YES;
            pawchive_native_stop("test");
        }
        return;
    }
    if (paused && CACurrentMediaTime()-pauseStart > 4) {
        fprintf(stderr,"paused position %.2f -> %.2f buffer %.2f -> %.2f\n",pauseTime,time,pauseBuffer,buffered);
        if (time-pauseTime > 0.4) exit(2);
        paused = NO;
        resumed = YES;
        lastAdvance = CACurrentMediaTime();
    }
    if (time <= lastTime) return;
    double now = CACurrentMediaTime();
    if (!first) first = now - began;
    else {
        maxGap = MAX(maxGap, now - lastAdvance);
        if (now - lastAdvance > 1) {
            sampleGaps++;
            // A delayed timer can span normal playback, e.g. during heap
            // inspection. Only count missing media time as a stall.
            double missing = now - lastAdvance - (time - lastTime);
            if (missing > 1) stalls++;
            if (soak) fprintf(stderr,
                "gap wall=%.3f elapsed=%.3f interval=%.3f media_delta=%.3f position=%.3f buffer=%.3f status=%d stalls=%d\n",
                NSDate.date.timeIntervalSince1970, now - began, now - lastAdvance,
                time - lastTime, time, buffered, status, stalls);
        }
    }
    lastAdvance = now;
    lastTime = time;
    if (resumed && time > 3 && !seekBegan) { seek = YES; seekBegan = now; }
    if (time > 6 && seekBegan && !seekLatency) seekLatency = now - seekBegan;
}
int main(int argc, const char **argv) {
    @autoreleasepool {
        if (argc != 3 || strncmp(argv[2],"http://127.0.0.1:",17)) return 2;
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0,0,480,270)
            styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
        WKWebViewConfiguration *config = [WKWebViewConfiguration new];
        config.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
        WKWebView *web = [[WKWebView alloc] initWithFrame:window.contentView.bounds configuration:config];
        [window.contentView addSubview:web];
        soak = !strcmp(argv[1],"soak");
        pausedSeek = !strcmp(argv[1],"paused-seek");
        if (soak || getenv("PAW_COVER")) {
            // Keep the test muted and covered for the whole session.
            NSView *cover = [[NSView alloc] initWithFrame:window.contentView.bounds];
            cover.wantsLayer = YES;
            cover.layer.backgroundColor = NSColor.blackColor.CGColor;
            [window.contentView addSubview:cover];
            window.alphaValue = 0;
            [window orderBack:nil];
        } else [window orderFrontRegardless];
        BOOL native = soak || pausedSeek || !strcmp(argv[1],"native");
        began = CACurrentMediaTime();
        if (native) pawchive_native_play("test",argv[2],0,0,1,finish,NULL);
        else [web loadHTMLString:[NSString stringWithFormat:
            @"<video id='v' muted preload='auto' playsinline autoplay width='450' src='%@'></video><script>v.play()</script>",
            [NSString stringWithUTF8String:argv[2]]] baseURL:nil];
        [NSTimer scheduledTimerWithTimeInterval:0.1 repeats:YES block:^(NSTimer *timer) {
            if (soak) {
                if (getppid() == 1) exit(2);
                if (CACurrentMediaTime() - MAX(began, lastAdvance) > 90) exit(3);
            } else if (CACurrentMediaTime() - began > 40) finish(NULL,0,lastTime,0);
            BOOL jump = seek;
            seek = NO;
            if (native) pawchive_native_sync("test", paused ? 0 : 1, 0, jump ? 6 : -1, 0, 0, 480, 270, 1, 0,
                                            NULL, NULL, NULL, 0, sample, NULL);
            else [web evaluateJavaScript:jump ? @"v.currentTime=6;null" :
                    [NSString stringWithFormat:@"%@;[v.currentTime,v.ended,!v.seeking && v.readyState>=2,"
                        @"v.error?.code,v.duration,v.buffered.length?v.buffered.end(0):0]",
                        paused ? @"v.pause()" : @"if(v.paused&&!v.ended)v.play()"]
                    completionHandler:^(id data, NSError *error) {
                if (![data isKindOfClass:NSArray.class]) return;
                if (data[3] != NSNull.null) { NSLog(@"video error %@",data[3]); exit(1); }
                if ([data[1] boolValue]) finish(NULL,1,[data[0] doubleValue],0);
                if ([data[2] boolValue]) sample(NULL,2,[data[0] doubleValue],[data[4] doubleValue],[data[5] doubleValue],0,0,0,0,0);
            }];
        }];
        [NSApp run];
    }
}
