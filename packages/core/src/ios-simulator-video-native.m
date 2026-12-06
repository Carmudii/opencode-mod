#import <Foundation/Foundation.h>
#import <CoreImage/CoreImage.h>
#import <ImageIO/ImageIO.h>
#import <IOSurface/IOSurface.h>
#import <dlfcn.h>
#import <mach/mach_time.h>

// Host-side selectors from Xcode's CoreSimulator. Keep this interface inside the
// sender process so an incompatible Xcode can fall back to simctl screenshots.
@interface NSObject (SimulatorVideo)
+ (id)sharedServiceContextForDeveloperDir:(NSString *)developerDir error:(NSError **)error;
- (id)defaultDeviceSetWithError:(NSError **)error;
- (NSDictionary *)devicesByUDID;
- (id)io;
- (NSArray *)ioPorts;
- (id)descriptor;
- (id)screenProperties;
- (NSUInteger)screenType;
- (uint32_t)uiOrientation;
- (NSURL *)maskPDF;
- (IOSurface *)maskedFramebufferSurface;
- (IOSurface *)framebufferSurface;
@end

static id integratedScreen(NSUUID *udid, NSString *developerDir) {
    if (!dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator", RTLD_NOW | RTLD_LOCAL)) return nil;
    Class service = NSClassFromString(@"SimServiceContext");
    id context = [service sharedServiceContextForDeveloperDir:developerDir error:NULL];
    id set = [context defaultDeviceSetWithError:NULL];
    id device = [set devicesByUDID][udid];
    id integrated = nil;
    for (id port in [[device io] ioPorts]) {
        id screen = [port descriptor];
        if (![screen respondsToSelector:@selector(screenProperties)] ||
            ![screen respondsToSelector:@selector(maskedFramebufferSurface)]) continue;
        id properties = [screen screenProperties];
        if (!properties || [properties screenType] != 0) continue;
        if (integrated) return nil;
        integrated = screen;
    }
    return integrated;
}

static NSData *frame(id screen, CIContext *context, CGColorSpaceRef color) {
    id properties = [screen screenProperties];
    IOSurface *surface = [screen maskedFramebufferSurface];
    if (!surface && properties && ![properties maskPDF]) surface = [screen framebufferSurface];
    if (!surface || !properties) return nil;
    CIImage *image = [CIImage imageWithIOSurface:(__bridge IOSurfaceRef)surface];
    switch ([properties uiOrientation]) {
        case 1: break;
        case 2: image = [image imageByApplyingOrientation:kCGImagePropertyOrientationDown]; break;
        // Landscape Left puts the physical top of the framebuffer on the viewer's right.
        case 3: image = [image imageByApplyingOrientation:kCGImagePropertyOrientationRight]; break;
        case 4: image = [image imageByApplyingOrientation:kCGImagePropertyOrientationLeft]; break;
        default: return nil;
    }
    CGSize size = image.extent.size;
    CGFloat width = round(size.width * 0.4), height = round(size.height * 0.4);
    if (!(width > 0 && height > 0)) return nil;
    image = [image imageByApplyingTransform:CGAffineTransformMakeScale(width / size.width, height / size.height)];
    image = [image imageByCroppingToRect:CGRectMake(0, 0, width, height)];
    return [context JPEGRepresentationOfImage:image colorSpace:color
                                      options:@{(__bridge NSString *)kCGImageDestinationLossyCompressionQuality: @0.78}];
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc != 3) return 2;
        NSUUID *udid = [[NSUUID alloc] initWithUUIDString:@(argv[1])];
        if (!udid) return 2;
        @try {
            id screen = integratedScreen(udid, @(argv[2]));
            if (!screen) return 1;
            CIContext *context = [CIContext contextWithOptions:@{kCIContextCacheIntermediates: @NO}];
            CGColorSpaceRef color = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
            mach_timebase_info_data_t clock;
            mach_timebase_info(&clock);
            const uint64_t interval = (uint64_t)(1e9 * clock.denom / (90.0 * clock.numer));
            for (;;) @autoreleasepool {
                const uint64_t deadline = mach_absolute_time() + interval;
                NSData *jpeg = frame(screen, context, color);
                if (!jpeg.length || fwrite(jpeg.bytes, 1, jpeg.length, stdout) != jpeg.length || fflush(stdout)) break;
                // A slow capture or a blocked consumer skips its wait without queuing missed samples.
                mach_wait_until(deadline);
            }
            CGColorSpaceRelease(color);
        } @catch (NSException *exception) {
            fprintf(stderr, "%s\n", exception.reason.UTF8String);
        }
    }
    return 1;
}
