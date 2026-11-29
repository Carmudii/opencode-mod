// Run on the host with the instrumented checkout fixture in the foreground:
// swift test-view-hierarchy.swift APP_DATA_CONTAINER [--limit | --disabled | --background]
import CoreGraphics
import CryptoKit
import Foundation
import ImageIO

struct Failure: Error, CustomStringConvertible { let description: String }
func check(_ condition: Bool, _ message: String) throws {
    if !condition { throw Failure(description: message) }
}
struct Export: Decodable {
    struct Stamp: Decodable { let sessionId: UUID; let viewHierarchy: Bool? }
    struct Build: Decodable { let id: String }
    let bundleId: String
    let refresh: Stamp
    let build: Build
}
struct Point: Decodable, Equatable { let x, y: Double }
struct Rect: Decodable, Equatable { let x, y, width, height: Double }
struct Texture: Decodable {
    let kind: String
    let image, reason: String?
    let pixelWidth, pixelHeight: Int?
}
struct Layer: Decodable {
    let path: [Int]
    let instanceId: String
    let parentId, identifier, label: String?
    let className: String
    let siblingIndex: Int
    let bounds: Rect
    let quad: [Point]?
    let zPosition, alpha: Double
    let hidden, effectivelyHidden, clipsToBounds: Bool
    let texture: Texture
}
struct Reply: Decodable {
    struct Screen: Decodable { let width, height: Double }
    let version: Int
    let nonce, sessionId: UUID
    let bundleId, buildId, capturedAt: String
    var nodes: [Layer]?
    let pageCount, nodeCount: Int?
    let pageDigests: [String]?
    let screen: Screen?
    let truncated: Bool?
    let omittedSubtrees: Int?
    let error: String?
}

func capture(_ directory: URL, _ initial: Export, textures: Bool = true, build: String? = nil,
             expiry: TimeInterval = 10, wait: TimeInterval = 10) throws -> Reply? {
    let fm = FileManager.default
    let nonce = UUID()
    let slot = directory.appendingPathComponent("capture-" + nonce.uuidString)
    try fm.createDirectory(at: slot, withIntermediateDirectories: false)
    defer { try? fm.removeItem(at: slot) }
    let trigger: [String: Any] = ["version": 3, "sessionId": initial.refresh.sessionId.uuidString, "nonce": nonce.uuidString]
    var request = trigger
    request["bundleId"] = initial.bundleId
    request["buildId"] = build ?? initial.build.id
    request["expiresAt"] = Date().timeIntervalSince1970 + expiry
    request["includeTextures"] = textures
    request["paged"] = true
    try JSONSerialization.data(withJSONObject: request).write(to: slot.appendingPathComponent("input.json"), options: .atomic)
    try Data().write(to: slot.appendingPathComponent("pending"))
    try JSONSerialization.data(withJSONObject: trigger).write(to: directory.appendingPathComponent("request.json"), options: .atomic)
    let deadline = Date().addingTimeInterval(wait)
    let file = slot.appendingPathComponent("reply.json")
    while Date() < deadline {
        if fm.fileExists(atPath: file.path) {
            let data = try Data(contentsOf: file)
            try check(data.count <= 4 * 1024 * 1024, "reply exceeded byte budget")
            var reply = try JSONDecoder().decode(Reply.self, from: data)
            try check(reply.version == 3 && reply.nonce == nonce && reply.sessionId == initial.refresh.sessionId &&
                      reply.bundleId == initial.bundleId && reply.buildId == (build ?? initial.build.id) &&
                      !reply.capturedAt.isEmpty, "receipt identity")
            if let count = reply.pageCount, let hashes = reply.pageDigests {
                struct Page: Decodable { let nonce: UUID; let index: Int; let nodes: [Layer] }
                try check((1...1024).contains(count) && hashes.count == count && reply.nodes == nil, "page manifest")
                var nodes = [Layer]()
                for index in 0..<count {
                    let data = try Data(contentsOf: slot.appendingPathComponent("nodes-\(index).json"))
                    let hash = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
                    let page = try JSONDecoder().decode(Page.self, from: data)
                    try check(hash == hashes[index] && data.count <= 2 * 1024 * 1024 &&
                              page.nonce == nonce && page.index == index && (1...128).contains(page.nodes.count),
                              "immutable page identity or bounds")
                    nodes.append(contentsOf: page.nodes)
                }
                try check(nodes.count == reply.nodeCount, "capture completeness")
                reply.nodes = nodes
            }
            return reply
        }
        Thread.sleep(forTimeInterval: 0.05)
    }
    return nil
}

func pixels(_ texture: Texture) throws -> [UInt8] {
    let prefix = "data:image/png;base64,"
    guard texture.kind == "isolated", let url = texture.image, url.hasPrefix(prefix),
          let data = Data(base64Encoded: String(url.dropFirst(prefix.count))),
          let source = CGImageSourceCreateWithData(data as CFData, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { throw Failure(description: "missing real PNG") }
    try check(image.width == texture.pixelWidth && image.height == texture.pixelHeight &&
              (1...256).contains(image.width) && (1...256).contains(image.height), "PNG dimensions")
    var bytes = [UInt8](repeating: 0, count: image.width * image.height * 4)
    try bytes.withUnsafeMutableBytes { buffer in
        let info = CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue
        guard let context = CGContext(data: buffer.baseAddress, width: image.width, height: image.height, bitsPerComponent: 8,
                                      bytesPerRow: image.width * 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: info) else {
            throw Failure(description: "PNG pixel buffer")
        }
        context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
    }
    return bytes
}

func hasColor(_ pixels: [UInt8], _ rgb: (UInt8, UInt8, UInt8)) -> Bool {
    stride(from: 0, to: pixels.count, by: 4).contains { index in
        pixels[index] == rgb.0 && pixels[index + 1] == rgb.1 && pixels[index + 2] == rgb.2 && pixels[index + 3] == 255
    }
}

func verify(_ dir: URL, _ initial: Export, mode: String?) throws {
    if mode == "--disabled" {
        try check(initial.refresh.viewHierarchy != true, "capture opt-in was expected to be disabled")
        let result = try capture(dir, initial, wait: 0.5)
        try check(result == nil, "disabled listener answered")
        print("Verified disabled native listener.")
        return
    }
    try check(initial.refresh.viewHierarchy == true, "hierarchy capture capability missing")
    if mode == "--background" {
        let result = try capture(dir, initial, wait: 0.7)
        try check(result?.nodes == nil && result?.screen == nil, "background app returned geometry")
        print("Verified the background application returned no scene.")
        return
    }
    guard let reply = try capture(dir, initial), let nodes = reply.nodes, let screen = reply.screen else {
        throw Failure(description: "native geometry missing")
    }
    try check(reply.error == nil && !nodes.isEmpty && screen.width > 0 && screen.height > 0, "scene and screen")
    if mode == "--limit" {
        print("Observed \(nodes.count) views, maximum path depth \(nodes.map { $0.path.count }.max() ?? 0), \(reply.omittedSubtrees ?? -1) omitted subtrees.")
        try check(reply.truncated == false && reply.omittedSubtrees == 0 && nodes.count > 6144,
                  "The complete 6,144-leaf scene was cut off.")
        struct Graph: Decodable {
            struct View: Decodable { let instanceId, className: String; let path: [Int] }
            let nodes: [View]
        }
        let graph = try JSONDecoder().decode(Graph.self, from: Data(contentsOf: dir.appendingPathComponent("v1.json")))
        try check(graph.nodes.count == nodes.count && zip(graph.nodes, nodes).allSatisfy { original, captured in
            original.instanceId == captured.instanceId && original.path == captured.path && original.className == captured.className
        }, "Native instance, path, complete runtime class or traversal order differs from the UIKit export.")
        let ids = Dictionary(uniqueKeysWithValues: nodes.compactMap { node in node.identifier.map { ($0, node) } }.filter { $0.0.hasPrefix("scene.") })
        try check((0..<6144).allSatisfy { (index: Int) in ids["scene.bulk.\(index)"]?.siblingIndex == index }, "wide sibling coverage")
        try check((0..<96).allSatisfy { ids["scene.deep.\($0)"] != nil } &&
                  (ids["scene.deep.95"]?.path.count ?? 0) > 96, "deep branch")
        guard let empty = ids["scene.late.empty"], let hidden = ids["scene.late.hidden"],
              let back = ids["scene.late.back"], let front = ids["scene.late.front"] else {
            throw Failure(description: "late hidden, zero-size or occluded view missing")
        }
        try check(hidden.hidden && empty.effectivelyHidden && !empty.hidden && empty.bounds.width == 0 &&
                  empty.bounds.height == 0 && empty.parentId == hidden.instanceId, "hidden tree with zero bounds")
        try check(back.quad == front.quad && back.quad?.count == 4 && back.siblingIndex < front.siblingIndex &&
                  front.texture.reason == "textureBudget", "occluded nodes should survive the exhausted texture budget")
        let byID = Dictionary(uniqueKeysWithValues: nodes.map { ($0.instanceId, $0) })
        for node in nodes {
            if let parent = node.parentId {
                try check(byID[parent]?.path == Array(node.path.dropLast()) && node.siblingIndex == node.path.last,
                          "cross-page ancestry or sibling order")
            }
        }
        print("Verified the complete native scene across \(reply.pageCount ?? 0) immutable pages.")
        return
    }
    try check(reply.truncated == false && reply.omittedSubtrees == 0, "unexpected truncation")
    try check(Set(nodes.map(\.instanceId)).count == nodes.count && Set(nodes.map(\.path)).count == nodes.count,
              "duplicate native identity")
    func target(_ id: String) throws -> Layer {
        let matches = nodes.filter { $0.identifier == id }
        guard matches.count == 1, let match = matches.first else { throw Failure(description: "expected a single " + id) }
        return match
    }
    let parent = try target("scene.parent"), back = try target("scene.back"), front = try target("scene.front")
    let rotated = try target("scene.rotated"), hidden = try target("scene.hidden"), child = try target("scene.hidden.child")
    let metal = try target("scene.metal")
    try check(parent.clipsToBounds && back.parentId == parent.instanceId && back.path == parent.path + [back.siblingIndex] &&
              front.siblingIndex > back.siblingIndex && front.zPosition == 2 && back.zPosition == 0, "native layer order")
    try check(back.quad == front.quad && back.alpha == 1 && !back.effectivelyHidden && back.label == "Covered swatch",
              "occluded sibling geometry and label")
    try check(hidden.hidden && hidden.effectivelyHidden && !child.hidden && child.effectivelyHidden &&
              child.texture.reason == "hidden", "inherited hidden state")
    try check(metal.texture.kind == "unavailable" && metal.texture.reason == "unsupportedRenderer", "unsupported Metal surface")
    guard let origin = parent.quad?.first, let quad = rotated.quad, quad.count == 4 else {
        throw Failure(description: "missing measured corners")
    }
    try check(rotated.bounds.width == 48 && rotated.bounds.height == 24, "untransformed bounds")
    let angle = Double.pi / 6
    for (point, corner) in zip(quad, [(-24.0,-12.0),(24.0,-12.0),(24.0,12.0),(-24.0,12.0)]) {
        let x = origin.x + 124 + corner.0 * cos(angle) - corner.1 * sin(angle)
        let y = origin.y + 96 + corner.0 * sin(angle) + corner.1 * cos(angle)
        try check(abs(point.x-x) < 0.02 && abs(point.y-y) < 0.02, "rotated corner")
    }
    let covered = try pixels(back.texture), cover = try pixels(front.texture), backing = try pixels(parent.texture)
    try check(hasColor(covered, (255,0,0)) && hasColor(covered, (255,255,0)) && !hasColor(covered, (0,0,255)), "occluded artwork")
    try check(hasColor(cover, (0,0,255)) && !hasColor(cover, (255,0,0)), "front surface")
    try check(hasColor(backing, (0,255,0)) && !hasColor(backing, (0,0,255)), "isolated parent surface")
    guard let again = try capture(dir, initial, textures: false)?.nodes else { throw Failure(description: "metadata capture missing") }
    try check(again.allSatisfy { $0.texture.reason == "notRequested" && $0.texture.image == nil }, "metadata-only transport")
    for original in [parent, back, front, rotated, hidden, child] {
        let after = again.first { $0.instanceId == original.instanceId }
        try check(after?.path == original.path && after?.quad == original.quad && after?.hidden == original.hidden &&
                  after?.alpha == original.alpha && after?.zPosition == original.zPosition, "capture changed live view state")
    }
    for invalid in [try capture(dir, initial, build: "wrong-build"), try capture(dir, initial, expiry: -1)] {
        try check(invalid?.error != nil && invalid?.nodes == nil && invalid?.screen == nil, "invalid ticket returned scene")
    }
    print("Verified foreground session and build, stable native identity, transformed corners, clipping, hidden/occluded views, isolated PNG pixels, Metal fallback, metadata-only capture, stale tickets and unchanged app state.")
}

do {
    guard CommandLine.arguments.count >= 2 else { throw Failure(description: "Supply the fixture's app data container.") }
    let directory = URL(fileURLWithPath: CommandLine.arguments[1]).appendingPathComponent("Library/Caches/OpenCodeInspector")
    let initial = try JSONDecoder().decode(Export.self, from: Data(contentsOf: directory.appendingPathComponent("v1.json")))
    try verify(directory, initial, mode: CommandLine.arguments.dropFirst(2).first)
} catch {
    FileHandle.standardError.write(Data((String(describing: error) + "\n").utf8))
    exit(1)
}
