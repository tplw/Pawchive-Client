#import <AVFoundation/AVFoundation.h>
#import <WebKit/WebKit.h>
#import <AVKit/AVKit.h>
#if TARGET_OS_IPHONE
#import <UIKit/UIKit.h>
@import MediaPlayer;
#define HostView UIView
#define HostColor UIColor
#else
#import <AppKit/AppKit.h>
#define HostView NSView
#define HostColor NSColor
#endif

// Keep in sync with the sanitized failure categories in native_playback.rs.
enum { SeekFailed = 3, MissingFrame = 4, BufferTimeout = 5, SurfaceUnavailable = 6, StartupTimeout = 7 };
typedef void (*PlaybackDone)(void *, int, double, double);
typedef void (*Snapshot)(void *, int, double, double, double, double, double, double, double, uint32_t);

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

@interface PawchivePlayback : NSObject <AVPictureInPictureControllerDelegate>
@property(nonatomic) AVPictureInPictureController *picture;
@property(nonatomic) BOOL pictureFailed;
@property(nonatomic) NSString *identifier;
@property(nonatomic) AVPlayer *player;
@property(nonatomic) double playingBuffer;
@property(nonatomic) AVPlayerLayer *video;
@property(nonatomic) HostView *surface;
@property(nonatomic, weak) WKWebView *web;
#if TARGET_OS_IPHONE
@property(nonatomic) MPMediaItemArtwork *cover;
@property(nonatomic) int skip;
@property(nonatomic) BOOL interrupted;
@property(nonatomic) BOOL resumeAfterInterruption;
@property(nonatomic) NSString *title;
@property(nonatomic) NSString *artist;
@property(nonatomic) float resumeSpeed;
@property(nonatomic) BOOL remotePending;
@property(nonatomic) NSTimeInterval publishedAt;
@property(nonatomic) float publishedRate;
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
@property(nonatomic) BOOL configured;
@property(nonatomic) BOOL retried;
@property(nonatomic) BOOL requestedPreroll;
@property(nonatomic) BOOL waitingForFrame;
@property(nonatomic) NSUInteger seekGeneration;
@property(nonatomic) BOOL retriedSeek;
@property(nonatomic) double confirmedPosition;
@property(nonatomic) NSTimeInterval lastProgressAt;
@property(nonatomic) NSTimeInterval seekStartedAt;
@property(nonatomic) NSTimeInterval sampledAt;
@property(nonatomic) double sampledEnd;
@property(nonatomic) double deliveryRate;
@property(nonatomic) double bitrate;
@property(nonatomic) uint32_t codec;
@property(nonatomic) BOOL measuredTracks;
- (void)finish:(int)reason;
@end

static PawchivePlayback *current;
static AVPlayer *standby;

// A single silent, paused decoder can be adopted by the next request.
// Standby never owns audio focus, remote commands or the visible surface.
void pawchive_prepare_audio(const char *identifier, const char *source) {
    NSString *key = [NSString stringWithUTF8String:identifier];
    NSURL *url = [NSURL URLWithString:[NSString stringWithUTF8String:source]];
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!url || ![current.identifier isEqualToString:key]) return;
        AVPlayerItem *item = [AVPlayerItem playerItemWithURL:url];
        item.preferredForwardBufferDuration = 4;
        standby = [AVPlayer playerWithPlayerItem:item];
        standby.muted = YES;
        __weak AVPlayer *pending = standby;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 25 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
            if (pending == standby) standby = nil;
        });
    });
}

#if TARGET_OS_IPHONE
// Keep Rust runnable while the next provider resolves after audio stops.
static UIBackgroundTaskIdentifier transition;
static BOOL transitionActive;
static void endTransition(void) {
    if (!transitionActive) return;
    transitionActive = NO;
    [UIApplication.sharedApplication endBackgroundTask:transition];
    transition = UIBackgroundTaskInvalid;
}

static void beginTransition(void) {
    if (UIApplication.sharedApplication.applicationState == UIApplicationStateActive) return;
    endTransition();
    transition = [UIApplication.sharedApplication beginBackgroundTaskWithName:@"Playback transition"
        expirationHandler:^{ endTransition(); }];
    transitionActive = transition != UIBackgroundTaskInvalid;
    UIBackgroundTaskIdentifier task = transition;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 20 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (task == transition) endTransition();
    });
}
#endif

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
        if ([AVPictureInPictureController isPictureInPictureSupported]) {
            self.picture = [[AVPictureInPictureController alloc] initWithPlayerLayer:self.video];
            self.picture.delegate = self;
        }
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

- (void)pictureInPictureController:(AVPictureInPictureController *)controller
        failedToStartPictureInPictureWithError:(NSError *)error {
    self.pictureFailed = YES;
}

- (void)pictureInPictureController:(AVPictureInPictureController *)controller
        restoreUserInterfaceForPictureInPictureStopWithCompletionHandler:(void (^)(BOOL))completion {
#if !TARGET_OS_IPHONE
    [self.web.window makeKeyAndOrderFront:nil];
#endif
    completion(self.web.window != nil);
}

// An item can be ready while its video layer still has no decoded frame.
// Audio sessions are configured with a zero rectangle and need no layer.
- (BOOL)canPresent {
    return self.configured && self.started && !self.seeking &&
        (!self.video || self.picture.pictureInPictureActive || (self.surface.window && self.video.readyForDisplay));
}

- (void)applyRate {
    if (self.speed > 0 && self.timer.fireDate.timeIntervalSinceNow > 0.25)
        self.timer.fireDate = [NSDate dateWithTimeIntervalSinceNow:0.25];
    self.waitingForFrame = self.speed > 0 && ![self canPresent];
    float rate = self.waitingForFrame ? 0 : self.speed;
    if (self.player.rate != rate) self.player.rate = rate;
}

#if TARGET_OS_IPHONE
- (void)publishNowPlaying {
    if (!self.title || current != self) return;
    if (self.player.timeControlStatus == AVPlayerTimeControlStatusPlaying) endTransition();
    float rate = self.player.timeControlStatus == AVPlayerTimeControlStatusPlaying ? self.player.rate : 0;
    double now = NSProcessInfo.processInfo.systemUptime;
    if (self.publishedAt && self.publishedRate == rate && now - self.publishedAt < 5) return;
    self.publishedAt = now;
    self.publishedRate = rate;
    double duration = CMTimeGetSeconds(self.player.currentItem.duration);
    double time = CMTimeGetSeconds(self.player.currentTime);
    NSMutableDictionary *info = [@{
        MPMediaItemPropertyTitle: self.title,
        MPMediaItemPropertyArtist: self.artist ?: @"",
        MPNowPlayingInfoPropertyPlaybackRate: @(rate),
        MPNowPlayingInfoPropertyElapsedPlaybackTime: @(isfinite(time) ? time : self.position)
    } mutableCopy];
    if (self.cover) info[MPMediaItemPropertyArtwork] = self.cover;
    if (isfinite(duration) && duration > 0) info[MPMediaItemPropertyPlaybackDuration] = @(duration);
    MPNowPlayingInfoCenter.defaultCenter.nowPlayingInfo = info;
}

- (void)audioInterrupted:(NSNotification *)note {
    NSDictionary *info = note.userInfo;
    dispatch_async(dispatch_get_main_queue(), ^{
        if (current != self) return;
        if ([info[AVAudioSessionInterruptionTypeKey] unsignedIntegerValue] == AVAudioSessionInterruptionTypeBegan) {
            if (!self.interrupted) self.resumeAfterInterruption = self.speed > 0;
            self.interrupted = YES;
            self.speed = 0;
        } else {
            self.interrupted = NO;
            BOOL resume = [info[AVAudioSessionInterruptionOptionKey] unsignedIntegerValue] &
                AVAudioSessionInterruptionOptionShouldResume;
            if (resume && self.resumeAfterInterruption && [AVAudioSession.sharedInstance setActive:YES error:nil]) {
                self.speed = self.resumeSpeed;
            }
            self.resumeAfterInterruption = NO;
        }
        self.remotePending = YES;
        self.lastProgressAt = NSProcessInfo.processInfo.systemUptime;
        [self applyRate];
        [self publishNowPlaying];
    });
}

- (void)routeChanged:(NSNotification *)note {
    if ([note.userInfo[AVAudioSessionRouteChangeReasonKey] unsignedIntegerValue] !=
        AVAudioSessionRouteChangeReasonOldDeviceUnavailable) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        if (current != self) return;
        self.resumeAfterInterruption = NO;
        self.speed = 0;
        self.remotePending = YES;
        [self applyRate];
        [self publishNowPlaying];
    });
}

- (MPRemoteCommandHandlerStatus)handleCommand:(MPRemoteCommandEvent *)event {
    MPRemoteCommandCenter *center = MPRemoteCommandCenter.sharedCommandCenter;
    dispatch_async(dispatch_get_main_queue(), ^{
        if (current != self) return;
        if (event.command == center.nextTrackCommand || event.command == center.previousTrackCommand) {
            self.skip = event.command == center.nextTrackCommand ? 1 : -1;
            return;
        }
        if (event.command == center.changePlaybackPositionCommand) {
            double time = ((MPChangePlaybackPositionCommandEvent *)event).positionTime;
            if (!isfinite(time) || time < 0) return;
            self.position = time;
            if (self.started) [self seekWithRecovery:NO];
        } else {
            BOOL play = event.command == center.playCommand ||
                (event.command == center.togglePlayPauseCommand && self.speed == 0);
            self.resumeAfterInterruption = NO;
            if (play && ![AVAudioSession.sharedInstance setActive:YES error:nil]) return;
            self.speed = play ? self.resumeSpeed : 0;
            self.remotePending = YES;
            [self applyRate];
        }
        self.lastProgressAt = NSProcessInfo.processInfo.systemUptime;
        self.publishedAt = 0;
        [self publishNowPlaying];
    });
    return MPRemoteCommandHandlerStatusSuccess;
}

- (void)setRemoteCommandsActive:(BOOL)active {
    MPRemoteCommandCenter *center = MPRemoteCommandCenter.sharedCommandCenter;
    for (MPRemoteCommand *command in @[center.playCommand, center.pauseCommand,
            center.nextTrackCommand, center.previousTrackCommand,
            center.togglePlayPauseCommand, center.changePlaybackPositionCommand]) {
        if (active) {
            command.enabled = YES;
            [command addTarget:self action:@selector(handleCommand:)];
        } else {
            [command removeTarget:self];
        }
    }
}
#endif

- (void)seekWithRecovery:(BOOL)recover {
    self.timer.fireDate = [NSDate dateWithTimeIntervalSinceNow:0.25];
    self.sampledAt = 0;
    self.seekStartedAt = NSProcessInfo.processInfo.systemUptime;
    self.requestedPreroll = NO;
    self.retriedSeek = recover;
    self.seeking = YES;
    [self.player pause];
    NSUInteger generation = ++self.seekGeneration;
    // Long-GOP streams can buffer beyond the target without completing a
    // frame-exact seek. Prefer a nearby sync sample, then allow an earlier
    // keyframe on a single retry. Never jump far ahead of the requested time.
    CMTime nearby = self.video ? CMTimeMake(1, 2) : kCMTimeZero;
    __weak PawchivePlayback *weakSession = self;
    [self.player seekToTime:CMTimeMakeWithSeconds(self.position, 600)
        toleranceBefore:(recover ? CMTimeMake(12, 1) : nearby) toleranceAfter:nearby
        completionHandler:^(BOOL finished) {
            dispatch_async(dispatch_get_main_queue(), ^{
                PawchivePlayback *session = weakSession;
                if (!session || current != session || generation != session.seekGeneration) return;
                if (!finished) { [session finish:SeekFailed]; return; }
                session.seeking = NO;
                [session applyRate];
            });
        }];
}

// A paused seek can display a new frame without advancing the playback clock.
// Never commit the requested timestamp while decoding is still pending.
- (void)confirmPausedPosition {
    if (self.speed || ![self canPresent] || self.player.currentItem.status != AVPlayerItemStatusReadyToPlay) return;
    double time = CMTimeGetSeconds(self.player.currentTime);
    if (isfinite(time) && time >= 0) self.confirmedPosition = time;
}

- (double)bufferEnd {
    CMTime time = self.player.currentTime;
    for (NSValue *value in self.player.currentItem.loadedTimeRanges) {
        CMTimeRange range = value.CMTimeRangeValue;
        if (CMTimeRangeContainsTime(range, time)) {
            double end = CMTimeGetSeconds(CMTimeRangeGetEnd(range));
            if (isfinite(end)) return end;
        }
    }
    return 0;
}

// Measure playable seconds delivered per wall second. This includes the
// actual encoded bitrate, even for progressive files without access logs.
- (void)adaptBuffer:(double)end ahead:(double)ahead now:(NSTimeInterval)now {
    AVPlayerItem *item = self.player.currentItem;
    if (!end || item.playbackBufferFull || ahead >= item.preferredForwardBufferDuration * 0.9) {
        self.sampledAt = 0;
        return;
    }
    if (self.sampledAt && now - self.sampledAt < 2) return;
    if (self.sampledAt && end >= self.sampledEnd) {
        double sample = (end - self.sampledEnd) / (now - self.sampledAt);
        self.deliveryRate = 0.65 * self.deliveryRate + 0.35 * MIN(sample, 4 * self.speed);
        double ratio = self.deliveryRate / self.speed;
        double target = self.speed * (ratio < 1.2 ? 20 : ratio < 2 ? 12 : 8);
        target = MAX(6, MIN(target, TARGET_OS_IPHONE ? 16 : 30));
        if (fabs(target - item.preferredForwardBufferDuration) >= 2)
            item.preferredForwardBufferDuration = target;
    }
    self.sampledAt = now;
    self.sampledEnd = end;
}

- (void)tick {
    AVPlayerItem *item = self.player.currentItem;
    if (item.status == AVPlayerItemStatusFailed || self.player.status == AVPlayerStatusFailed) {
        [self finish:2];
        return;
    }
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    if (self.configured && !self.started && item.status == AVPlayerItemStatusReadyToPlay) {
        self.started = YES;
        if (self.position > 0) [self seekWithRecovery:NO];
        else [self applyRate];
        self.lastProgressAt = now;
    }
    if (self.video && self.seeking && !self.retriedSeek &&
        now - self.seekStartedAt >= 4 && !item.playbackBufferEmpty) {
        [self seekWithRecovery:YES];
    }
    // A completed seek can still leave the layer without its first frame.
    // Ask AVPlayer to decode while paused, once per seek. Give late data a
    // bounded grace period without treating download progress as playback.
    if (self.video && self.started && !self.seeking && !self.video.readyForDisplay &&
        self.speed > 0 && !self.requestedPreroll && self.player.rate == 0 &&
        self.player.status == AVPlayerStatusReadyToPlay && [self bufferEnd] > 0) {
        self.requestedPreroll = YES;
        self.lastProgressAt = MAX(self.lastProgressAt, now - 8);
        [self.player prerollAtRate:self.speed completionHandler:nil];
    }
    // System PiP controls can pause/resume without a React command.
    if (self.picture.pictureInPictureActive && !self.seeking && self.started) {
        // Leave the requested speed untouched until React acknowledges
        // a change from the floating window.
        if (!self.speed || self.player.timeControlStatus == AVPlayerTimeControlStatusPaused) {
            self.lastProgressAt = now;
            return;
        }
    }
    BOOL ready = [self canPresent];
    if (!ready || !self.speed) {
        if (self.player.rate != 0) [self applyRate];
        self.sampledAt = 0;
        if (!self.speed && !self.seeking) self.lastProgressAt = now;
    } else {
        if (self.waitingForFrame) [self applyRate];
        double time = CMTimeGetSeconds(self.player.currentTime);
        if (self.player.timeControlStatus == AVPlayerTimeControlStatusPlaying &&
            isfinite(time) && time != self.confirmedPosition) {
            self.confirmedPosition = time;
            self.lastProgressAt = now;
            self.retried = NO;
        }
        double end = [self bufferEnd];
        double ahead = isfinite(time) ? MAX(0, end - time) : 0;
        [self adaptBuffer:end ahead:ahead now:now];
        // Avoid forcing an immediate restart on a few packets of 4K video.
        // Retain a bounded fallback for streams without usable range data.
        if ((ahead >= 2 * self.speed || (end == 0 && now - self.lastProgressAt >= 8)) &&
            now - self.lastProgressAt >= 3 && !self.retried && !item.playbackBufferEmpty &&
            self.player.timeControlStatus != AVPlayerTimeControlStatusPlaying) {
            // Some streams never satisfy AVPlayer's predictive buffering threshold.
            self.retried = YES;
            self.lastProgressAt = MAX(self.lastProgressAt, now - 14);
            [self.player playImmediatelyAtRate:self.speed];
        }
    }
    if (now - self.lastProgressAt >= 20) {
        int reason = !self.started ? StartupTimeout : self.seeking ? SeekFailed :
            self.video && !self.video.readyForDisplay ? MissingFrame : BufferTimeout;
        [self finish:reason];
    }
}

- (void)finish:(int)reason {
    if (current != self) return;
    PawchivePlayback *session = current;
#if TARGET_OS_IPHONE
    if (session.speed > 0) beginTransition();
#endif
    current = nil;
    if (reason != 1) standby = nil;
    if (reason == 0) [session confirmPausedPosition];
    double time = CMTimeGetSeconds(session.player.currentTime);
    double duration = CMTimeGetSeconds(session.player.currentItem.duration);
    session.picture.delegate = nil;
    [session.picture stopPictureInPicture];
    session.picture = nil;
    [session.player pause];
    [session.player.currentItem cancelPendingSeeks];
    [session.timer invalidate];
    [NSNotificationCenter.defaultCenter removeObserver:session.ended];
    [NSNotificationCenter.defaultCenter removeObserver:session.failed];
    session.video.player = nil;
    [session.surface removeFromSuperview];
#if TARGET_OS_IPHONE
    [NSNotificationCenter.defaultCenter removeObserver:session];
    [session setRemoteCommandsActive:NO];
    MPNowPlayingInfoCenter.defaultCenter.nowPlayingInfo = nil;
    [AVAudioSession.sharedInstance setActive:NO withOptions:AVAudioSessionSetActiveOptionNotifyOthersOnDeactivation error:nil];
    session.web.opaque = session.opaque;
    session.web.backgroundColor = session.background;
    session.web.scrollView.backgroundColor = session.scrollBackground;
#else
    if (session.pageColor) {
        [session.web setValue:session.pageColor forKey:@"underPageBackgroundColor"];
    }
    if (session.drawsBackground) [session.web setValue:session.drawsBackground forKey:@"drawsBackground"];
#endif
    session.callback(session.context, reason, reason == 1 && isfinite(time) ? time : session.confirmedPosition,
                     isfinite(duration) ? duration : 0);
}
@end

// All session access is serialized on the main queue. An unmatched request
// can be a poll during source resolution or a late update from a previous item.
void pawchive_native_sync(const char *identifier, double requestedRate, double volume, double seek,
                          double x, double y, double width, double height,
                          int diagnostics, int togglePicture, const char *title, const char *artist,
                          const uint8_t *artwork, size_t length, Snapshot reply, void *context) {
#if TARGET_OS_IPHONE
    NSData *cover = length ? [NSData dataWithBytes:artwork length:length] : nil;
    NSString *name = title ? [NSString stringWithUTF8String:title] : nil;
    NSString *creator = artist ? [NSString stringWithUTF8String:artist] : nil;
#else
    (void)artwork;
    (void)length;
    (void)title;
    (void)artist;
#endif
    NSString *key = [NSString stringWithUTF8String:identifier];
    dispatch_async(dispatch_get_main_queue(), ^{
        PawchivePlayback *session = current;
        if (![session.identifier isEqualToString:key]) {
            reply(context, 0, 0, 0, 0, 0, 0, 0, 0, 0);
            return;
        }
        if (![session placeVideo:CGRectMake(x, y, width, height)]) {
            [session finish:SurfaceUnavailable];
            reply(context, 0, 0, 0, 0, 0, 0, 0, 0, 0);
            return;
        }
        AVPlayer *player = session.player;
        AVPlayerItem *item = player.currentItem;
        if (player.volume != (float)volume) player.volume = volume;
        if (togglePicture) {
            if (session.picture.pictureInPictureActive) [session.picture stopPictureInPicture];
            else if (session.picture.pictureInPicturePossible) [session.picture startPictureInPicture];
            else session.pictureFailed = YES;
        }
        double rate = requestedRate;
#if TARGET_OS_IPHONE
        if (!session.title) {
            session.title = name.length ? name : @"Pawchive";
            session.artist = creator;
            session.resumeSpeed = session.speed > 0 ? session.speed : 1;
            [session setRemoteCommandsActive:YES];
            [session publishNowPlaying];
        }
        if (cover) {
            __weak PawchivePlayback *weakSession = session;
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
                UIImage *image = [[UIImage imageWithData:cover] imageByPreparingThumbnailOfSize:CGSizeMake(640, 640)];
                if (!image) return;
                dispatch_async(dispatch_get_main_queue(), ^{
                    PawchivePlayback *owner = weakSession;
                    if (!owner || current != owner) return;
                    owner.cover = [[MPMediaItemArtwork alloc] initWithBoundsSize:image.size
                        requestHandler:^UIImage *(CGSize requested) { (void)requested; return image; }];
                    owner.publishedAt = 0;
                    [owner publishNowPlaying];
                });
            });
        }
        // Ignore stale WebView polls until it acknowledges the system control.
        if (session.remotePending && (rate > 0) == (session.speed > 0)) session.remotePending = NO;
        if (session.remotePending) rate = session.speed;
        if (session.interrupted) rate = 0;
        if (rate > 0 && session.speed == 0) [AVAudioSession.sharedInstance setActive:YES error:nil];
        if (rate > 0) session.resumeSpeed = rate;
        if (seek >= 0) session.publishedAt = 0;
#endif
        BOOL changed = !session.configured || session.speed != (float)rate;
        BOOL firstLayout = !session.configured;
        session.configured = YES;
        if (changed || seek >= 0) {
            session.lastProgressAt = NSProcessInfo.processInfo.systemUptime;
            session.retried = NO;
        }
        // Keep a bounded forward buffer during pause. Restore the adaptive
        // target on resume, including when the user pauses from PiP.
        if (changed && rate == 0) {
            session.playingBuffer = item.preferredForwardBufferDuration;
            item.preferredForwardBufferDuration = TARGET_OS_IPHONE ? 16 : 30;
            item.canUseNetworkResourcesForLiveStreamingWhilePaused = YES;
        } else if (changed && session.playingBuffer > 0) {
            item.preferredForwardBufferDuration = session.playingBuffer;
            item.canUseNetworkResourcesForLiveStreamingWhilePaused = NO;
            session.playingBuffer = 0;
        }
        if (changed || seek >= 0) [session confirmPausedPosition];
        session.speed = rate;
        if (seek >= 0) {
            session.position = seek;
            if (session.started) [session seekWithRecovery:NO];
        }
        if (firstLayout && !session.video && item.status == AVPlayerItemStatusReadyToPlay) {
            [session tick];
        } else if (changed) [session applyRate];
        double time = CMTimeGetSeconds(player.currentTime);
        if (!session.started || session.seeking || !isfinite(time)) time = session.position;
        double duration = CMTimeGetSeconds(item.duration);
        double buffered = session.seeking ? 0 : [session bufferEnd];
        CGSize size = item.presentationSize;
        if (diagnostics && session.started && !session.measuredTracks && item.tracks.count) {
            // Inspect the enabled tracks once, after AVPlayer has prepared the asset.
            for (AVPlayerItemTrack *track in item.tracks) {
                if (!track.enabled) continue;
                AVAssetTrack *asset = track.assetTrack;
                if (!([asset.mediaType isEqual:AVMediaTypeVideo] ||
                      [asset.mediaType isEqual:AVMediaTypeAudio])) continue;
                float rateEstimate = asset.estimatedDataRate;
                if (isfinite(rateEstimate) && rateEstimate > 0) session.bitrate += rateEstimate;
                if (!session.codec || [asset.mediaType isEqual:AVMediaTypeVideo]) {
                    CMFormatDescriptionRef format = (__bridge CMFormatDescriptionRef)asset.formatDescriptions.firstObject;
                    if (format) session.codec = CMFormatDescriptionGetMediaSubType(format);
                }
            }
            session.measuredTracks = YES;
        }
        BOOL waiting = ![session canPresent] ||
            (rate > 0 && player.timeControlStatus != AVPlayerTimeControlStatusPlaying);
        if (waiting) time = session.confirmedPosition;
        int status = waiting ? 1 : 2;
        if (session.picture.pictureInPicturePossible || session.picture.pictureInPictureActive) status |= 4;
        if (session.pictureFailed) { status |= 8; session.pictureFailed = NO; }
        if (session.picture.pictureInPictureActive) {
            status |= 16;
            BOOL paused = changed || session.seeking ? rate == 0 :
                player.timeControlStatus == AVPlayerTimeControlStatusPaused;
            if (paused) status |= 32;
        }
#if TARGET_OS_IPHONE
        if (session.skip) {
            status |= session.skip > 0 ? 256 : 512;
            session.skip = 0;
        }
        if (session.remotePending) status |= 64 | (session.speed > 0 ? 128 : 0);
#endif
        reply(context, status, time, isfinite(duration) ? duration : 0,
              isfinite(buffered) ? buffered : 0, size.height > 0 ? size.width / size.height : 0,
              size.width, size.height, session.bitrate, session.codec);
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
        session.confirmedPosition = position;
        session.lastProgressAt = NSProcessInfo.processInfo.systemUptime;
#if TARGET_OS_IPHONE
        AVAudioSession *audio = AVAudioSession.sharedInstance;
        [audio setCategory:AVAudioSessionCategoryPlayback mode:AVAudioSessionModeMoviePlayback options:0 error:nil];
        [audio setActive:YES error:nil];
        [NSNotificationCenter.defaultCenter addObserver:session selector:@selector(audioInterrupted:)
            name:AVAudioSessionInterruptionNotification object:audio];
        [NSNotificationCenter.defaultCenter addObserver:session selector:@selector(routeChanged:)
            name:AVAudioSessionRouteChangeNotification object:audio];
#endif
        AVURLAsset *preparedAsset = (AVURLAsset *)standby.currentItem.asset;
        if ([preparedAsset.URL isEqual:url] && standby.currentItem.status == AVPlayerItemStatusReadyToPlay) {
            session.player = standby;
            session.player.muted = NO;
        } else {
            session.player = [AVPlayer playerWithURL:url];
        }
        standby = nil;
        AVPlayerItem *item = session.player.currentItem;
        session.deliveryRate = speed;
        item.preferredForwardBufferDuration = 12;
        session.player.volume = volume;
#if TARGET_OS_IPHONE
        session.player.audiovisualBackgroundPlaybackPolicy = AVPlayerAudiovisualBackgroundPlaybackPolicyContinuesIfPossible;
#endif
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
            [active tick];
            // Keep startup, seeking and system PiP controls responsive. A stable
            // inline pause only needs occasional failure and metadata checks.
            if (active.started && !active.seeking && active.speed == 0 &&
                !active.picture.pictureInPictureActive && timer.valid) {
                timer.fireDate = [NSDate dateWithTimeIntervalSinceNow:2];
            }
#if TARGET_OS_IPHONE
            [active publishNowPlaying];
#endif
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
