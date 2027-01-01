#import <UIKit/UIKit.h>

// Tao's iOS root controller exposes this setter and asks UIKit to
// reevaluate the device orientation, including on iOS 15.
@protocol PawchiveOrientationController
- (void)setSupportedInterfaceOrientations:(UIInterfaceOrientationMask)mask;
@end

void pawchive_media_rotation(void *pointer, bool allowed) {
    if (UIDevice.currentDevice.userInterfaceIdiom != UIUserInterfaceIdiomPhone) return;
    UIViewController<PawchiveOrientationController> *controller = (__bridge id)pointer;
    if (![controller respondsToSelector:@selector(setSupportedInterfaceOrientations:)]) return;

    UIInterfaceOrientationMask mask = allowed ? UIInterfaceOrientationMaskAllButUpsideDown
                                              : UIInterfaceOrientationMaskPortrait;
    [controller setSupportedInterfaceOrientations:mask];
    if (@available(iOS 16.0, *)) {
        [controller setNeedsUpdateOfSupportedInterfaceOrientations];
        UIWindowScene *scene = controller.viewIfLoaded.window.windowScene;
        if (!allowed && UIInterfaceOrientationIsLandscape(scene.interfaceOrientation)) {
            UIWindowSceneGeometryPreferencesIOS *preferences =
                [[UIWindowSceneGeometryPreferencesIOS alloc] initWithInterfaceOrientations:mask];
            [scene requestGeometryUpdateWithPreferences:preferences errorHandler:nil];
        }
    }
}
