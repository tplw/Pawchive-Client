#import <UIKit/UIKit.h>
#import <Security/Security.h>
#import <CommonCrypto/CommonKeyDerivation.h>
#import <mach/mach_time.h>

// Keep the salted verifier, delay and retry state together in one device-only
// Keychain item. No passcode or authentication result crosses the WebView.
static NSDictionary *lockQuery(void) {
    return @{(__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
             (__bridge id)kSecAttrService: @"pw.pawchive.client.app-lock",
             (__bridge id)kSecAttrAccount: @"v1"};
}

static NSData *verifier(NSString *digits, NSData *salt) {
    unsigned char out[32];
    const char *value = digits.UTF8String;
    if (CCKeyDerivationPBKDF(kCCPBKDF2, value, strlen(value), salt.bytes, salt.length,
                            kCCPRFHmacAlgSHA256, 600000, out, sizeof(out)) != 0) return nil;
    return [NSData dataWithBytes:out length:sizeof(out)];
}

static NSTimeInterval elapsedTime(void) {
    mach_timebase_info_data_t info;
    mach_timebase_info(&info);
    return mach_continuous_time() * (double)info.numer / info.denom / 1e9;
}

typedef NS_ENUM(NSInteger, LockPage) {
    Shield, Unlock, Authenticate, Create, Confirm, Manage, Disable, Unavailable
};

// Match the default Pawchive palette before the WebView loads its styles.
static UIColor *lockAccent(void) {
    return [UIColor colorWithRed:214/255.0 green:174/255.0 blue:168/255.0 alpha:1];
}

@interface PawchiveDigitKey : UIButton
@end

@implementation PawchiveDigitKey
- (void)setHighlighted:(BOOL)highlighted {
    BOOL releasing = self.highlighted && !highlighted;
    [super setHighlighted:highlighted];
    if (highlighted) {
        // A repeat tap interrupts the previous fade immediately.
        [self.layer removeAnimationForKey:@"backgroundColor"];
        [self.layer removeAnimationForKey:@"transform"];
        self.backgroundColor = [UIColor colorWithRed:153/255.0 green:88/255.0 blue:82/255.0 alpha:1];
        self.layer.borderColor = lockAccent().CGColor;
        if (!UIAccessibilityIsReduceMotionEnabled()) self.transform = CGAffineTransformMakeScale(0.91, 0.91);
        return;
    }
    self.layer.borderColor = [UIColor colorWithRed:70/255.0 green:75/255.0 blue:84/255.0 alpha:1].CGColor;
    [UIView animateWithDuration:releasing ? 0.2 : 0 delay:0
        options:UIViewAnimationOptionAllowUserInteraction | UIViewAnimationOptionCurveEaseOut
        animations:^{
            self.transform = CGAffineTransformIdentity;
            self.backgroundColor = [UIColor colorWithRed:40/255.0 green:42/255.0 blue:47/255.0 alpha:1];
        } completion:nil];
}
@end

@interface PawchiveLock : UIViewController
@property(nonatomic, weak) UIWindow *host;
@property(nonatomic) UIWindow *shield;
@property(nonatomic) NSDictionary *record;
@property(nonatomic) NSTimeInterval leftAt;
@property(nonatomic) BOOL locked;
@property(nonatomic) BOOL active;
@property(nonatomic) LockPage page;
@property(nonatomic) UIStackView *stack;
@property(nonatomic) NSMutableString *digits;
@property(nonatomic) UIStackView *dots;
@property(nonatomic) UIButton *erase;
@property(nonatomic) UILabel *message;
@property(nonatomic) UILabel *counter;
@property(nonatomic) NSString *first;
@end

@implementation PawchiveLock

- (void)loadView {
    self.view = [UIView new];
    self.view.backgroundColor = [UIColor colorWithRed:23/255.0 green:25/255.0 blue:26/255.0 alpha:1];
    self.view.accessibilityViewIsModal = YES;
    UIScrollView *scroll = [UIScrollView new];
    scroll.delaysContentTouches = NO;
    scroll.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:scroll];
    self.stack = [UIStackView new];
    self.stack.axis = UILayoutConstraintAxisVertical;
    self.stack.spacing = 12;
    self.stack.translatesAutoresizingMaskIntoConstraints = NO;
    [scroll addSubview:self.stack];
    UILayoutGuide *area = self.view.safeAreaLayoutGuide;
    UILayoutGuide *content = scroll.contentLayoutGuide;
    // Center the keypad when it fits and allow scrolling in compact windows.
    NSLayoutConstraint *fit = [content.heightAnchor constraintEqualToAnchor:scroll.frameLayoutGuide.heightAnchor];
    fit.priority = UILayoutPriorityDefaultLow - 1;
    [NSLayoutConstraint activateConstraints:@[
        fit,
        [content.heightAnchor constraintGreaterThanOrEqualToAnchor:scroll.frameLayoutGuide.heightAnchor],
        [self.stack.centerYAnchor constraintEqualToAnchor:content.centerYAnchor],
        [scroll.topAnchor constraintEqualToAnchor:area.topAnchor],
        [scroll.bottomAnchor constraintEqualToAnchor:area.bottomAnchor],
        [scroll.centerXAnchor constraintEqualToAnchor:area.centerXAnchor],
        [scroll.widthAnchor constraintEqualToAnchor:area.widthAnchor],
        [self.stack.topAnchor constraintGreaterThanOrEqualToAnchor:content.topAnchor constant:16],
        [self.stack.bottomAnchor constraintLessThanOrEqualToAnchor:content.bottomAnchor constant:-16],
        [self.stack.centerXAnchor constraintEqualToAnchor:scroll.frameLayoutGuide.centerXAnchor],
        [self.stack.widthAnchor constraintEqualToAnchor:scroll.frameLayoutGuide.widthAnchor constant:-48],
    ]];
}

- (UILabel *)label:(NSString *)text title:(BOOL)title {
    UILabel *label = [UILabel new];
    label.text = text;
    label.textAlignment = NSTextAlignmentCenter;
    label.numberOfLines = 0;
    label.textColor = title ? UIColor.whiteColor : UIColor.lightGrayColor;
    label.font = [UIFont preferredFontForTextStyle:title ? UIFontTextStyleTitle1 : UIFontTextStyleBody];
    [self.stack addArrangedSubview:label];
    return label;
}

- (void)button:(NSString *)title action:(SEL)action tag:(NSInteger)tag {
    UIButton *button = [UIButton buttonWithType:UIButtonTypeSystem];
    button.tag = tag;
    [button setTitle:title forState:UIControlStateNormal];
    button.tintColor = lockAccent();
    [button.heightAnchor constraintGreaterThanOrEqualToConstant:44].active = YES;
    [button addTarget:self action:action forControlEvents:UIControlEventTouchUpInside];
    [self.stack addArrangedSubview:button];
}

- (void)close {
    self.first = nil;
    self.digits = nil;
    self.shield.hidden = YES;
    [self.host makeKeyWindow];
    self.shield.rootViewController = nil;
    self.shield = nil;
}

- (void)show:(LockPage)page {
    if (!self.shield) {
        UIWindowScene *scene = self.host.windowScene;
        self.shield = scene ? [[UIWindow alloc] initWithWindowScene:scene]
                            : [[UIWindow alloc] initWithFrame:self.host.bounds];
        self.shield.windowLevel = UIWindowLevelAlert + 1;
        self.shield.overrideUserInterfaceStyle = UIUserInterfaceStyleDark;
        self.shield.rootViewController = self;
        [self.shield makeKeyAndVisible];
    }
    self.page = page;
    if (page != Confirm) self.first = nil;
    self.digits = nil;
    self.dots = nil;
    self.erase = nil;
    self.message = nil;
    self.counter = nil;
    for (UIView *view in self.stack.arrangedSubviews) [view removeFromSuperview];
    if (page == Shield) return;
    if (page == Unavailable) {
        [self label:@"App lock unavailable" title:YES];
        [self label:@"Unlock your device and try again." title:NO];
        [self button:@"Retry" action:@selector(readRecord) tag:0];
        return;
    }
    if (page == Manage) {
        [self label:@"App lock" title:YES];
        [self label:@"Lock after leaving Pawchive. A fresh launch always locks. App previews are hidden." title:NO];
        NSArray *names = @[@"Immediately", @"30 seconds", @"1 minute", @"5 minutes", @"15 minutes"];
        NSArray *seconds = @[@0, @30, @60, @300, @900];
        for (NSUInteger i = 0; i < seconds.count; i++) {
            BOOL selected = [self.record[@"delay"] isEqual:seconds[i]];
            NSString *title = selected ? [@"✓  " stringByAppendingString:names[i]] : names[i];
            [self button:title action:@selector(delay:) tag:[seconds[i] integerValue]];
        }
        [self button:@"Lock now" action:@selector(lock) tag:0];
        [self button:@"Change passcode" action:@selector(create) tag:0];
        [self button:@"Turn off app lock" action:@selector(confirmDisable) tag:0];
        [self button:@"Done" action:@selector(close) tag:0];
        return;
    }
    if (page == Disable) {
        [self label:@"Turn off app lock?" title:YES];
        [self label:@"Pawchive will open without a passcode and show app previews." title:NO];
        [self button:@"Turn off" action:@selector(disable) tag:0];
    } else {
        [self keypad:page];
        return;
    }
    [self button:@"Cancel" action:@selector(close) tag:0];
}

// The keypad owns the partial code. Only the count is exposed to VoiceOver.
- (void)updateDots {
    NSUInteger count = self.digits.length;
    [self.dots.arrangedSubviews enumerateObjectsUsingBlock:^(UIView *dot, NSUInteger i, BOOL *stop) {
        dot.backgroundColor = i < count ? lockAccent() : UIColor.clearColor;
    }];
    self.dots.accessibilityValue = [NSString stringWithFormat:@"%lu of 6 digits", (unsigned long)count];
    self.erase.enabled = count > 0;
}

- (void)keyPressed:(UIButton *)sender {
    if (!self.active || sender.window != self.shield || !self.digits) return;
    if (sender == self.erase && !self.digits.length) return;
    [[[UIImpactFeedbackGenerator alloc] initWithStyle:UIImpactFeedbackStyleLight] impactOccurred];
    self.message.text = @"";
    if (sender == self.erase) {
        [self.digits deleteCharactersInRange:NSMakeRange(self.digits.length - 1, 1)];
    } else {
        [self.digits appendFormat:@"%ld", (long)sender.tag];
    }
    [UIView transitionWithView:self.dots duration:UIAccessibilityIsReduceMotionEnabled() ? 0 : 0.1
        options:UIViewAnimationOptionTransitionCrossDissolve | UIViewAnimationOptionBeginFromCurrentState
        animations:^{ [self updateDots]; } completion:nil];
    if (self.digits.length == 6) {
        NSString *pin = self.digits.copy;
        [self.digits setString:@""];
        [self submit:pin];
        if (self.message.text.length) {
            [self updateDots];
            [[[UINotificationFeedbackGenerator alloc] init] notificationOccurred:UINotificationFeedbackTypeError];
            if (!UIAccessibilityIsReduceMotionEnabled()) {
                CAKeyframeAnimation *shake = [CAKeyframeAnimation animationWithKeyPath:@"transform.translation.x"];
                shake.values = @[@0, @(-10), @9, @(-7), @5, @0];
                shake.duration = 0.32;
                [self.dots.layer addAnimation:shake forKey:@"incorrect"];
            }
            NSString *announcement = self.counter.text.length ?
                [NSString stringWithFormat:@"%@. %@", self.counter.text, self.message.text] : self.message.text;
            UIAccessibilityPostNotification(UIAccessibilityAnnouncementNotification, announcement);
        }
    }
}

- (UIButton *)key:(NSInteger)digit size:(CGFloat)size {
    UIButton *key = [PawchiveDigitKey new];
    key.tag = digit;
    key.accessibilityLabel = @(digit).stringValue;
    key.layer.cornerRadius = size / 2;
    key.clipsToBounds = YES;
    key.layer.borderWidth = 1;
    key.highlighted = NO;
    NSString *letters = @[@"", @"", @"ABC", @"DEF", @"GHI", @"JKL", @"MNO", @"PQRS", @"TUV", @"WXYZ"][digit];
    NSMutableAttributedString *text = [[NSMutableAttributedString alloc] initWithString:key.accessibilityLabel
        attributes:@{NSFontAttributeName:[UIFont systemFontOfSize:size * 0.46 weight:UIFontWeightRegular],
                     NSForegroundColorAttributeName:UIColor.whiteColor}];
    if (letters.length) {
        [text appendAttributedString:[[NSAttributedString alloc] initWithString:[@"\n" stringByAppendingString:letters]
            attributes:@{NSFontAttributeName:[UIFont systemFontOfSize:size * 0.133 weight:UIFontWeightSemibold],
                         NSKernAttributeName:@2, NSForegroundColorAttributeName:UIColor.whiteColor}]];
    }
    key.titleLabel.numberOfLines = 2;
    key.titleLabel.textAlignment = NSTextAlignmentCenter;
    [key setAttributedTitle:text forState:UIControlStateNormal];
    [key addTarget:self action:@selector(keyPressed:) forControlEvents:UIControlEventTouchUpInside];
    return key;
}

- (void)updateCounter {
    NSInteger count = [self.record[@"failures"] integerValue];
    self.counter.text = count < 1 ? nil : count == 1 ? @"1 failed attempt" :
        [NSString stringWithFormat:@"%ld failed attempts", (long)count];
}

- (void)keypad:(LockPage)page {
    self.digits = [NSMutableString new];
    UILabel *brand = [self label:@"Pawchive" title:NO];
    brand.textColor = lockAccent();
    brand.font = [UIFont preferredFontForTextStyle:UIFontTextStyleHeadline];
    [self label:page == Unlock ? @"Enter Passcode" : page == Authenticate ? @"Current Passcode" :
        page == Create ? @"Create Passcode" : @"Confirm Passcode" title:YES];
    if (page == Create) [self label:@"Choose six digits. A forgotten passcode cannot be recovered." title:NO];

    UIStackView *dots = [UIStackView new];
    self.dots = dots;
    dots.spacing = 22;
    dots.isAccessibilityElement = YES;
    dots.accessibilityLabel = @"Passcode";
    for (int i = 0; i < 6; i++) {
        UIView *dot = [UIView new];
        dot.layer.cornerRadius = 6;
        dot.layer.borderWidth = 1.5;
        dot.layer.borderColor = lockAccent().CGColor;
        [dot.widthAnchor constraintEqualToConstant:12].active = YES;
        [dots addArrangedSubview:dot];
    }
    UIView *holder = [UIView new];
    dots.translatesAutoresizingMaskIntoConstraints = NO;
    [holder addSubview:dots];
    [self.stack addArrangedSubview:holder];
    [NSLayoutConstraint activateConstraints:@[
        [holder.heightAnchor constraintEqualToConstant:36],
        [dots.heightAnchor constraintEqualToConstant:12],
        [dots.centerXAnchor constraintEqualToAnchor:holder.centerXAnchor],
        [dots.centerYAnchor constraintEqualToAnchor:holder.centerYAnchor],
    ]];
    if (page == Unlock || page == Authenticate) {
        // Reserve space so that a failed entry never shifts the keys.
        self.counter = [self label:@"" title:NO];
        self.counter.font = [UIFont preferredFontForTextStyle:UIFontTextStyleSubheadline];
        self.counter.textColor = lockAccent();
        [self.counter.heightAnchor constraintGreaterThanOrEqualToConstant:self.counter.font.lineHeight].active = YES;
        [self.stack setCustomSpacing:2 afterView:self.counter];
        [self updateCounter];
    }
    self.message = [self label:@"" title:NO];
    [self.message.heightAnchor constraintGreaterThanOrEqualToConstant:24].active = YES;
    CGFloat size = MIN(80, MAX(60, floor((MIN(self.view.bounds.size.width, self.view.bounds.size.height) - 80) / 4)));
    for (NSInteger row = 0; row < 4; row++) {
        UIStackView *keys = [UIStackView new];
        keys.spacing = floor(size * 0.30);
        keys.semanticContentAttribute = UISemanticContentAttributeForceLeftToRight;
        UIView *leading = [UIView new];
        [keys addArrangedSubview:leading];
        for (NSInteger col = 0; col < 3; col++) {
            UIButton *key;
            if (row != 3 || col == 1) {
                key = [self key:row == 3 ? 0 : row * 3 + col + 1 size:size];
            } else {
                key = [UIButton buttonWithType:UIButtonTypeSystem];
                key.tintColor = UIColor.whiteColor;
                key.titleLabel.adjustsFontSizeToFitWidth = YES;
                if (col == 2) {
                    self.erase = key;
                    [key setTitle:@"Delete" forState:UIControlStateNormal];
                    [key addTarget:self action:@selector(keyPressed:) forControlEvents:UIControlEventTouchUpInside];
                } else if (!self.locked) {
                    [key setTitle:@"Cancel" forState:UIControlStateNormal];
                    [key addTarget:self action:@selector(close) forControlEvents:UIControlEventTouchUpInside];
                } else {
                    key.isAccessibilityElement = NO;
                    key.enabled = NO;
                }
            }
            [key.widthAnchor constraintEqualToConstant:size].active = YES;
            [keys addArrangedSubview:key];
        }
        UIView *trailing = [UIView new];
        [keys addArrangedSubview:trailing];
        [leading.widthAnchor constraintEqualToAnchor:trailing.widthAnchor].active = YES;
        [keys setCustomSpacing:0 afterView:leading];
        [keys setCustomSpacing:0 afterView:keys.arrangedSubviews[3]];
        [keys.heightAnchor constraintEqualToConstant:size].active = YES;
        [self.stack addArrangedSubview:keys];
    }
    [self updateDots];
}

- (void)failClosed {
    self.locked = YES;
    [self show:Unavailable];
}

- (void)readRecord {
    NSMutableDictionary *query = lockQuery().mutableCopy;
    query[(__bridge id)kSecReturnData] = @YES;
    CFTypeRef result = NULL;
    OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
    if (status == errSecItemNotFound) {
        self.record = nil;
        self.locked = NO;
        if (self.shield) [self close];
        return;
    }
    if (status != errSecSuccess) { [self failClosed]; return; }
    NSData *data = CFBridgingRelease(result);
    id record = [NSPropertyListSerialization propertyListWithData:data options:0 format:nil error:nil];
    if (![record isKindOfClass:NSDictionary.class] || ![record[@"tag"] isKindOfClass:NSData.class] ||
        ![record[@"salt"] isKindOfClass:NSData.class] || [record[@"tag"] length] != 32 ||
        [record[@"salt"] length] != 16) { [self failClosed]; return; }
    self.record = record;
    self.locked = YES;
    [self show:self.active ? Unlock : Shield];
}

- (BOOL)save:(NSDictionary *)record {
    NSData *data = [NSPropertyListSerialization dataWithPropertyList:record
        format:NSPropertyListBinaryFormat_v1_0 options:0 error:nil];
    if (!data) { [self failClosed]; return NO; }
    NSMutableDictionary *query = lockQuery().mutableCopy;
    OSStatus status;
    if (self.record) {
        status = SecItemUpdate((__bridge CFDictionaryRef)query,
            (__bridge CFDictionaryRef)@{(__bridge id)kSecValueData:data});
    } else {
        query[(__bridge id)kSecAttrAccessible] = (__bridge id)kSecAttrAccessibleWhenUnlockedThisDeviceOnly;
        query[(__bridge id)kSecValueData] = data;
        status = SecItemAdd((__bridge CFDictionaryRef)query, NULL);
    }
    if (status != errSecSuccess) { [self failClosed]; return NO; }
    self.record = record;
    return YES;
}

- (void)submit:(NSString *)pin {
    if (self.page == Create) {
        self.first = pin;
        [self show:Confirm];
        return;
    }
    if (self.page == Confirm) {
        if (![pin isEqualToString:self.first]) {
            self.message.text = @"Passcodes do not match. Try again.";
            return;
        }
        NSMutableData *salt = [NSMutableData dataWithLength:16];
        if (SecRandomCopyBytes(kSecRandomDefault, salt.length, salt.mutableBytes) != errSecSuccess) {
            [self failClosed]; return;
        }
        NSData *tag = verifier(pin, salt);
        if (!tag) { [self failClosed]; return; }
        if ([self save:@{@"salt":salt, @"tag":tag, @"delay":self.record[@"delay"] ?: @0}]) [self show:Manage];
        return;
    }
    if (self.page != Unlock && self.page != Authenticate) return;
    NSTimeInterval now = NSDate.date.timeIntervalSince1970;
    NSTimeInterval wait = [self.record[@"until"] doubleValue] - now;
    if (wait > 0) {
        self.message.text = [NSString stringWithFormat:@"Try again in %.0f seconds.", ceil(wait)];
        return;
    }
    NSData *tag = verifier(pin, self.record[@"salt"]);
    if (!tag) { [self failClosed]; return; }
    const uint8_t *a = tag.bytes, *b = [self.record[@"tag"] bytes];
    volatile uint8_t difference = 0;
    for (NSUInteger i = 0; i < tag.length; i++) difference |= a[i] ^ b[i];
    NSMutableDictionary *next = self.record.mutableCopy;
    NSInteger failures = difference ? [next[@"failures"] integerValue] + 1 : 0;
    next[@"failures"] = @(failures);
    next[@"until"] = @(failures >= 5 ? now + 30 : 0);
    if (![self save:next]) return;
    [self updateCounter];
    if (difference) {
        self.message.text = failures >= 5 ? @"Try again in 30 seconds." : @"Incorrect passcode. Try again.";
    } else if (self.page == Authenticate) [self show:Manage];
    else { self.locked = NO; [self close]; }
}

- (void)delay:(UIButton *)sender {
    NSMutableDictionary *next = self.record.mutableCopy;
    next[@"delay"] = @(sender.tag);
    if ([self save:next]) [self show:Manage];
}
- (void)lock { self.locked = YES; [self show:Unlock]; }
- (void)create { [self show:Create]; }
- (void)confirmDisable { [self show:Disable]; }
- (void)disable {
    if (SecItemDelete((__bridge CFDictionaryRef)lockQuery()) != errSecSuccess) {
        [self failClosed]; return;
    }
    self.record = nil;
    [self close];
}

- (void)resign:(NSNotification *)notification {
    self.active = NO;
    if (!self.record && !self.locked && !self.shield) return;
    if (!self.leftAt) self.leftAt = elapsedTime();
    [UIView performWithoutAnimation:^{
        [self show:Shield];
        [self.shield layoutIfNeeded];
    }];
}

- (void)resume:(NSNotification *)notification {
    self.active = YES;
    if (self.locked && !self.record) { [self readRecord]; return; }
    if (self.record && self.leftAt && elapsedTime() - self.leftAt >= [self.record[@"delay"] doubleValue])
        self.locked = YES;
    self.leftAt = 0;
    if (self.locked) [self show:Unlock];
    else if (self.shield) [self close];
}
@end

void pawchive_app_lock(void *pointer, bool settings) {
    static PawchiveLock *lock;
    UIViewController *controller = (__bridge id)pointer;
    if (!lock) {
        lock = [PawchiveLock new];
        lock.host = controller.view.window;
        lock.active = UIApplication.sharedApplication.applicationState == UIApplicationStateActive;
        NSNotificationCenter *events = NSNotificationCenter.defaultCenter;
        [events addObserver:lock selector:@selector(resign:) name:UIApplicationWillResignActiveNotification object:nil];
        [events addObserver:lock selector:@selector(resign:) name:UIApplicationDidEnterBackgroundNotification object:nil];
        [events addObserver:lock selector:@selector(resume:) name:UIApplicationDidBecomeActiveNotification object:nil];
        [lock readRecord];
    }
    if (settings && lock.active && !lock.locked && !lock.shield)
        [lock show:lock.record ? Authenticate : Create];
}
