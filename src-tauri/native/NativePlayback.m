#import <AVKit/AVKit.h>
#import <TargetConditionals.h>
#if TARGET_OS_IPHONE
#import <UIKit/UIKit.h>
#else
#import <AppKit/AppKit.h>
#endif

typedef void (*PlaybackDone)(void *, int, double, double);

@interface PawchivePlayback : NSObject
@property(nonatomic) NSString *identifier;
@property(nonatomic) AVPlayer *player;
@property(nonatomic) NSTimer *timer;
@property(nonatomic) id ended;
@property(nonatomic) id failed;
#if TARGET_OS_IPHONE
@property(nonatomic) AVPlayerViewController *controller;
#else
@property(nonatomic) NSWindow *window;
@property(nonatomic) id closed;
#endif
@property(nonatomic) PlaybackDone callback;
@property(nonatomic) void *context;
@property(nonatomic) double position;
@property(nonatomic) float speed;
@property(nonatomic) BOOL started;
@property(nonatomic) NSTimeInterval openedAt;
- (void)finish:(int)reason;
@end

static PawchivePlayback *current;

@implementation PawchivePlayback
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
#if TARGET_OS_IPHONE
    if (session.controller.presentingViewController && !session.controller.isBeingDismissed) {
        [session.controller dismissViewControllerAnimated:NO completion:nil];
    }
#else
    [NSNotificationCenter.defaultCenter removeObserver:session.closed];
    [session.window orderOut:nil];
#endif
    session.callback(session.context, reason, session.started && isfinite(time) ? time : session.position,
                     isfinite(duration) ? duration : 0);
}
@end

void pawchive_native_play(const char *identifier, const char *source, double position,
                         double volume, double speed, PlaybackDone callback, void *context) {
    NSString *key = [NSString stringWithUTF8String:identifier];
    NSURL *url = [NSURL URLWithString:[NSString stringWithUTF8String:source]];
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!url || current) {
            callback(context, 2, position, 0);
            return;
        }
#if TARGET_OS_IPHONE
        UIViewController *root = nil;
        for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
            if ([scene isKindOfClass:UIWindowScene.class] &&
                scene.activationState == UISceneActivationStateForegroundActive) {
                root = ((UIWindowScene *)scene).keyWindow.rootViewController;
                if (root) break;
            }
        }
        if (!root.view.window || root.presentedViewController) {
            callback(context, 2, position, 0);
            return;
        }
#endif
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
#if TARGET_OS_IPHONE
        session.controller = [AVPlayerViewController new];
        session.controller.player = session.player;
        session.controller.allowsPictureInPicturePlayback = NO;
        session.controller.modalPresentationStyle = UIModalPresentationFullScreen;
        [root presentViewController:session.controller animated:YES completion:nil];
#else
        NSRect bounds = NSMakeRect(0, 0, 800, 450);
        session.window = [[NSWindow alloc] initWithContentRect:bounds
            styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskResizable
            backing:NSBackingStoreBuffered defer:NO];
        session.window.releasedWhenClosed = NO;
        session.window.title = @"Pawchive Playback";
        AVPlayerView *view = [[AVPlayerView alloc] initWithFrame:bounds];
        view.player = session.player;
        view.showsFullScreenToggleButton = YES;
        session.window.contentView = view;
        session.closed = [NSNotificationCenter.defaultCenter addObserverForName:NSWindowWillCloseNotification
            object:session.window queue:NSOperationQueue.mainQueue usingBlock:^(__unused NSNotification *note) {
                [weakSession finish:0];
            }];
        [session.window center];
        [session.window makeKeyAndOrderFront:nil];
#endif
        session.timer = [NSTimer timerWithTimeInterval:0.25 repeats:YES block:^(NSTimer *timer) {
            PawchivePlayback *active = weakSession;
            if (!active) { [timer invalidate]; return; }
#if TARGET_OS_IPHONE
            if (!active.controller.presentingViewController) { [active finish:0]; return; }
#endif
            if (item.status == AVPlayerItemStatusFailed ||
                (!active.started && NSProcessInfo.processInfo.systemUptime - active.openedAt > 20)) {
                [active finish:2];
            } else if (!active.started && item.status == AVPlayerItemStatusReadyToPlay) {
                active.started = YES;
                if (active.position > 0) {
                    [active.player seekToTime:CMTimeMakeWithSeconds(active.position, 600)
                        completionHandler:^(__unused BOOL finished) {
                            dispatch_async(dispatch_get_main_queue(), ^{
                                if (current == active) active.player.rate = active.speed;
                            });
                        }];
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
