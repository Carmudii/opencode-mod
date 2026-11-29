#if DEBUG && targetEnvironment(simulator) && os(iOS)
import UIKit
import Darwin

/// One explicitly enabled listener per app process. All UIKit access and rollback run on main.
@MainActor final class InspectorPreviewChannel {
    private static weak var current: InspectorPreviewChannel?
    static var enabled: Bool { current != nil }
    private static var activeSession: UUID?
    static var active: Bool { activeSession != nil }

    private enum Value: Decodable {
        case number(Double), flag(Bool)
        init(from decoder: Decoder) throws {
            let container = try decoder.singleValueContainer()
            if let flag = try? container.decode(Bool.self) { self = .flag(flag) }
            else { self = .number(try container.decode(Double.self)) }
        }
    }
    private struct Command: Decodable {
        let action: String
        let targetId, editId: UUID?
        let field: String?
        let value: Value?
        let leaseSeconds: Int?
    }
    private struct Request: Decodable {
        let version: Int
        let sessionId, buildId, nonce: UUID
        let owner: String
        let expiresAt: Double
        let command: Command
    }
    private struct Reply: Encodable {
        let nonce, sessionId, buildId: UUID
        let owner: String
        let previewActive: Bool
        let editId: UUID?
        let error: String?
    }
    private struct Edit {
        let id: UUID
        let deadline: DispatchTime
        let restore: @MainActor () -> Void
    }
    private struct Failure: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }

    private let directory: URL
    private let sessionId: UUID
    private let buildId: UUID
    private let windows: @MainActor () -> [UIWindow]
    private let capture: @MainActor () throws -> Void
    private let listener: DispatchSourceFileSystemObject
    private let timer: DispatchSourceTimer
    private var edits: [Edit] = []
    private var owner: String?
    private var seen: [UUID: Double] = [:]

    init(directory: URL, sessionId: UUID, windows: @escaping @MainActor () -> [UIWindow],
         capture: @escaping @MainActor () throws -> Void) throws {
        guard Self.current == nil && !Self.active else { throw Failure("A preview listener is already active") }
        guard let manifest = try EvidenceManifest.load(), let id = UUID(uuidString: manifest.build.id) else {
            throw Failure("Runtime preview requires a packaged inspector build ID")
        }
        let fd = open(directory.path, O_EVTONLY)
        guard fd >= 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        self.directory = directory
        self.sessionId = sessionId
        self.buildId = id
        self.windows = windows
        self.capture = capture
        listener = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd, eventMask: .write, queue: .main)
        timer = DispatchSource.makeTimerSource(queue: .main)
        listener.setCancelHandler { close(fd) }
        listener.setEventHandler { [weak self] in self?.receive() }
        timer.setEventHandler { [weak self] in
            guard let self, self.edits.contains(where: { $0.deadline <= .now() }) else { return }
            self.restoreAll()
            try? self.capture()
        }
        Self.current = self
        listener.resume()
        timer.resume()
    }

    func stop() {
        listener.cancel()
        timer.cancel()
        guard Self.current === self else { return }
        restoreAll()
        Self.current = nil
        try? capture()
    }

    deinit {
        listener.cancel()
        timer.cancel()
        let pending = edits
        let publish = capture
        let releasedSession = sessionId
        Task { @MainActor in
            for edit in pending.reversed() { edit.restore() }
            if Self.activeSession == releasedSession { Self.activeSession = nil }
            if !pending.isEmpty { try? publish() }
        }
    }

    private func restoreAll() {
        for edit in edits.reversed() { edit.restore() }
        edits.removeAll()
        if Self.activeSession == sessionId { Self.activeSession = nil }
        owner = nil
        timer.schedule(deadline: .distantFuture)
    }

    private func receive() {
        guard Self.current === self else { return }
        let fd = open(directory.appendingPathComponent("preview-request.json").path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard fd >= 0 else { return }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? file.close() }
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_size <= 4096 else { return }
        guard let bytes = try? file.read(upToCount: 4097), bytes.count <= 4096,
              let request = try? JSONDecoder().decode(Request.self, from: bytes),
              request.version == 1, request.sessionId == sessionId, request.buildId == buildId,
              !request.owner.isEmpty, request.owner.utf8.count <= 256 else { return }
        let now = Date().timeIntervalSince1970 * 1000
        seen = seen.filter { $0.value >= now }
        guard request.expiresAt >= now, request.expiresAt <= now + 15000,
              seen[request.nonce] == nil, seen.count < 256 else { return }
        seen[request.nonce] = request.expiresAt
        var failure: String?
        do {
            if let owner, owner != request.owner { throw Failure("Another session owns the active preview") }
            switch request.command.action {
            case "apply":
                let lease = request.command.leaseSeconds ?? 45
                guard (1...60).contains(lease), edits.count < 32 else { throw Failure("Invalid preview lease or edit limit") }
                Self.activeSession = sessionId
                let restore = try apply(request.command)
                edits.append(Edit(id: request.nonce, deadline: .now() + .seconds(lease), restore: restore))
                owner = request.owner
            case "undo":
                guard let last = edits.last, last.id == request.command.editId else { throw Failure("Undo requires the most recent edit ID") }
                last.restore()
                edits.removeLast()
            case "reset": restoreAll()
            default: throw Failure("Unknown preview action")
            }
            if edits.isEmpty { owner = nil; Self.activeSession = nil }
            timer.schedule(deadline: edits.map(\.deadline).min() ?? .distantFuture)
            try capture()
        } catch {
            if edits.isEmpty { Self.activeSession = nil }
            if edits.last?.id == request.nonce {
                edits.removeLast().restore()
                if edits.isEmpty { owner = nil; Self.activeSession = nil }
                try? capture()
            }
            failure = error.localizedDescription
        }
        let reply = Reply(nonce: request.nonce, sessionId: sessionId, buildId: buildId, owner: request.owner,
                          previewActive: !edits.isEmpty, editId: owner == request.owner ? edits.last?.id : nil, error: failure)
        try? JSONEncoder().encode(reply).write(to: directory.appendingPathComponent("preview-response.json"), options: .atomic)
    }

    private func apply(_ command: Command) throws -> @MainActor () -> Void {
        guard let id = command.targetId?.uuidString, let field = command.field else { throw Failure("Missing preview target") }
        var pending: [UIView] = windows()
        while let view = pending.popLast() {
            pending.append(contentsOf: view.subviews)
            if field == "constant" || field == "priority" {
                guard let constraint = view.constraints.first(where: { Metadata.of($0).id == id }) else { continue }
                guard case let .number(value) = command.value, value.isFinite else { throw Failure("Expected a finite constraint value") }
                if field == "constant", (-10000...10000).contains(value) {
                    return change(constraint, \.constant, CGFloat(value))
                }
                guard field == "priority", (1...1000).contains(value) else { throw Failure("Invalid constraint value") }
                let previous = constraint.priority, next = UILayoutPriority(Float(value))
                // UIKit requires reinstalling an active constraint when crossing the required-priority boundary.
                func set(_ priority: UILayoutPriority, on item: NSLayoutConstraint, in holder: UIView?) {
                    if item.isActive && (item.priority == .required) != (priority == .required) {
                        guard let holder, holder.constraints.contains(item) else { return }
                        holder.removeConstraint(item)
                        item.priority = priority
                        holder.addConstraint(item)
                    } else { item.priority = priority }
                }
                set(next, on: constraint, in: view)
                return { [weak constraint, weak view] in
                    guard let constraint, constraint.priority == next else { return }
                    set(previous, on: constraint, in: view)
                }
            }
            guard Metadata.of(view).id == id else { continue }
            switch (field, command.value) {
            case ("alpha", .number(let value)) where value.isFinite && (0...1).contains(value):
                return change(view, \.alpha, CGFloat(value))
            case ("isHidden", .flag(let value)): return change(view, \.isHidden, value)
            case ("isEnabled", .flag(let value)):
                guard let control = view as? UIControl else { throw Failure("The selected view is not a UIControl") }
                return change(control, \.isEnabled, value)
            default: throw Failure("Unsupported view property or value")
            }
        }
        throw Failure("Target ID is absent from the current windows")
    }

    private func change<Object: AnyObject, T: Equatable>(_ object: Object,
        _ key: ReferenceWritableKeyPath<Object, T>, _ value: T) -> @MainActor () -> Void {
        let previous = object[keyPath: key]
        object[keyPath: key] = value
        return { [weak object] in
            if let object, object[keyPath: key] == value { object[keyPath: key] = previous }
        }
    }
}
#endif
