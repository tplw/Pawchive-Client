// Use with compare_cloud_players. Both decoders receive a fresh registration.
#import "../src-tauri/native/NativePlayback.m"
static double lastSample, began, first, seekBegan, seekLatency, lastTime, lastAdvance, maxGap;
static BOOL seek, sampling;
static int previews;
static void frame(void *ctx, const char *jpeg) {
    if (jpeg && !strncmp(jpeg, "/9j/", 4)) previews++;
}
static void finish(void *ctx, int code, double pos, double dur) {
    fprintf(stderr, "first %.3fs seek %.3fs longest sample gap %.3fs end %.2fs\n",
            first, seekLatency, maxGap, pos);
    if (sampling) fprintf(stderr, "decoded previews %d\n", previews);
    exit((!sampling || previews > 0) && code == 1 && first > 0 && seekLatency > 0 && pos >= 9 ? 0 : 1);
}
static void sample(void *ctx, int status, double time, double dur, double buffered,
                   double aspect, double w, double h, double bit, uint32_t codec) {
    if (!(status & 2)) return;
    if (time + 0.25 < lastTime) {
        fprintf(stderr, "unexpected rewind %.3f -> %.3f\n", lastTime, time);
        exit(1);
    }
    if (time <= lastTime) return;
    double now = CACurrentMediaTime();
    if (!first) first = now - began;
    else maxGap = MAX(maxGap, now - lastAdvance);
    lastAdvance = now;
    lastTime = time;
    if (time > 3 && !seekBegan) { seek = YES; seekBegan = now; }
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
        sampling = native;
        began = CACurrentMediaTime();
        if (native) pawchive_native_play("test",argv[2],0,0,1,finish,NULL);
        else [web loadHTMLString:[NSString stringWithFormat:
            @"<video id='v' muted playsinline autoplay width='450' src='%@'></video><script>v.play()</script>",
            [NSString stringWithUTF8String:argv[2]]] baseURL:nil];
        [NSTimer scheduledTimerWithTimeInterval:0.1 repeats:YES block:^(NSTimer *timer) {
            if (CACurrentMediaTime() - began > 40) finish(NULL,0,lastTime,0);
            BOOL jump = seek;
            seek = NO;
            if (native && lastTime > lastSample + 1) { lastSample = lastTime; pawchive_preview("test",frame,NULL); }
            if (native) pawchive_native_sync("test",1,0,jump?6:-1,0,0,480,270,1,0,sample,NULL);
            else [web evaluateJavaScript:jump ? @"v.currentTime=6;null" :
                    @"[v.currentTime,v.ended,!v.seeking && v.readyState>=2,v.error?.code]"
                    completionHandler:^(id data, NSError *error) {
                if (![data isKindOfClass:NSArray.class]) return;
                if (data[3] != NSNull.null) { NSLog(@"video error %@",data[3]); exit(1); }
                if ([data[1] boolValue]) finish(NULL,1,[data[0] doubleValue],0);
                if ([data[2] boolValue]) sample(NULL,2,[data[0] doubleValue],0,0,0,0,0,0,0);
            }];
        }];
        [NSApp run];
    }
}
