// Exercise the built-in encoder with an in-memory display; no simulator service is opened.
#define main simulatorVideoMain
#import "../../src/ios-simulator-video-native.m"
#undef main

@interface TestDisplay : NSObject
@property(nonatomic, strong) IOSurface *surface;
@property(nonatomic) uint32_t orientation;
@end
@implementation TestDisplay
- (id)screenProperties { return self; }
- (IOSurface *)maskedFramebufferSurface { return self.surface; }
- (uint32_t)uiOrientation { return self.orientation; }
@end

int main(void) {
    @autoreleasepool {
        const int width = 600, height = 1200;
        NSDictionary *properties = @{
            (__bridge NSString *)kIOSurfaceWidth: @(width),
            (__bridge NSString *)kIOSurfaceHeight: @(height),
            (__bridge NSString *)kIOSurfacePixelFormat: @((uint32_t)'BGRA'),
            (__bridge NSString *)kIOSurfaceBytesPerElement: @4,
        };
        IOSurfaceRef surface = IOSurfaceCreate((__bridge CFDictionaryRef)properties);
        if (!surface || IOSurfaceLock(surface, 0, NULL) != 0) return 1;
        // A red rectangle centred on (0.18, 0.23) in natural, top-left display coordinates.
        for (int y = 0; y < height; y++) {
            uint8_t *row = (uint8_t *)IOSurfaceGetBaseAddress(surface) + y * IOSurfaceGetBytesPerRow(surface);
            for (int x = 0; x < width; x++) {
                BOOL red = x > 72 && x < 144 && y > 192 && y < 360;
                row[4*x] = row[4*x+1] = red ? 0 : 230;
                row[4*x+2] = red ? 252 : 230;
                row[4*x+3] = 255;
            }
        }
        IOSurfaceUnlock(surface, 0, NULL);
        TestDisplay *screen = [TestDisplay new];
        screen.surface = (__bridge_transfer IOSurface *)surface;
        CIContext *context = [CIContext contextWithOptions:nil];
        CGColorSpaceRef color = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
        if (frame(screen, context, color)) return 1;
        for (uint32_t i = 1; i <= 4; i++) {
            screen.orientation = i;
            NSData *jpeg = frame(screen, context, color);
            if (![jpeg writeToFile:[NSString stringWithFormat:@"%u.jpg", i] atomically:YES]) return 1;
        }
        CGColorSpaceRelease(color);
    }
    return 0;
}
