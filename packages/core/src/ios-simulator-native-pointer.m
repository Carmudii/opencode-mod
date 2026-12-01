// Host-side, single-device driver. Xcode supplies the HID client and builds the event payload.
#import <AppKit/AppKit.h>
#import <dlfcn.h>
#import <poll.h>
#import <signal.h>

@protocol DeviceAPI <NSObject>
+ (id)sharedServiceContextForDeveloperDir:(NSString *)directory error:(NSError **)error;
- (id)defaultDeviceSetWithError:(NSError **)error;
- (NSDictionary *)devicesByUDID;
- (NSUInteger)state;
- (id)runtime;
- (NSString *)identifier;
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

static double now(void) {
    return NSProcessInfo.processInfo.systemUptime;
}

@interface Finger : NSObject
@property(nonatomic, strong) id<DeviceAPI> client;
@property(nonatomic, strong) id<DeviceAPI> screen;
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

- (NSString *)key:(NSString *)name {
    // Keyboard/keypad page usages. Prepare both packets before the first write.
    NSDictionary *usages = @{@"Enter": @0x28, @"Backspace": @0x2a, @"Delete": @0x4c,
        @"ArrowRight": @0x4f, @"ArrowLeft": @0x50, @"ArrowDown": @0x51, @"ArrowUp": @0x52};
    NSNumber *usage = usages[name];
    if (!usage || !makeKey) return @"unavailable";
    if (self.gesture) return @"rejected";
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
    BOOL down = [phase isEqual:@"down"], move = [phase isEqual:@"move"], up = [phase isEqual:@"up"];
    NSInteger sequence = [op[@"sequence"] integerValue];
    if (self.gesture && now() >= self.expires && ![self releaseContact]) return nil;
    if ([phase isEqual:@"key"]) return [self key:op[@"key"]];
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
    self.expires = fmin(self.deadline, now() + 2);
    return @"accepted";
}
@end

static int serve(Finger *finger, NSUUID *udid) {
    setbuf(stdin, NULL);
    setbuf(stdout, NULL);
    puts(udid.UUIDString.UTF8String);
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
