#if DEBUG && targetEnvironment(simulator) && os(iOS)
import CryptoKit
import Foundation

/// Pages are sealed by their digest in the ticket receipt after the complete main-actor traversal.
final class ViewHierarchyPages {
    static let maxNodes = 65_536
    static let maxDepth = 4_096
    private static let pageBytes = 2 * 1_024 * 1_024
    private static let totalBytes = 64 * 1_024 * 1_024
    private let slot: URL
    private let nonce: UUID
    private let expiresAt: TimeInterval
    private let encoder = JSONEncoder()
    private var page = Data()
    private var pageNodes = 0
    private var writtenBytes = 0
    private(set) var digests: [String] = []
    private(set) var nodeCount = 0

    init(slot: URL, nonce: UUID, expiresAt: TimeInterval) {
        self.slot = slot
        self.nonce = nonce
        self.expiresAt = expiresAt
        encoder.outputFormatting = [.withoutEscapingSlashes]
    }

    func append<T: Encodable>(_ node: T) throws {
        guard nodeCount < Self.maxNodes else { throw Failure("The view hierarchy exceeds 65,536 nodes.") }
        let bytes = try encoder.encode(node)
        if pageNodes > 0 && (pageNodes == 128 || page.count + bytes.count + 3 > Self.pageBytes) {
            try seal()
        }
        if pageNodes == 0 {
            page = Data("{\"nonce\":\"\(nonce.uuidString)\",\"index\":\(digests.count),\"nodes\":[".utf8)
        } else {
            page.append(44)
        }
        guard page.count + bytes.count + 2 <= Self.pageBytes else {
            throw Failure("One view exceeds the 2 MiB scene page limit.")
        }
        page.append(bytes)
        pageNodes += 1
        nodeCount += 1
    }

    func seal() throws {
        guard pageNodes > 0 else { return }
        guard Date().timeIntervalSince1970 <= expiresAt else { throw Failure("The view hierarchy ticket expired.") }
        page.append(contentsOf: [93, 125])
        guard digests.count < 1024, writtenBytes + page.count <= Self.totalBytes else {
            throw Failure("The view hierarchy exceeds its 64 MiB or 1,024-page capture limit.")
        }
        let url = slot.appendingPathComponent("nodes-\(digests.count).json")
        // Readers open these unique files only after the atomic receipt seals their digests.
        try page.write(to: url, options: .withoutOverwriting)
        digests.append(SHA256.hash(data: page).map { String(format: "%02x", $0) }.joined())
        writtenBytes += page.count
        page.removeAll(keepingCapacity: false)
        pageNodes = 0
    }

    func removeFiles() {
        for index in digests.indices {
            try? FileManager.default.removeItem(at: slot.appendingPathComponent("nodes-\(index).json"))
        }
    }

    private struct Failure: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }
}
#endif
