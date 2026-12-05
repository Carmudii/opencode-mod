#if DEBUG && targetEnvironment(simulator) && os(iOS)
import UIKit
import ImageIO
import UniformTypeIdentifiers

@MainActor enum InspectionSample {
    struct Node: Encodable {
        let path: [Int]
        let instanceId, className: String
        let identifier, label: String?
        let parentId: String?
        let siblingIndex: Int
        let bounds: Box
        let quad: [Point]
        let clip: [Point]?
        let windowLevel: CGFloat?
        let zPosition, alpha: CGFloat
        let hidden, effectivelyHidden, clipsToBounds: Bool
    }

    struct Point: Encodable {
        let x, y: CGFloat
    }

    struct Sample {
        let image: CGImage
        let nodes: [Node]
        let screen: OpenCodeInspector.Screen
    }

    private struct MaskKey: Hashable {
        let width, height, radius: CGFloat
    }
    private static var masks: [MaskKey: [CGPoint]] = [:]
    private static var maskOrder: [MaskKey] = []

    // CALayer's continuous corner has no public parametric path. Render the same
    // mask in isolation, then retain the convex hull of fully covered pixel centers.
    private static func continuousClip(_ layer: CALayer, root: CALayer, misses: inout Int) -> [Point]? {
        let b = layer.bounds
        let key = MaskKey(width: b.width, height: b.height, radius: layer.cornerRadius)
        let outline: [CGPoint]
        if let cached = masks[key] {
            outline = cached
        } else {
            guard misses > 0 else { return nil }
            misses -= 1
            let scale = min(3, 768 / max(b.width, b.height))
            let width = Int(ceil(b.width * scale)), height = Int(ceil(b.height * scale))
            guard width >= 3, height >= 3,
                  let ctx = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width,
                                      space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue),
                  let pixels = ctx.data?.assumingMemoryBound(to: UInt8.self) else { return nil }
            let mask = CALayer()
            mask.bounds = CGRect(origin: .zero, size: b.size)
            mask.masksToBounds = true
            mask.cornerRadius = layer.cornerRadius
            mask.cornerCurve = layer.cornerCurve
            mask.maskedCorners = layer.maskedCorners
            let fill = CALayer()
            fill.frame = mask.bounds
            fill.backgroundColor = UIColor.white.cgColor
            mask.addSublayer(fill)
            ctx.translateBy(x: 0, y: CGFloat(height))
            ctx.scaleBy(x: scale, y: -scale)
            mask.render(in: ctx)

            var edges: [CGPoint] = []
            for y in 0..<height {
                let row = pixels.advanced(by: y * ctx.bytesPerRow)
                var left = 0, right = width - 1
                while left <= right && row[left] != 255 { left += 1 }
                while right >= left && row[right] != 255 { right -= 1 }
                guard left <= right else { continue }
                let mid = (CGFloat(y) + 0.5) / scale
                edges.append(CGPoint(x: (CGFloat(left) + 0.5) / scale, y: mid))
                if right != left { edges.append(CGPoint(x: (CGFloat(right) + 0.5) / scale, y: mid)) }
            }
            guard edges.count >= 3 else { return nil }
            edges.sort { $0.x == $1.x ? $0.y < $1.y : $0.x < $1.x }
            func turn(_ a: CGPoint, _ b: CGPoint, _ c: CGPoint) -> CGFloat {
                (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
            }
            func half(_ points: [CGPoint]) -> [CGPoint] {
                var hull: [CGPoint] = []
                for p in points {
                    while hull.count >= 2 && turn(hull[hull.count - 2], hull[hull.count - 1], p) <= 0 { hull.removeLast() }
                    hull.append(p)
                }
                hull.removeLast()
                return hull
            }
            var hull = half(edges) + half(edges.reversed())
            guard hull.count >= 3 else { return nil }
            while hull.count > 64 {
                var best = 0, least = CGFloat.infinity
                for i in hull.indices {
                    let a = hull[(i + hull.count - 1) % hull.count], c = hull[(i + 1) % hull.count]
                    let loss = abs(turn(a, hull[i], c)) / hypot(c.x - a.x, c.y - a.y)
                    if loss < least { best = i; least = loss }
                }
                hull.remove(at: best)
            }
            if maskOrder.count >= 64 { masks.removeValue(forKey: maskOrder.removeFirst()) }
            maskOrder.append(key)
            masks[key] = hull
            outline = hull
        }
        let projected = outline.map { local -> Point in
            let p = layer.convert(CGPoint(x: b.minX + local.x, y: b.minY + local.y), to: root)
            return Point(x: p.x, y: p.y)
        }
        return projected.allSatisfy { $0.x.isFinite && $0.y.isFinite } ? projected : nil
    }

    // A quarter-circle chord deviates by r * (1 - cos(halfAngle)). Bound that
    // error after all ancestor transforms. At most 16 vertices per rounded corner.
    private static func roundedClip(_ layer: CALayer, root: CALayer, misses: inout Int) -> [Point]? {
        let r = layer.cornerRadius, b = layer.bounds
        guard r.isFinite else { return nil }
        if layer.cornerCurve == .continuous { return continuousClip(layer, root: root, misses: &misses) }
        guard layer.cornerCurve == .circular, r <= min(b.width, b.height) / 2 else { return nil }
        let origin = layer.convert(.zero as CGPoint, to: root)
        let x = layer.convert(CGPoint(x: 1, y: 0), to: root)
        let y = layer.convert(CGPoint(x: 0, y: 1), to: root)
        let stretch = hypot(hypot(x.x - origin.x, x.y - origin.y), hypot(y.x - origin.x, y.y - origin.y))
        guard let steps = (1...15).first(where: { r * stretch * (1 - cos(.pi / (4 * CGFloat($0)))) <= 0.25 }) else { return nil }
        let centers = [CGPoint(x: b.maxX - r, y: b.minY + r), CGPoint(x: b.maxX - r, y: b.maxY - r),
                       CGPoint(x: b.minX + r, y: b.maxY - r), CGPoint(x: b.minX + r, y: b.minY + r)]
        var points: [Point] = []
        func append(_ point: CGPoint) {
            let p = layer.convert(point, to: root)
            if let last = points.last, hypot(last.x - p.x, last.y - p.y) < 1e-8 { return }
            points.append(Point(x: p.x, y: p.y))
        }
        for (i, center) in centers.enumerated() {
            for j in 0...steps {
                let angle = (CGFloat(i - 1) + CGFloat(j) / CGFloat(steps)) * .pi / 2
                append(CGPoint(x: center.x + r * cos(angle), y: center.y + r * sin(angle)))
            }
        }
        if let first = points.first, let last = points.last, hypot(first.x - last.x, first.y - last.y) < 1e-8 {
            points.removeLast()
        }
        return points.count >= 3 && points.allSatisfy { $0.x.isFinite && $0.y.isFinite } ? points : nil
    }

    static func capture(_ supplied: [UIWindow]) -> Sample? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .filter { $0.activationState == .foregroundActive }
        guard UIApplication.shared.applicationState == .active, scenes.count == 1,
              let scene = scenes.first else { return nil }
        let visibleWindows = scene.windows.filter { !$0.isHidden && $0.alpha > 0 }
        guard visibleWindows.count == 1, let window = visibleWindows.first, window.isKeyWindow,
              let index = supplied.firstIndex(where: { $0 === window }),
              window.bounds == window.screen.coordinateSpace.bounds,
              window.convert(window.bounds, to: window.screen.coordinateSpace) == window.bounds,
              let root = window.layer.presentation(), root.bounds == window.bounds,
              root.bounds.width > 0, root.bounds.height > 0, root.bounds.width <= 4096,
              root.bounds.height <= 4096 else { return nil }

        var nodes: [Node] = []
        var maskMisses = 2
        func visit(_ view: UIView, _ path: [Int], parent: CALayer?, parentId: String?, hiddenAncestor: Bool) -> Bool {
            guard nodes.count < 2048, path.count <= 64, ViewHierarchyTextures.exclusion(view) == nil,
                  let layer = view.layer.presentation(), parent == nil || layer.superlayer === parent,
                  layer.mask == nil, layer.zPosition.isFinite, CATransform3DIsIdentity(layer.sublayerTransform),
                  CATransform3DIsAffine(layer.transform) else { return false }
            let hidden = hiddenAncestor || layer.isHidden || layer.opacity <= 0
            let affine = CATransform3DGetAffineTransform(layer.transform)
            let determinant = affine.a * affine.d - affine.b * affine.c
            guard determinant.isFinite && determinant != 0 else { return false }
            let bounds = layer.bounds
            let corners = [CGPoint(x: bounds.minX, y: bounds.minY), CGPoint(x: bounds.maxX, y: bounds.minY),
                           CGPoint(x: bounds.maxX, y: bounds.maxY), CGPoint(x: bounds.minX, y: bounds.maxY)]
                .map { layer.convert($0, to: root) }
            guard [bounds.origin.x, bounds.origin.y, bounds.width, bounds.height].allSatisfy(\.isFinite),
                  corners.allSatisfy({ $0.x.isFinite && $0.y.isFinite }) else { return false }
            var clip: [Point]?
            if !hidden && layer.masksToBounds && layer.cornerRadius > 0 && !bounds.isEmpty {
                // iOS 18.6 render(in:) rounds unselected corners that the compositor leaves square.
                let all: CACornerMask = [.layerMinXMinYCorner, .layerMaxXMinYCorner, .layerMinXMaxYCorner, .layerMaxXMaxYCorner]
                guard layer.maskedCorners.isSuperset(of: all) else { return false }
                guard let projected = roundedClip(layer, root: root, misses: &maskMisses) else { return false }
                clip = projected
            }
            let instanceId = Metadata.of(view).id
            let id = OpenCodeInspector.captureIdentifier(view)
            let label = view.accessibilityLabel
            guard (id?.utf8.count ?? 0) <= 512, (label?.utf8.count ?? 0) <= 512 else { return false }
            nodes.append(Node(path: path, instanceId: instanceId, className: NSStringFromClass(type(of: view)),
                              identifier: id, label: label, parentId: parentId, siblingIndex: path.last!,
                              bounds: Box(bounds), quad: corners.map { Point(x: $0.x, y: $0.y) }, clip: clip,
                              windowLevel: (view as? UIWindow)?.windowLevel.rawValue,
                              zPosition: layer.zPosition, alpha: CGFloat(layer.opacity), hidden: layer.isHidden,
                              effectivelyHidden: hidden, clipsToBounds: layer.masksToBounds))
            let children = view.subviews
            guard children.count <= 2048 - nodes.count else { return false }
            if children.count > 1 && !hidden {
                var indices = [ObjectIdentifier: Int]()
                for (i, child) in children.enumerated() {
                    guard indices.updateValue(i, forKey: ObjectIdentifier(child.layer)) == nil else { return false }
                }
                var lastIndex = [CGFloat: Int]()
                var matches = 0
                for sublayer in layer.sublayers ?? [] {
                    guard let i = indices[ObjectIdentifier(sublayer.model())] else { continue }
                    let z = sublayer.zPosition
                    guard z.isFinite, lastIndex[z].map({ $0 < i }) ?? true else { return false }
                    lastIndex[z] = i
                    matches += 1
                }
                guard matches == children.count else { return false }
            }
            for (i, child) in children.enumerated() {
                guard visit(child, path + [i], parent: layer, parentId: instanceId, hiddenAncestor: hidden) else { return false }
            }
            return true
        }
        guard visit(window, [index], parent: nil, parentId: nil, hiddenAncestor: false), !nodes.isEmpty else { return nil }
        // Reject renderer-backed non-UIView sublayers too, before rasterizing the window.
        var budget = 4096
        guard ViewHierarchyTextures.renderable(root, budget: &budget) else { return nil }
        let format = UIGraphicsImageRendererFormat()
        format.scale = min(1, 960 / max(root.bounds.width, root.bounds.height))
        format.opaque = true
        format.preferredRange = .standard
        let image = UIGraphicsImageRenderer(size: root.bounds.size, format: format).image { output in
            root.render(in: output.cgContext)
        }
        guard let cg = image.cgImage else { return nil }
        return Sample(image: cg, nodes: nodes, screen: .init(window))
    }
}

// Only the final rename shares a lock with invalidation. Compression, encoding and writing
// the temporary file never hold it, and a completed obsolete encode cannot resurrect a frame.
private final class FrameOutput: @unchecked Sendable {
    let url: URL
    private let lock = NSLock()
    private var generation: UInt64 = 0
    init(_ directory: URL) { url = directory.appendingPathComponent("inspection-latest.json") }
    func invalidate() -> UInt64 {
        lock.lock()
        defer { lock.unlock() }
        generation &+= 1
        _ = unlink(url.path)
        return generation
    }
    func publish(_ data: Data, generation expected: UInt64, until deadline: Date) throws {
        let tmp = url.deletingLastPathComponent().appendingPathComponent(".inspection-" + UUID().uuidString)
        defer { _ = unlink(tmp.path) }
        try data.write(to: tmp)
        lock.lock()
        defer { lock.unlock() }
        if generation == expected && Date() < deadline { _ = rename(tmp.path, url.path) }
    }
}

@MainActor final class InspectorFrameProducer: NSObject {
    struct Lease: Decodable {
        let version: Int
        let sessionId: UUID
        let bundleId, buildId: String
        let expiresAt: Double
    }
    struct Packet: Encodable {
        let version = 1
        let sequence: UInt64
        let bundleId, buildId: String
        let runtimeSessionId: UUID
        let capturedAt: String
        let screen: OpenCodeInspector.Screen
        let pixelWidth, pixelHeight: Int
        let image: String
        let nodes: [InspectionSample.Node]
    }
    private final class Target: NSObject {
        weak var owner: InspectorFrameProducer?
        @MainActor @objc func tick() { owner?.tick() }
    }
    private let target = Target()
    private let session: UUID
    private let rate: InspectorRefresh.FrameRate
    private let leaseURL: URL
    private let output: FrameOutput
    private let windows: @MainActor () -> [UIWindow]
    private let writer = DispatchQueue(label: "OpenCodeInspector.frame", qos: .userInitiated)
    private let formatter = ISO8601DateFormatter()
    private var lease: Lease?
    private var link: CADisplayLink?
    private var generation: UInt64 = 0
    private var sequence: UInt64 = 0
    private var busy = false
    private var possiblyPublished = false
    private var previous: (ObjectIdentifier, UIInterfaceOrientation)?
    private var leaseBytes: Data?

    init(directory: URL, session: UUID, rate: InspectorRefresh.FrameRate, windows: @escaping @MainActor () -> [UIWindow]) {
        leaseURL = directory.appendingPathComponent("inspection-lease.json")
        output = FrameOutput(directory)
        self.session = session
        self.rate = rate
        self.windows = windows
        super.init()
        generation = output.invalidate()
        target.owner = self
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        for name in [UIApplication.willResignActiveNotification, UIScene.willDeactivateNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(stop), name: name, object: nil)
        }
    }

    func renew() {
        guard let file = try? FileHandle(forReadingFrom: leaseURL) else { if lease != nil { stop() }; return }
        defer { try? file.close() }
        guard let bytes = try? file.read(upToCount: 4097), bytes != leaseBytes else { return }
        leaseBytes = bytes
        let now = Date().timeIntervalSince1970
        guard bytes.count <= 4096, let next = try? JSONDecoder().decode(Lease.self, from: bytes),
              next.version == 1, next.sessionId == session, next.bundleId == Bundle.main.bundleIdentifier,
              next.buildId == (try? EvidenceManifest.load()?.build.id),
              next.expiresAt > now, next.expiresAt <= now + 5, UIApplication.shared.applicationState == .active
        else { stop(); return }
        lease = next
        guard link == nil else { return }
        let display = CADisplayLink(target: target, selector: #selector(Target.tick))
        display.preferredFramesPerSecond = rate.rawValue
        display.add(to: .main, forMode: .common)
        link = display
    }

    private func withdraw() {
        if possiblyPublished { generation = output.invalidate(); possiblyPublished = false }
        previous = nil
    }
    @objc func stop() {
        link?.invalidate()
        link = nil
        lease = nil
        withdraw()
    }
    deinit { link?.invalidate(); _ = output.invalidate() }

    private func tick() {
        guard let lease, Date().timeIntervalSince1970 < lease.expiresAt else { stop(); return }
        let current = windows()
        guard let window = current.first(where: { $0.isKeyWindow }), let scene = window.windowScene,
              scene.activationState == .foregroundActive, scene.interfaceOrientation != .unknown else { withdraw(); return }
        let identity = (ObjectIdentifier(window), scene.interfaceOrientation)
        if let previous, previous != identity { withdraw() }
        previous = identity
        guard !busy else { return }
        let capturedAt = formatter.string(from: Date())
        guard let sample = InspectionSample.capture(current) else { withdraw(); return }
        busy = true
        possiblyPublished = true
        sequence += 1
        let index = sequence, stamp = generation, session = self.session, output = self.output
        writer.async { [weak self] in
            var published = false
            defer {
                let success = published
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    self.busy = false
                    if !success && self.generation == stamp { self.withdraw() }
                }
            }
            let data = NSMutableData()
            guard let dest = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { return }
            CGImageDestinationAddImage(dest, sample.image, [kCGImageDestinationLossyCompressionQuality: 0.78] as CFDictionary)
            guard CGImageDestinationFinalize(dest), data.length <= 2_000_000 else { return }
            let packet = Packet(sequence: index, bundleId: lease.bundleId, buildId: lease.buildId, runtimeSessionId: session,
                                capturedAt: capturedAt, screen: sample.screen, pixelWidth: sample.image.width,
                                pixelHeight: sample.image.height, image: "data:image/jpeg;base64," + (data as Data).base64EncodedString(),
                                nodes: sample.nodes)
            guard let bytes = try? JSONEncoder().encode(packet), bytes.count <= 4 * 1024 * 1024 else { return }
            do {
                try output.publish(bytes, generation: stamp, until: Date(timeIntervalSince1970: lease.expiresAt))
                published = true
            } catch { return }
        }
    }
}
#endif
