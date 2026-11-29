#if DEBUG && targetEnvironment(simulator) && os(iOS)
import Darwin
import UIKit

@MainActor enum ViewHierarchyCapture {
    static func serve(session: UUID, nonce: UUID, directory: URL, windows: [UIWindow]) throws {
        let slot = directory.appendingPathComponent("capture-" + nonce.uuidString)
        guard unlink(slot.appendingPathComponent("pending").path) == 0 else { return }
        let input = slot.appendingPathComponent("input.json")
        let handle = try FileHandle(forReadingFrom: input)
        defer {
            try? handle.close()
            try? FileManager.default.removeItem(at: input)
        }
        guard let bytes = try handle.read(upToCount: 8193), bytes.count <= 8192,
              let request = try? JSONDecoder().decode(Request.self, from: bytes),
              request.version == 3, request.sessionId == session, request.nonce == nonce else { return }

        let now = Date()
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        var reply = Reply(nonce: nonce, sessionId: session, bundleId: request.bundleId, buildId: request.buildId,
                          capturedAt: formatter.string(from: now))
        let pages = request.paged == true ? ViewHierarchyPages(slot: slot, nonce: nonce, expiresAt: request.expiresAt) : nil
        do {
            guard request.expiresAt >= now.timeIntervalSince1970, request.expiresAt <= now.timeIntervalSince1970 + 30,
                  request.bundleId == Bundle.main.bundleIdentifier,
                  try EvidenceManifest.load()?.build.id == request.buildId else {
                throw Failure("The view hierarchy ticket expired or the installed app changed.")
            }
            let active = windows.enumerated().filter { $0.element.windowScene?.activationState == .foregroundActive }
            let keyWindows = active.filter { $0.element.isKeyWindow }
            guard UIApplication.shared.applicationState == .active, keyWindows.count == 1,
                  let key = keyWindows.first?.element, let scene = key.windowScene else {
                throw Failure("A foreground scene with its key window is required.")
            }
            var capture = Traversal(includeTextures: request.includeTextures ?? true, pages: pages)
            for (index, window) in active where window.windowScene === scene {
                try capture.visit(window, index: index)
            }
            try pages?.seal()
            guard Date().timeIntervalSince1970 <= request.expiresAt,
                  UIApplication.shared.applicationState == .active, scene.activationState == .foregroundActive,
                  key.isKeyWindow, key.windowScene === scene,
                  try EvidenceManifest.load()?.build.id == request.buildId else {
                throw Failure("The foreground, installed build or capture ticket changed during traversal.")
            }
            reply.screen = OpenCodeInspector.Screen(key)
            if let pages {
                reply.pageDigests = pages.digests
                reply.pageCount = pages.digests.count
                reply.nodeCount = pages.nodeCount
            } else {
                reply.nodes = capture.nodes
            }
            reply.truncated = capture.omittedSubtrees > 0
            reply.omittedSubtrees = capture.omittedSubtrees
        } catch {
            pages?.removeFiles()
            reply.error = error.localizedDescription
        }

        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        var data = try encoder.encode(reply)
        if data.count > 4 * 1024 * 1024 {
            let failure = Reply(nonce: nonce, sessionId: session, bundleId: request.bundleId, buildId: request.buildId,
                                capturedAt: reply.capturedAt, error: "The encoded view hierarchy exceeds the capture limit.")
            data = try encoder.encode(failure)
        }
        guard FileManager.default.fileExists(atPath: slot.path) else { return }
        let output = slot.appendingPathComponent("reply.json")
        try data.write(to: output, options: .atomic)
        DispatchQueue.main.asyncAfter(deadline: .now() + 20) {
            guard FileManager.default.fileExists(atPath: slot.path) else { return }
            pages?.removeFiles()
            try? FileManager.default.removeItem(at: output)
            _ = rmdir(slot.path)
        }
    }
}

private extension ViewHierarchyCapture {
    struct Request: Decodable {
        let version: Int
        let sessionId, nonce: UUID
        let bundleId, buildId: String
        let expiresAt: Double
        let includeTextures: Bool?
        let paged: Bool?
    }

    struct Reply: Encodable {
        let version = 3
        let nonce, sessionId: UUID
        let bundleId, buildId, capturedAt: String
        var screen: OpenCodeInspector.Screen?
        var nodes: [Node]?
        var pageCount, nodeCount: Int?
        var pageDigests: [String]?
        var truncated: Bool?
        var omittedSubtrees: Int?
        var error: String?
    }

    struct Failure: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }

    struct Point: Encodable {
        let x, y: CGFloat
        init(_ point: CGPoint) { x = point.x; y = point.y }
    }

    struct Node: Encodable {
        let path: [Int]
        let instanceId: String
        let parentId: String?
        let className: String
        let identifier, label: String?
        let siblingIndex: Int
        let bounds: Box
        let quad: [Point]?
        let windowLevel: CGFloat?
        let zPosition: CGFloat
        let hidden, effectivelyHidden: Bool
        let alpha: CGFloat
        let clipsToBounds: Bool
        let texture: ViewHierarchyTextures.Texture
    }

    @MainActor struct Traversal {
        let includeTextures: Bool
        let pages: ViewHierarchyPages?
        var nodes: [Node] = []
        var omittedSubtrees = 0
        var textures = ViewHierarchyTextures()

        private struct Level {
            let view: UIView
            let children: [UIView]
            let id: String
            let hidden: Bool
            let excluded: String?
            var next = 0
        }

        mutating func visit(_ window: UIWindow, index: Int) throws {
            if pages == nil && nodes.count >= 512 { omittedSubtrees += 1; return }
            guard index <= 65_535 else { throw Failure("The window index exceeds the view scene path limit.") }
            var path = [index]
            var levels = [try record(window, in: window, path: path, parent: nil, ancestorHidden: false, excluded: nil)]
            while let last = levels.indices.last {
                let level = levels[last]
                if level.next == level.children.count {
                    guard level.children.elementsEqual(level.view.subviews, by: { $0 === $1 }) else {
                        throw Failure("The view hierarchy changed during capture.")
                    }
                    levels.removeLast()
                    path.removeLast()
                    continue
                }
                // A v3 host that did not request pages still expects the original inline bounds.
                if pages == nil && (nodes.count >= 512 || path.count >= 64) {
                    omittedSubtrees += level.children.count - level.next
                    levels.removeLast()
                    path.removeLast()
                    continue
                }
                guard path.count < ViewHierarchyPages.maxDepth else {
                    throw Failure("The view hierarchy exceeds 4,096 path components.")
                }
                let child = level.children[level.next]
                guard child.superview === level.view else { throw Failure("A view moved during capture.") }
                levels[last].next += 1
                path.append(level.next)
                levels.append(try record(child, in: window, path: path, parent: level.id,
                                         ancestorHidden: level.hidden, excluded: level.excluded))
            }
        }

        private mutating func record(_ view: UIView, in window: UIWindow, path: [Int], parent: String?,
                                     ancestorHidden: Bool, excluded: String?) throws -> Level {
            let bounds = view.bounds
            guard [bounds.origin.x, bounds.origin.y, bounds.width, bounds.height, view.alpha, view.layer.zPosition].allSatisfy(\.isFinite),
                  let siblingIndex = path.last else { throw Failure("A view supplied invalid layer geometry.") }
            let corners = [
                CGPoint(x: bounds.minX, y: bounds.minY), CGPoint(x: bounds.maxX, y: bounds.minY),
                CGPoint(x: bounds.maxX, y: bounds.maxY), CGPoint(x: bounds.minX, y: bounds.maxY),
            ].map { view.convert($0, to: window.screen.coordinateSpace) }
            let valid = corners.allSatisfy { $0.x.isFinite && $0.y.isFinite }
            let id = Metadata.of(view).id
            let hidden = ancestorHidden || view.isHidden || view.alpha <= 0
            let exclusion = excluded ?? ViewHierarchyTextures.exclusion(view)
            let className = NSStringFromClass(type(of: view))
            guard pages == nil || className.utf8.count <= 16_384 else {
                throw Failure("The runtime class name exceeds the 16 KiB view scene limit.")
            }
            let node = Node(path: path, instanceId: id, parentId: parent,
                              className: pages == nil ? bounded(className) ?? "" : className,
                              identifier: bounded(OpenCodeInspector.captureIdentifier(view)),
                              label: exclusion == "secureContent" ? nil : bounded(view.accessibilityLabel),
                              siblingIndex: siblingIndex, bounds: Box(bounds), quad: valid ? corners.map(Point.init) : nil,
                              windowLevel: (view as? UIWindow)?.windowLevel.rawValue, zPosition: view.layer.zPosition,
                              hidden: view.isHidden, effectivelyHidden: hidden, alpha: view.alpha, clipsToBounds: view.clipsToBounds,
                              texture: includeTextures ? textures.capture(view, scale: window.screen.scale, hidden: hidden, excluded: exclusion)
                                                       : .unavailable("notRequested"))
            if let pages { try pages.append(node) } else { nodes.append(node) }
            return Level(view: view, children: view.subviews, id: id, hidden: hidden, excluded: exclusion)
        }

        private func bounded(_ string: String?) -> String? {
            string.map { String(decoding: $0.utf8.prefix(256), as: UTF8.self) }
        }
    }
}
#endif
