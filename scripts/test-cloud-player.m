// Use with compare_cloud_players. Both decoders receive a fresh registration.
#import "../src-tauri/native/NativePlayback.m"
static double began, first, seekBegan, seekLatency, lastTime, lastAdvance, maxGap;
static BOOL seek, paused, resumed;
static double pauseStart, pauseTime, pauseBuffer;

static void finish(void *ctx, int code, double pos, double dur) {
    fprintf(stderr, "first %.3fs seek %.3fs longest sample gap %.3fs end %.2fs\n",
            first, seekLatency, maxGap, pos);
    exit(code == 1 && first > 0 && resumed && seekLatency > 0 && pos >= 9 ? 0 : 1);
}
static void sample(void *ctx, int status, double time, double dur, double buffered,
                   double aspect, double w, double h, double bit, uint32_t codec) {
    if (!(status & 2)) return;
    if (time + 0.25 < lastTime) {
        fprintf(stderr, "unexpected rewind %.3f -> %.3f\n", lastTime, time);
        exit(1);
    }
    if (!paused && !resumed && time >= 0.5) {
        pauseStart = CACurrentMediaTime();
        pauseTime = time;
        pauseBuffer = buffered;
        paused = YES;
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
    else maxGap = MAX(maxGap, now - lastAdvance);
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
        [window orderFrontRegardless];
        BOOL native = !strcmp(argv[1],"native");
        began = CACurrentMediaTime();
        if (native) pawchive_native_play("test",argv[2],0,0,1,finish,NULL);
        else [web loadHTMLString:[NSString stringWithFormat:
            @"<video id='v' muted preload='auto' playsinline autoplay width='450' src='%@'></video><script>v.play()</script>",
            [NSString stringWithUTF8String:argv[2]]] baseURL:nil];
        [NSTimer scheduledTimerWithTimeInterval:0.1 repeats:YES block:^(NSTimer *timer) {
            if (CACurrentMediaTime() - began > 40) finish(NULL,0,lastTime,0);
            BOOL jump = seek;
            seek = NO;
            if (native) pawchive_native_sync("test",paused ? 0 : 1,0,jump?6:-1,0,0,480,270,1,0,sample,NULL);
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
