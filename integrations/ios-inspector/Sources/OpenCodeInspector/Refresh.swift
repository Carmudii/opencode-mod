#if DEBUG && targetEnvironment(simulator) && os(iOS)
import UIKit
import Darwin

struct RefreshStamp: Encodable {
    let sessionId: UUID
    let nonce: UUID?
    let componentCapture: Bool
    let viewHierarchy: Bool
    let inspectionFrame: Bool
    let inspectionFrameTargetFPS: Int?
}

/// Retain this handle while the app wants to serve local refresh requests.
@MainActor public final class InspectorRefresh {
    /// Preferred display-link cadence for paired UIKit frames in an eligible foreground scene.
    public enum FrameRate: Int {
        case fps30 = 30
        case fps60 = 60
    }

    private struct Request: Decodable { let version: Int; let sessionId, nonce: UUID }
    private var frames: InspectorFrameProducer?
    private var preview: InspectorPreviewChannel?
    private let listener: DispatchSourceFileSystemObject

    public init(windows: @escaping @MainActor () -> [UIWindow], enablePreview: Bool = false, enableComponentCapture: Bool = false,
                enableViewHierarchy: Bool = false, inspectionFrameRate: FrameRate = .fps30,
                onError: @escaping @MainActor (Error) -> Void) throws {
        let sessionId = UUID()
        var lastNonce: UUID?
        @MainActor func capture() throws {
            let stamp = RefreshStamp(sessionId: sessionId, nonce: lastNonce, componentCapture: enableComponentCapture,
                                     viewHierarchy: enableViewHierarchy, inspectionFrame: enableViewHierarchy,
                                     inspectionFrameTargetFPS: enableViewHierarchy ? inspectionFrameRate.rawValue : nil)
            try OpenCodeInspector.capture(windows: windows(), refresh: stamp,
                                          previewEnabled: enablePreview && InspectorPreviewChannel.enabled)
        }
        let directory = try OpenCodeInspector.directory()
        let frames = enableViewHierarchy ? InspectorFrameProducer(directory: directory, session: sessionId, rate: inspectionFrameRate, windows: windows) : nil
        self.frames = frames
        let requestURL = directory.appendingPathComponent("request.json")
        let fd = open(directory.path, O_EVTONLY)
        guard fd >= 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        listener = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd, eventMask: .write, queue: .main)
        listener.setCancelHandler { close(fd) }
        listener.setEventHandler { [weak frames] in
            frames?.renew()
            do {
                let file = try FileHandle(forReadingFrom: requestURL)
                defer { try? file.close() }
                guard let data = try file.read(upToCount: 8193), data.count <= 8192 else { return }
                guard let request = try? JSONDecoder().decode(Request.self, from: data),
                      request.sessionId == sessionId else { return }
                if request.version == 3, enableViewHierarchy {
                    try ViewHierarchyCapture.serve(session: sessionId, nonce: request.nonce, directory: directory, windows: windows())
                    return
                }
                if request.version == 2, enableComponentCapture {
                    try ComponentCapture.serve(session: sessionId, nonce: request.nonce, directory: directory, windows: windows())
                    return
                }
                guard request.version == 1, request.nonce != lastNonce else { return }
                lastNonce = request.nonce
                try capture()
            } catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError {
                return
            } catch { onError(error) }
        }
        listener.resume()
        do {
            if enablePreview {
                preview = try InspectorPreviewChannel(directory: directory, sessionId: sessionId, windows: windows, capture: capture)
            }
            try capture()
        } catch {
            stop()
            throw error
        }
    }

    public func stop() {
        listener.cancel()
        frames?.stop()
        preview?.stop()
        preview = nil
    }
    deinit { listener.cancel() }
}
#endif
