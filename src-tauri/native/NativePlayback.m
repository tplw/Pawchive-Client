#import <CoreImage/CoreImage.h>
#import <AVFoundation/AVFoundation.h>
#import <WebKit/WebKit.h>
#import <AVKit/AVKit.h>
#if TARGET_OS_IPHONE
#import <UIKit/UIKit.h>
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
@property(nonatomic) AVPlayerItemVideoOutput *previewOutput;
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
        // Adding a video output during playback can restart multi-track files.
        // Configure it before the first frame, and never reconfigure a playing item.
        if (!self.started) {
            self.previewOutput = [[AVPlayerItemVideoOutput alloc] initWithPixelBufferAttributes:nil];
            [self.player.currentItem addOutput:self.previewOutput];
        }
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
    self.waitingForFrame = self.speed > 0 && ![self canPresent];
    float rate = self.waitingForFrame ? 0 : self.speed;
    if (self.player.rate != rate) self.player.rate = rate;
}

- (void)seekWithRecovery:(BOOL)recover {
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
    [self.player seekToTime:CMTimeMakeWithSeconds(self.position, 600)
        toleranceBefore:(recover ? CMTimeMake(12, 1) : nearby) toleranceAfter:nearby
        completionHandler:^(BOOL finished) {
            dispatch_async(dispatch_get_main_queue(), ^{
                if (current != self || generation != self.seekGeneration) return;
                if (!finished) { [self finish:SeekFailed]; return; }
                self.seeking = NO;
                [self applyRate];
            });
        }];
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
    current = nil;
    double time = CMTimeGetSeconds(session.player.currentTime);
    double duration = CMTimeGetSeconds(session.player.currentItem.duration);
    session.picture.delegate = nil;
    [session.picture stopPictureInPicture];
    session.picture = nil;
    [session.player pause];
    [session.timer invalidate];
    [NSNotificationCenter.defaultCenter removeObserver:session.ended];
    [NSNotificationCenter.defaultCenter removeObserver:session.failed];
    session.video.player = nil;
    [session.surface removeFromSuperview];
#if TARGET_OS_IPHONE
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
void pawchive_native_sync(const char *identifier, double rate, double volume, double seek,
                          double x, double y, double width, double height,
                          int diagnostics, int togglePicture, Snapshot reply, void *context) {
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
        BOOL changed = !session.configured || session.speed != (float)rate;
        session.configured = YES;
        if (changed || seek >= 0) {
            session.lastProgressAt = NSProcessInfo.processInfo.systemUptime;
            session.retried = NO;
        }
        session.speed = rate;
        if (seek >= 0) {
            session.position = seek;
            if (session.started) [session seekWithRecovery:NO];
        }
        if (changed) [session applyRate];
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
#endif
        AVPlayerItem *item = [AVPlayerItem playerItemWithURL:url];
        session.deliveryRate = speed;
        item.preferredForwardBufferDuration = 12;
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
            [active tick];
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

// Query only when the user opens the track menu. Never wait on remote
// asset metadata on the main queue or apply a selection to a later item.
void pawchive_tracks(const char *identifier, int kind, int index,
                     void (*reply)(void *, const char *), void *context) {
    NSString *key = [NSString stringWithUTF8String:identifier];
    dispatch_async(dispatch_get_main_queue(), ^{
        if (![current.identifier isEqualToString:key]) { reply(context, NULL); return; }
        AVPlayerItem *item = current.player.currentItem;
        AVAsset *asset = item.asset;
        if (!asset) { reply(context, NULL); return; }
        NSString *property = @"availableMediaCharacteristicsWithMediaSelectionOptions";
        [asset loadValuesAsynchronouslyForKeys:@[property] completionHandler:^{
            dispatch_async(dispatch_get_main_queue(), ^{
                if (current.player.currentItem != item ||
                    [asset statusOfValueForKey:property error:nil] != AVKeyValueStatusLoaded) {
                    reply(context, NULL);
                    return;
                }
                NSMutableArray *tracks = [NSMutableArray array];
                for (int groupID = 0; groupID < 2; ++groupID) {
                    AVMediaSelectionGroup *group = [asset mediaSelectionGroupForMediaCharacteristic:
                        groupID ? AVMediaCharacteristicLegible : AVMediaCharacteristicAudible];
                    NSArray *options = group.options;
                    if (kind == groupID) {
                        if ((index < 0 && !group.allowsEmptySelection) || index >= (int)options.count) {
                            reply(context, NULL);
                            return;
                        }
                        [item selectMediaOption:index < 0 ? nil : options[index] inMediaSelectionGroup:group];
                    }
                    if (!group) continue;
                    AVMediaSelectionOption *active = [item.currentMediaSelection selectedMediaOptionInMediaSelectionGroup:group];
                    for (NSUInteger i = 0; i < MIN(options.count,256); ++i) {
                        AVMediaSelectionOption *option = options[i];
                        [tracks addObject:@{@"kind": groupID ? @"subtitle" : @"audio", @"index": @(i),
                            @"label": option.displayName ?: @"", @"selected": @((BOOL)(kind == groupID ?
                                (int)i == index : [option isEqual:active]))}];
                    }
                }
                NSData *json = [NSJSONSerialization dataWithJSONObject:tracks options:0 error:nil];
                reply(context, [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding].UTF8String);
            });
        }];
    });
}

// Only sample the presented frame. A missing frame is a normal miss.
void pawchive_preview(const char *identifier, void (*reply)(void *, const char *), void *context) {
    NSString *key = [NSString stringWithUTF8String:identifier];
    dispatch_async(dispatch_get_main_queue(), ^{
        AVPlayerItem *item = current.player.currentItem;
        if (!item || !current.previewOutput || ![current.identifier isEqualToString:key] || current.seeking) {
            reply(context, NULL);
            return;
        }
        CVPixelBufferRef frame = [current.previewOutput copyPixelBufferForItemTime:item.currentTime
            itemTimeForDisplay:NULL];
        if (!frame) { reply(context, NULL); return; }
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
            @autoreleasepool {
                static CIContext *renderer;
                static dispatch_once_t once;
                dispatch_once(&once, ^{renderer = [CIContext contextWithOptions:@{kCIContextCacheIntermediates:@NO}];});
                CIImage *image = [CIImage imageWithCVPixelBuffer:frame];
                CGFloat scale = MIN(144.0 / image.extent.size.width, 80.0 / image.extent.size.height);
                CIImage *preview = [image imageByApplyingTransform:CGAffineTransformMakeScale(scale, scale)];
                CGColorSpaceRef rgb = CGColorSpaceCreateDeviceRGB();
                NSData *data = [renderer JPEGRepresentationOfImage:preview colorSpace:rgb options:@{}];
                CGColorSpaceRelease(rgb);
                CVPixelBufferRelease(frame);
                reply(context, [data base64EncodedStringWithOptions:0].UTF8String);
            }
        });
    });
}
