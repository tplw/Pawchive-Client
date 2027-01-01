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

@interface PawchiveLock : UIViewController
@property(nonatomic, weak) UIWindow *host;
@property(nonatomic) UIWindow *shield;
@property(nonatomic) NSDictionary *record;
@property(nonatomic) NSTimeInterval leftAt;
@property(nonatomic) BOOL locked;
@property(nonatomic) BOOL active;
@property(nonatomic) LockPage page;
@property(nonatomic) UIStackView *stack;
@property(nonatomic) UITextField *field;
@property(nonatomic) UILabel *message;
@property(nonatomic) NSString *first;
@end

@implementation PawchiveLock

- (void)loadView {
    self.view = [UIView new];
    self.view.backgroundColor = [UIColor colorWithWhite:0.095 alpha:1];
    self.view.accessibilityViewIsModal = YES;
    UIScrollView *scroll = [UIScrollView new];
    scroll.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:scroll];
    self.stack = [UIStackView new];
    self.stack.axis = UILayoutConstraintAxisVertical;
    self.stack.spacing = 12;
    self.stack.translatesAutoresizingMaskIntoConstraints = NO;
    [scroll addSubview:self.stack];
    UILayoutGuide *area = self.view.safeAreaLayoutGuide;
    UILayoutGuide *content = scroll.contentLayoutGuide;
    [NSLayoutConstraint activateConstraints:@[
        [scroll.topAnchor constraintEqualToAnchor:area.topAnchor],
        [scroll.bottomAnchor constraintEqualToAnchor:self.view.keyboardLayoutGuide.topAnchor],
        [scroll.centerXAnchor constraintEqualToAnchor:area.centerXAnchor],
        [scroll.widthAnchor constraintEqualToAnchor:area.widthAnchor],
        [self.stack.topAnchor constraintEqualToAnchor:content.topAnchor constant:36],
        [self.stack.bottomAnchor constraintEqualToAnchor:content.bottomAnchor constant:-32],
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
    button.tintColor = [UIColor colorWithRed:0.95 green:0.76 blue:0.73 alpha:1];
    [button.heightAnchor constraintGreaterThanOrEqualToConstant:44].active = YES;
    [button addTarget:self action:action forControlEvents:UIControlEventTouchUpInside];
    [self.stack addArrangedSubview:button];
}

- (void)close {
    self.first = nil;
    self.field.text = @"";
    [self.view endEditing:YES];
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
    self.field.text = @"";
    self.field = nil;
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
        [self label:page == Unlock ? @"Pawchive locked" : page == Authenticate ? @"Current passcode" :
              page == Create ? @"Create passcode" : @"Confirm passcode" title:YES];
        [self label:page == Create ? @"Choose six digits. A forgotten passcode cannot be recovered." :
              page == Confirm ? @"Enter the same six digits again." : @"Enter your six-digit passcode." title:NO];
        self.field = [UITextField new];
        self.field.secureTextEntry = YES;
        self.field.keyboardType = UIKeyboardTypeNumberPad;
        self.field.borderStyle = UITextBorderStyleRoundedRect;
        self.field.placeholder = @"Passcode";
        self.field.textAlignment = NSTextAlignmentCenter;
        self.field.font = [UIFont preferredFontForTextStyle:UIFontTextStyleTitle2];
        [self.field.heightAnchor constraintGreaterThanOrEqualToConstant:48].active = YES;
        [self.stack addArrangedSubview:self.field];
        self.message = [self label:@"" title:NO];
        [self button:page == Unlock ? @"Unlock" : page == Confirm ? @"Save passcode" : @"Continue"
              action:@selector(submit) tag:0];
        [self.field becomeFirstResponder];
    }
    if (!self.locked) [self button:@"Cancel" action:@selector(close) tag:0];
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

- (void)submit {
    NSString *pin = self.field.text;
    self.field.text = @"";
    NSCharacterSet *invalid = [NSCharacterSet characterSetWithCharactersInString:@"0123456789"].invertedSet;
    if (pin.length != 6 || [pin rangeOfCharacterFromSet:invalid].location != NSNotFound) {
        self.message.text = @"Enter six digits.";
        return;
    }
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
        [self.shield endEditing:YES];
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
