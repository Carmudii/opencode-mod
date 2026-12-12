// Host-side, single-device driver. Xcode supplies the HID client and builds the event payload.
#import <AppKit/AppKit.h>
#import <dlfcn.h>
#import <poll.h>
#import <signal.h>
#import <xpc/xpc.h>

@protocol DeviceAPI <NSObject>
+ (id)sharedServiceContextForDeveloperDir:(NSString *)directory error:(NSError **)error;
- (id)defaultDeviceSetWithError:(NSError **)error;
- (NSDictionary *)devicesByUDID;
- (NSUInteger)state;
- (id)runtime;
- (NSString *)identifier;
- (NSString *)versionString;
- (mach_port_t)lookup:(NSString *)name error:(NSError **)error;
- (id)io;
- (NSArray *)ioPorts;
- (id)descriptor;
- (id)screenProperties;
- (NSUInteger)screenType;
- (uint32_t)uiOrientation;
- (CGSize)pixelSize;
- (id)currentMode;
- (double)preferredUIScale;
- (instancetype)initWithDevice:(id)device error:(NSError **)error;
- (void)sendWithMessage:(void *)message freeWhenDone:(BOOL)flag
        completionQueue:(dispatch_queue_t)queue completion:(void (^)(NSError *))completion;
@end

typedef void *(*MakeTouch)(CGPoint *, CGPoint *, uint32_t, NSUInteger, CGSize, uint32_t);
static MakeTouch makeTouch;
typedef void *(*MakeKey)(uint32_t, uint32_t);
static MakeKey makeKey;

static const char *const digitizerService = "com.apple.coredevice.feature.remote.hid.digitizer";
typedef xpc_object_t (*KeyboardEndpoint)(mach_port_t, uint64_t, uint64_t) NS_RETURNS_RETAINED;
typedef void (*EnableSimulatorXPC)(xpc_connection_t);

static xpc_connection_t openKeyboard(id<DeviceAPI> device) {
    KeyboardEndpoint endpoint = (KeyboardEndpoint)dlsym(RTLD_DEFAULT, "xpc_endpoint_create_mach_port_4sim");
    EnableSimulatorXPC enable = (EnableSimulatorXPC)dlsym(RTLD_DEFAULT, "xpc_connection_enable_sim2host_4sim");
    if (!endpoint || !enable || ![device respondsToSelector:@selector(lookup:error:)]) return nil;
    NSError *error = nil;
    mach_port_t port = [device lookup:@(digitizerService) error:&error];
    if (port == MACH_PORT_NULL) return nil;
    // The simulator endpoint takes ownership of the looked-up send right.
    xpc_object_t peer = endpoint(port, 0, 0);
    if (!peer) return nil;
    xpc_connection_t connection = xpc_connection_create_from_endpoint(peer);
    if (!connection) return nil;
    enable(connection);
    xpc_connection_set_event_handler(connection, ^(xpc_object_t event) { (void)event; });
    xpc_connection_resume(connection);
    return connection;
}

static xpc_object_t keyboardPacket(uint64_t usage, uint64_t state, bool barrier) {
    xpc_object_t payload = xpc_dictionary_create(NULL, NULL, 0);
    xpc_dictionary_set_uint64(payload, "usageCode", usage);
    xpc_dictionary_set_uint64(payload, "state", state);
    xpc_object_t message = xpc_dictionary_create(NULL, NULL, 0);
    xpc_dictionary_set_string(message, "messageType", "IndigoKeyboardButtonEvent");
    xpc_dictionary_set_string(message, "featureIdentifier", digitizerService);
    xpc_dictionary_set_bool(message, "isBarrier", barrier);
    xpc_dictionary_set_value(message, "payload", payload);
    return message;
}

static BOOL keyboardBarrier(xpc_connection_t connection, int64_t timeout) {
    // Usage zero is the HID no-event value. The guest daemon must answer the barrier.
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block BOOL ok = NO;
    xpc_connection_send_message_with_reply(connection, keyboardPacket(0, 2, true),
        dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^(xpc_object_t reply) {
            ok = xpc_get_type(reply) == XPC_TYPE_DICTIONARY;
            dispatch_semaphore_signal(done);
        });
    return dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, timeout)) == 0 && ok;
}

static double now(void) {
    return NSProcessInfo.processInfo.systemUptime;
}

@interface Finger : NSObject
@property(nonatomic, strong) id<DeviceAPI> client;
@property(nonatomic, strong) id<DeviceAPI> screen;
@property(nonatomic, strong) id<DeviceAPI> device;
@property(nonatomic) BOOL modernKeys;
@property(nonatomic, strong) xpc_connection_t keyboard;
@property(nonatomic, copy) NSString *gesture;
@property(nonatomic, copy) NSString *geometry;
@property(nonatomic, strong) NSMutableArray<NSString *> *finished;
@property(nonatomic) NSInteger sequence;
@property(nonatomic) CGPoint position;
@property(nonatomic) double expires;
@property(nonatomic) double deadline;
@property(nonatomic) double lastEvent;
@property(nonatomic) BOOL moved;
@end

@implementation Finger
- (BOOL)sendMessage:(void *)message {
    if (!message) return NO;
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block BOOL ok = NO;
    [self.client sendWithMessage:message freeWhenDone:YES completionQueue:dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0)
                      completion:^(NSError *error) {
        ok = error == nil;
        dispatch_semaphore_signal(done);
    }];
    return dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC)) == 0 && ok;
}

- (BOOL)send:(NSEventType)event {
    CGPoint point = self.position;
    // Main touch digitizer. Passing a unit extent gives the native portrait-space ratio.
    return [self sendMessage:makeTouch(&point, NULL, 0x32, event, CGSizeMake(1, 1), 0)];
}

- (void)closeKeyboard {
    if (self.keyboard) xpc_connection_cancel(self.keyboard);
    self.keyboard = nil;
}

- (BOOL)prepareKeyboard {
    BOOL opened = self.keyboard == nil;
    if (opened) self.keyboard = openKeyboard(self.device);
    if (!self.keyboard) return NO;
    if (!keyboardBarrier(self.keyboard, 4 * NSEC_PER_SEC)) {
        [self closeKeyboard];
        return NO;
    }
    // A freshly launched dtuhidd opens its guest HID device after activating the channel.
    if (opened) [NSThread sleepForTimeInterval:0.2];
    return YES;
}

- (NSString *)key:(NSString *)name prepare:(BOOL)prepare {
    // Keyboard/keypad page usages. Prepare both packets before the first write.
    NSDictionary *usages = @{@"Enter": @0x28, @"Backspace": @0x2a, @"Delete": @0x4c,
        @"ArrowRight": @0x4f, @"ArrowLeft": @0x50, @"ArrowDown": @0x51, @"ArrowUp": @0x52};
    NSNumber *usage = usages[name];
    if (!usage) return @"unavailable";
    if (self.gesture) return @"rejected";
    if (self.modernKeys) {
        if (prepare) return [self prepareKeyboard] ? @"accepted" : @"unavailable";
        if (!self.keyboard) return @"unavailable";
        xpc_object_t down = keyboardPacket(usage.unsignedLongLongValue, 1, false);
        xpc_object_t up = keyboardPacket(usage.unsignedLongLongValue, 2, false);
        xpc_connection_send_message(self.keyboard, down);
        xpc_connection_send_message(self.keyboard, up);
        // Once DOWN is handed to XPC, an unconfirmed reply must never trigger a fallback.
        return keyboardBarrier(self.keyboard, 2 * NSEC_PER_SEC) ? @"accepted" : nil;
    }
    if (!makeKey) return @"unavailable";
    if (prepare) return @"accepted";
    void *down = makeKey(usage.unsignedIntValue, 1), *up = makeKey(usage.unsignedIntValue, 2);
    if (!down || !up) {
        free(down);
        free(up);
        return @"unavailable";
    }
    BOOL began = NO, ended = NO;
    @try {
        began = [self sendMessage:down];
    } @finally {
        ended = [self sendMessage:up];
    }
    // From the first send onward a failure is ambiguous; close the transport without replay.
    return began && ended ? @"accepted" : nil;
}

- (BOOL)releaseContact {
    if (!self.gesture) return YES;
    [self.finished addObject:self.gesture];
    if (self.finished.count > 32) [self.finished removeObjectAtIndex:0];
    self.gesture = nil;
    self.geometry = nil;
    return [self send:NSEventTypeLeftMouseUp];
}

- (BOOL)positionFor:(NSDictionary *)op result:(CGPoint *)result {
    id<DeviceAPI> props = [self.screen screenProperties];
    uint32_t orientation = props.uiOrientation;
    NSString *name = orientation == 1 ? @"Portrait" : orientation == 3 ? @"LandscapeLeft" : orientation == 4 ? @"LandscapeRight" : nil;
    if (![op[@"orientation"] isEqual:name] || !name) return NO;
    CGSize pixels = props.pixelSize;
    double scale = [[props currentMode] preferredUIScale];
    double width = [op[@"width"] doubleValue], height = [op[@"height"] doubleValue];
    if (scale <= 0 || fmin(width, height) * scale != fmin(pixels.width, pixels.height) ||
        fmax(width, height) * scale != fmax(pixels.width, pixels.height)) return NO;
    double x = [op[@"x"] doubleValue] / width, y = [op[@"y"] doubleValue] / height;
    if (!(x >= 0 && x < 1 && y >= 0 && y < 1)) return NO;
    if (orientation == 3) *result = CGPointMake(y, 1 - x);
    else if (orientation == 4) *result = CGPointMake(1 - y, x);
    else *result = CGPointMake(x, y);
    return YES;
}

- (NSString *)apply:(NSDictionary *)op {
    NSString *phase = op[@"phase"], *gesture = op[@"gesture"];
    BOOL scrollBegin = [phase isEqual:@"scrollBegin"];
    BOOL down = scrollBegin || [phase isEqual:@"down"], move = [phase isEqual:@"move"], up = [phase isEqual:@"up"];
    NSInteger sequence = [op[@"sequence"] integerValue];
    if (self.gesture && now() >= self.expires && ![self releaseContact]) return nil;
    if ([phase isEqual:@"prepareKey"] || [phase isEqual:@"key"])
        return [self key:op[@"key"] prepare:[phase isEqual:@"prepareKey"]];
    if (down) {
        if (self.gesture || sequence != 0 || [self.finished containsObject:gesture]) return @"rejected";
    } else {
        if (![self.gesture isEqual:gesture]) return @"rejected";
        // Cancellation addresses a gesture even when its last acknowledgement was lost.
        if ([phase isEqual:@"cancel"]) return [self releaseContact] ? @"accepted" : nil;
        if (sequence != self.sequence + 1 || ![self.geometry isEqual:op[@"geometry"]])
            return [self releaseContact] ? @"rejected" : nil;
    }

    // Keep displacements observable by UIKit when the HTTP queue drains in a single display tick.
    if (move || (up && self.moved)) {
        double wait = self.lastEvent + 1.0 / 30 - now();
        if (wait > 0) [NSThread sleepForTimeInterval:wait];
    }
    CGPoint point;
    if (![self positionFor:op result:&point]) return [self releaseContact] ? @"rejected" : nil;
    CGPoint onset[3];
    if (scrollBegin) {
        NSInteger x = [op[@"x"] integerValue], y = [op[@"y"] integerValue];
        NSInteger dx = [op[@"scrollX"] integerValue] - x, dy = [op[@"scrollY"] integerValue] - y;
        if (!op[@"scrollX"] || !op[@"scrollY"] || !((labs(dx) == 17 && dy == 0) || (dx == 0 && labs(dy) == 17)))
            return @"rejected";
        const NSInteger distances[] = {6, 12, 17};
        NSMutableDictionary *step = [op mutableCopy];
        for (int i = 0; i < 3; ++i) {
            step[@"x"] = @(x + distances[i] * (dx / 17));
            step[@"y"] = @(y + distances[i] * (dy / 17));
            if (![self positionFor:step result:&onset[i]]) return @"rejected";
        }
    }
    if (down) {
        self.gesture = gesture;
        self.geometry = op[@"geometry"];
        self.deadline = now() + 60;
        self.moved = NO;
    }
    self.sequence = sequence;
    if (up || move || down) self.position = point;
    if (up) return [self releaseContact] ? @"accepted" : nil;
    if (down || move) {
        if (![self send:down ? NSEventTypeLeftMouseDown : NSEventTypeLeftMouseDragged]) return nil;
        self.lastEvent = now();
        self.moved = move;
    }
    // Finish the scroll onset before servicing cancellation or EOF. Releasing a bare
    // down while the drag is below UIKit's threshold can activate the control beneath it.
    if (scrollBegin) {
        for (int i = 0; i < 3; ++i) {
            [NSThread sleepForTimeInterval:1.0 / 30];
            self.position = onset[i];
            if (![self send:NSEventTypeLeftMouseDragged]) return nil;
            self.lastEvent = now();
        }
        self.moved = YES;
    }
    self.expires = fmin(self.deadline, now() + 2);
    return @"accepted";
}
@end

static int serve(Finger *finger, NSUUID *udid) {
    setbuf(stdin, NULL);
    setbuf(stdout, NULL);
    id<DeviceAPI> runtime = finger.device.runtime;
    printf("%s %s\n", udid.UUIDString.UTF8String, runtime.identifier.UTF8String);
    char line[1024];
    @try {
        while (YES) @autoreleasepool {
            int timeout = finger.gesture ? (int)ceil(fmax(0, finger.expires - now()) * 1000) : -1;
            struct pollfd input = { STDIN_FILENO, POLLIN, 0 };
            int ready = poll(&input, 1, timeout);
            if (ready < 0 && errno == EINTR) continue;
            if (ready < 0 || (input.revents & (POLLHUP | POLLERR | POLLNVAL))) break;
            if (!ready) {
                if (![finger releaseContact]) return 1;
                continue;
            }
            if (!fgets(line, sizeof(line), stdin) || !strchr(line, '\n')) break;
            NSData *data = [NSData dataWithBytes:line length:strlen(line)];
            NSDictionary *op = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
            if (![op isKindOfClass:NSDictionary.class]) break;
            NSString *reply = [finger apply:op];
            if (!reply || puts(reply.UTF8String) == EOF) return 1;
        }
    } @finally {
        [finger releaseContact];
        [finger closeKeyboard];
    }
    return 0;
}

int main(int argc, const char **argv) {
    @autoreleasepool {
        if (argc != 2) return 2;
        signal(SIGPIPE, SIG_IGN);
        NSString *developer = NSProcessInfo.processInfo.environment[@"DEVELOPER_DIR"];
        if (!developer.isAbsolutePath) return 1;
        if (!dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator", RTLD_NOW | RTLD_LOCAL)) return 1;
        NSString *path = [developer.stringByDeletingLastPathComponent stringByAppendingPathComponent:@"SharedFrameworks/SimulatorKit.framework/SimulatorKit"];
        void *kit = dlopen(path.fileSystemRepresentation, RTLD_NOW | RTLD_LOCAL);
        if (!kit) return 1;
        makeTouch = (MakeTouch)dlsym(kit, "IndigoHIDMessageForMouseNSEvent");
        makeKey = (MakeKey)dlsym(kit, "IndigoHIDMessageForKeyboardArbitrary");
        Class client = NSClassFromString(@"SimulatorKit.SimDeviceLegacyHIDClient");
        Class<DeviceAPI> context = NSClassFromString(@"SimServiceContext");
        if (!makeTouch || ![context respondsToSelector:@selector(sharedServiceContextForDeveloperDir:error:)] ||
            ![client instancesRespondToSelector:@selector(initWithDevice:error:)] ||
            ![client instancesRespondToSelector:@selector(sendWithMessage:freeWhenDone:completionQueue:completion:)]) return 1;
        if (!strcmp(argv[1], "--probe")) return 0;
        NSUUID *udid = [[NSUUID alloc] initWithUUIDString:@(argv[1])];
        if (!udid) return 2;

        @try {
            NSError *error = nil;
            id<DeviceAPI> service = [context sharedServiceContextForDeveloperDir:developer error:&error];
            id<DeviceAPI> set = [service defaultDeviceSetWithError:&error];
            id<DeviceAPI> device = [set devicesByUDID][udid];
            if (!device || device.state != 3 || ![[[device runtime] identifier] hasPrefix:@"com.apple.CoreSimulator.SimRuntime.iOS-"]) return 1;
            Finger *finger = [Finger new];
            finger.device = device;
            // Older guests use the legacy HID keyboard. Newer toolchains ship the guest
            // digitizer service, which delivers USB key usages with the software keyboard open.
            id<DeviceAPI> runtime = device.runtime;
            NSBundle *core = [NSBundle bundleForClass:context];
            NSString *daemon = [core pathForResource:@"com.apple.coredevice.dtuhidd" ofType:@"plist"
                                         inDirectory:@"Platforms/iphoneos/Library/LaunchDaemons"];
            NSInteger major = runtime.versionString.integerValue;
            finger.modernKeys = major >= 27 || (major == 26 && daemon != nil);
            for (id<DeviceAPI> port in [[device io] ioPorts]) {
                id<DeviceAPI> descriptor = [port descriptor];
                if (![descriptor respondsToSelector:@selector(screenProperties)]) continue;
                id<DeviceAPI> props = [descriptor screenProperties];
                if (!props || props.screenType != 0) continue;
                if (finger.screen) return 1;
                finger.screen = descriptor;
            }
            if (!finger.screen) return 1;
            finger.client = [(id<DeviceAPI>)[client alloc] initWithDevice:device error:&error];
            if (!finger.client) return 1;
            finger.finished = [NSMutableArray array];
            return serve(finger, udid);
        } @catch (NSException *exception) {
            return 1;
        }
    }
}
