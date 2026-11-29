#if DEBUG && targetEnvironment(simulator) && os(iOS)
import UIKit
import Darwin

@MainActor enum ComponentCapture {
    struct Request: Decodable {
        let version: Int
        let sessionId, nonce: UUID
        let identifier, bundleId, buildId: String
        let expiresAt: Double
    }
    private struct Reply: Encodable {
        let nonce, sessionId: UUID
        let bundleId, buildId, identifier, capturedAt: String
        let image, error: String?
    }
    static func serve(session: UUID, nonce: UUID, directory: URL, windows: [UIWindow]) throws {
        let slot = directory.appendingPathComponent("capture-" + nonce.uuidString)
        // The host creates this single-use ticket and removes the slot on cancellation.
        guard unlink(slot.appendingPathComponent("pending").path) == 0 else { return }
        let input = try FileHandle(forReadingFrom: slot.appendingPathComponent("input.json"))
        defer { try? input.close() }
        guard let data = try input.read(upToCount: 8193), data.count <= 8192,
              let request = try? JSONDecoder().decode(Request.self, from: data),
              request.nonce == nonce, request.sessionId == session, request.version == 2 else { return }
        let output = slot.appendingPathComponent("reply.json")
        defer { try? FileManager.default.removeItem(at: slot.appendingPathComponent("input.json")) }
        let now = Date()
        let format = ISO8601DateFormatter()
        format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        var image: String?
        var errorMessage: String?
        do {
            guard request.expiresAt >= now.timeIntervalSince1970,
                  request.expiresAt <= now.timeIntervalSince1970 + 30,
                  request.bundleId == Bundle.main.bundleIdentifier,
                  let manifest = try EvidenceManifest.load(), manifest.build.id == request.buildId else {
                throw Failure("The capture ticket expired or the installed build changed.")
            }
            image = try render(request.identifier, windows: windows, manifest: manifest)
        } catch { errorMessage = error.localizedDescription }
        let reply = Reply(nonce: request.nonce, sessionId: request.sessionId, bundleId: request.bundleId,
                          buildId: request.buildId, identifier: request.identifier, capturedAt: format.string(from: now),
                          image: image, error: errorMessage)
        try JSONEncoder().encode(reply).write(to: output, options: .atomic)
        DispatchQueue.main.asyncAfter(deadline: .now() + 20) {
            try? FileManager.default.removeItem(at: output)
            _ = rmdir(slot.path)
        }
    }

    private struct Failure: LocalizedError {
        let errorDescription: String?
        init(_ reason: String) { errorDescription = reason }
    }

    private static func render(_ identifier: String, windows: [UIWindow], manifest: EvidenceManifest) throws -> String {
        guard UIApplication.shared.applicationState == .active else { throw Failure("The application is not active.") }
        var matches: [UIView] = []
        var previewActive = InspectorPreviewChannel.active
        func visit(_ view: UIView) {
            if Metadata.of(view).localPreviewCount > 0 || view.constraints.contains(where: { Metadata.of($0).localPreviewCount > 0 }) {
                previewActive = true
            }
            if OpenCodeInspector.captureIdentifier(view) == identifier,
               !manifest.bindings(Metadata.of(view)).isEmpty { matches.append(view) }
            view.subviews.forEach(visit)
        }
        for window in windows where window.windowScene?.activationState == .foregroundActive {
            window.layoutIfNeeded()
            visit(window)
        }
        guard !previewActive else { throw Failure("Restore all active previews before capturing evidence.") }
        guard matches.count == 1, let target = matches.first, let window = target.window,
              window.isKeyWindow, window.windowScene?.activationState == .foregroundActive else {
            throw Failure("A unique registered component in the foreground key window is required.")
        }
        var rect = target.convert(target.bounds, to: window).intersection(window.bounds)
        var ancestor: UIView? = target
        while let view = ancestor {
            guard !view.isHidden, view.alpha > 0 else { throw Failure("The component is hidden.") }
            if view.clipsToBounds { rect = rect.intersection(view.convert(view.bounds, to: window)) }
            ancestor = view.superview
        }
        guard !rect.isNull, rect.width.isFinite, rect.height.isFinite, rect.width > 0, rect.height > 0 else {
            throw Failure("The selected component is outside the window.")
        }
        let format = UIGraphicsImageRendererFormat()
        format.scale = min(window.screen.scale, 480 / max(rect.width, rect.height))
        format.preferredRange = .standard
        var drawn = false
        let bytes = UIGraphicsImageRenderer(size: rect.size, format: format).pngData { context in
            context.cgContext.translateBy(x: -rect.minX, y: -rect.minY)
            drawn = window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        guard drawn, !bytes.isEmpty, bytes.count <= (1048576 - 22) / 4 * 3 else { throw Failure("Component PNG is unavailable or too large.") }
        return "data:image/png;base64," + bytes.base64EncodedString()
    }
}
#endif
