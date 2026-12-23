#import <AVFoundation/AVFoundation.h>
#import <WebKit/WebKit.h>
#if TARGET_OS_IPHONE
#import <UIKit/UIKit.h>
#define HostView UIView
#define HostColor UIColor
#else
#import <AppKit/AppKit.h>
#define HostView NSView
#define HostColor NSColor
#endif

typedef void (*PlaybackDone)(void *, int, double, double);
typedef void (*Snapshot)(void *, int, double, double, double, double);

static WKWebView *findWebView(HostView *view) {
    if ([view isKindOfClass:WKWebView.class]) return (WKWebView *)view;
    for (HostView *child in view.subviews) {
        WKWebView *web = findWebView(child);
        if (web) return web;
    }
    return nil;
}

static WKWebView *appWebView(void) {
#if TARGET_OS_IPHONE
    for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
        if (![scene isKindOfClass:UIWindowScene.class]) continue;
        for (UIWindow *window in ((UIWindowScene *)scene).windows) {
            WKWebView *web = findWebView(window);
            if (web) return web;
        }
    }
    return nil;
#else
    for (NSWindow *window in NSApp.windows) {
        WKWebView *web = findWebView(window.contentView);
        if (web) return web;
    }
    return nil;
#endif
}

@interface PawchivePlayback : NSObject
@property(nonatomic) NSString *identifier;
@property(nonatomic) AVPlayer *player;
@property(nonatomic) AVPlayerLayer *video;
@property(nonatomic) HostView *surface;
@property(nonatomic, weak) WKWebView *web;
#if TARGET_OS_IPHONE
@property(nonatomic) UIColor *background;
@property(nonatomic) UIColor *scrollBackground;
@property(nonatomic) BOOL opaque;
#else
@property(nonatomic) NSNumber *drawsBackground;
@property(nonatomic) NSColor *pageColor;
#endif
@property(nonatomic) NSTimer *timer;
@property(nonatomic) id ended;
@property(nonatomic) id failed;
@property(nonatomic) PlaybackDone callback;
@property(nonatomic) void *context;
@property(nonatomic) double position;
@property(nonatomic) float speed;
@property(nonatomic) BOOL started;
@property(nonatomic) BOOL seeking;
@property(nonatomic) NSTimeInterval openedAt;
- (void)finish:(int)reason;
@end

static PawchivePlayback *current;

@implementation PawchivePlayback
// WebKit stays on top to receive all input and composite the React controls.
- (BOOL)placeVideo:(CGRect)rect {
    if (CGRectIsEmpty(rect)) return YES; // Audio has no native surface.
    if (!self.surface) {
        WKWebView *web = appWebView();
        if (!web.superview) return NO;
        self.web = web;
        self.surface = [[HostView alloc] initWithFrame:CGRectZero];
#if TARGET_OS_IPHONE
        self.opaque = web.opaque;
        self.background = web.backgroundColor;
        self.scrollBackground = web.scrollView.backgroundColor;
        web.opaque = NO;
        web.backgroundColor = web.scrollView.backgroundColor = UIColor.clearColor;
        self.surface.userInteractionEnabled = NO;
        [web.superview insertSubview:self.surface belowSubview:web];
#else
        // Same WKWebView transparency switch used by Wry on macOS.
        @try {
            self.drawsBackground = [web valueForKey:@"drawsBackground"];
            [web setValue:@NO forKey:@"drawsBackground"];
        } @catch (__unused NSException *exception) {
            return NO;
        }
        // Probe the optional WebKit property directly. Clang's @available
        // helper is missing from Rust's macOS 11 release link.
        if ([web respondsToSelector:@selector(underPageBackgroundColor)] &&
            [web respondsToSelector:@selector(setUnderPageBackgroundColor:)]) {
            self.pageColor = [web valueForKey:@"underPageBackgroundColor"];
            [web setValue:NSColor.clearColor forKey:@"underPageBackgroundColor"];
        }
        self.surface.wantsLayer = YES;
        [web.superview addSubview:self.surface positioned:NSWindowBelow relativeTo:web];
#endif
        self.video = [AVPlayerLayer playerLayerWithPlayer:self.player];
        self.video.backgroundColor = [HostColor blackColor].CGColor;
        [self.surface.layer addSublayer:self.video];
    }
    WKWebView *web = self.web;
#if !TARGET_OS_IPHONE
    if (!web.isFlipped) rect.origin.y = web.bounds.size.height - CGRectGetMaxY(rect);
#endif
    CGRect frame = [web convertRect:rect toView:web.superview];
    if (!CGRectEqualToRect(self.surface.frame, frame)) {
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        self.surface.frame = frame;
        self.video.frame = self.surface.bounds;
        [CATransaction commit];
    }
    return YES;
}

- (void)seek {
    self.seeking = YES;
    double target = self.position;
    [self.player seekToTime:CMTimeMakeWithSeconds(target, 600)
        toleranceBefore:kCMTimeZero toleranceAfter:kCMTimeZero
        completionHandler:^(BOOL finished) {
            dispatch_async(dispatch_get_main_queue(), ^{
                if (current != self || self.position != target || !finished) return;
                self.seeking = NO;
                self.player.rate = self.speed;
            });
        }];
}

- (void)finish:(int)reason {
    if (current != self) return;
    PawchivePlayback *session = current;
    current = nil;
    double time = CMTimeGetSeconds(session.player.currentTime);
    double duration = CMTimeGetSeconds(session.player.currentItem.duration);
    [session.player pause];
    [session.timer invalidate];
    [NSNotificationCenter.defaultCenter removeObserver:session.ended];
    [NSNotificationCenter.defaultCenter removeObserver:session.failed];
    session.video.player = nil;
    [session.surface removeFromSuperview];
#if TARGET_OS_IPHONE
    session.web.opaque = session.opaque;
    session.web.backgroundColor = session.background;
    session.web.scrollView.backgroundColor = session.scrollBackground;
#else
    if (session.pageColor) {
        [session.web setValue:session.pageColor forKey:@"underPageBackgroundColor"];
    }
    if (session.drawsBackground) [session.web setValue:session.drawsBackground forKey:@"drawsBackground"];
#endif
    session.callback(session.context, reason, session.started && !session.seeking && isfinite(time) ? time : session.position,
                     isfinite(duration) ? duration : 0);
}
@end

// All session access is serialized on the main queue. An unmatched request
// can be a poll during source resolution or a late update from a previous item.
void pawchive_native_sync(const char *identifier, double rate, double volume, double seek,
                          double x, double y, double width, double height,
                          Snapshot reply, void *context) {
    NSString *key = [NSString stringWithUTF8String:identifier];
    dispatch_async(dispatch_get_main_queue(), ^{
        PawchivePlayback *session = current;
        if (![session.identifier isEqualToString:key]) {
            reply(context, 0, 0, 0, 0, 0);
            return;
        }
        if (![session placeVideo:CGRectMake(x, y, width, height)]) {
            [session finish:2];
            reply(context, 0, 0, 0, 0, 0);
            return;
        }
        AVPlayer *player = session.player;
        AVPlayerItem *item = player.currentItem;
        if (player.volume != (float)volume) player.volume = volume;
        BOOL changed = session.speed != (float)rate;
        session.speed = rate;
        if (seek >= 0) {
            session.position = seek;
            if (session.started) [session seek];
        }
        if (changed && session.started && (!session.seeking || rate == 0)) player.rate = rate;
        double time = CMTimeGetSeconds(player.currentTime);
        if (!session.started || session.seeking || !isfinite(time)) time = session.position;
        double duration = CMTimeGetSeconds(item.duration);
        double buffered = 0;
        for (NSValue *value in item.loadedTimeRanges) {
            CMTimeRange range = value.CMTimeRangeValue;
            if (CMTimeRangeContainsTime(range, player.currentTime)) {
                buffered = CMTimeGetSeconds(CMTimeRangeGetEnd(range));
                break;
            }
        }
        CGSize size = item.presentationSize;
        BOOL waiting = !session.started || session.seeking ||
            (rate > 0 && player.timeControlStatus == AVPlayerTimeControlStatusWaitingToPlayAtSpecifiedRate);
        reply(context, waiting ? 1 : 2, time, isfinite(duration) ? duration : 0,
              isfinite(buffered) ? buffered : 0, size.height > 0 ? size.width / size.height : 0);
    });
}

void pawchive_native_play(const char *identifier, const char *source, double position,
                         double volume, double speed, PlaybackDone callback, void *context) {
    NSString *key = [NSString stringWithUTF8String:identifier];
    NSURL *url = [NSURL URLWithString:[NSString stringWithUTF8String:source]];
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!url || current) {
            callback(context, 2, position, 0);
            return;
        }
        PawchivePlayback *session = [PawchivePlayback new];
        current = session;
        session.identifier = key;
        session.callback = callback;
        session.context = context;
        session.position = position;
        session.speed = speed;
        session.openedAt = NSProcessInfo.processInfo.systemUptime;
        AVPlayerItem *item = [AVPlayerItem playerItemWithURL:url];
        session.player = [AVPlayer playerWithPlayerItem:item];
        session.player.volume = volume;
        __weak PawchivePlayback *weakSession = session;
        session.ended = [NSNotificationCenter.defaultCenter
            addObserverForName:AVPlayerItemDidPlayToEndTimeNotification object:item
            queue:NSOperationQueue.mainQueue usingBlock:^(__unused NSNotification *note) {
                [weakSession finish:1];
            }];
        session.failed = [NSNotificationCenter.defaultCenter
            addObserverForName:AVPlayerItemFailedToPlayToEndTimeNotification object:item
            queue:NSOperationQueue.mainQueue usingBlock:^(__unused NSNotification *note) {
                [weakSession finish:2];
            }];
        session.timer = [NSTimer timerWithTimeInterval:0.25 repeats:YES block:^(NSTimer *timer) {
            PawchivePlayback *active = weakSession;
            if (!active) { [timer invalidate]; return; }
            if (item.status == AVPlayerItemStatusFailed ||
                (!active.started && NSProcessInfo.processInfo.systemUptime - active.openedAt > 20)) {
                [active finish:2];
            } else if (!active.started && item.status == AVPlayerItemStatusReadyToPlay) {
                active.started = YES;
                if (active.position > 0) {
                    [active seek];
                } else {
                    active.player.rate = active.speed;
                }
            }
        }];
        [NSRunLoop.mainRunLoop addTimer:session.timer forMode:NSRunLoopCommonModes];
    });
}

void pawchive_native_stop(const char *identifier) {
    NSString *key = [NSString stringWithUTF8String:identifier];
    dispatch_async(dispatch_get_main_queue(), ^{
        if ([current.identifier isEqualToString:key]) [current finish:0];
    });
}
