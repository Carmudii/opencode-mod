import Darwin
import Foundation
import UIKit
import XCTest

private struct Request: Decodable {
    let id: String
    let run: String
    let apps: [String]
    let op: String
    let action: Action?
    let value: String?
    let screenshot: Bool?
    let detail: String?

    struct Action: Decodable {
        let type: String
        let x, y, fromX, fromY, toX, toY, durationMs: Int?
        let direction, text, key: String?
    }
}

private enum DriverError: String, Error {
    case unavailable = "No foreground application is available to XCTest."
    case foregroundChanged = "The foreground application changed during capture."
    case invalid = "Invalid simulator driver request."
    case outside = "The coordinate is outside the foreground application."
    case failed = "XCTest could not complete the requested interaction."
    case forwardDelete = "Forward Delete requires the simulator's hardware keyboard input."
}

// Names in the public XCUIElementType enumeration, in raw-value order.
private let roles = """
Any Other Application Group Window Sheet Drawer Alert Dialog Button RadioButton RadioGroup CheckBox
DisclosureTriangle PopUpButton ComboBox MenuButton ToolbarButton Popover Keyboard Key NavigationBar
TabBar TabGroup Toolbar StatusBar Table TableRow TableColumn Outline OutlineRow Browser CollectionView
Slider PageIndicator ProgressIndicator ActivityIndicator SegmentedControl Picker PickerWheel Switch
Toggle Link Image Icon SearchField ScrollView ScrollBar StaticText TextField SecureTextField DatePicker
TextView Menu MenuItem MenuBar MenuBarItem Map WebView IncrementArrow DecrementArrow Timeline
RatingIndicator ValueIndicator SplitGroup Splitter RelevanceIndicator ColorWell HelpTag Matte DockItem
Ruler RulerMarker Grid LevelIndicator Cell LayoutArea LayoutItem Handle Stepper Tab TouchBar StatusItem
""".split(whereSeparator: \.isWhitespace).map(String.init)

@MainActor
private func attributes(_ node: XCUIElementSnapshot) -> [String: String] {
    let type = node.elementType.rawValue
    let name = type < roles.count ? roles[Int(type)] : String(type)
    var attributes = [
        "role": "XCUIElementType" + name,
        "resource-id": node.identifier,
        "accessibilityText": node.label,
        "title": node.title,
        "enabled": String(node.isEnabled),
        "selected": String(node.isSelected),
    ]
    if let value = node.value { attributes["value"] = String(describing: value) }
    if let placeholder = node.placeholderValue { attributes["hintText"] = placeholder }
    let frame = node.frame
    let edges = [frame.minX, frame.minY, frame.maxX, frame.maxY].compactMap { Int(exactly: $0.rounded()) }
    if !frame.isNull, !frame.isInfinite, edges.count == 4 {
        attributes["bounds"] = "[\(edges[0]),\(edges[1])][\(edges[2]),\(edges[3])]"
        // The public View bounds use integer edges. Retain the measured fractional points as well.
        attributes["frame"] = "{\"x\":\(frame.origin.x),\"y\":\(frame.origin.y),\"width\":\(frame.width),\"height\":\(frame.height)}"
    }
    return attributes
}

@MainActor
private func fullView(_ node: XCUIElementSnapshot, bundleIdentifier: String? = nil) -> [String: Any] {
    var measured = attributes(node)
    measured["bundleIdentifier"] = bundleIdentifier
    return ["attributes": measured, "children": node.children.map { fullView($0) }]
}

@MainActor
private func screenPNG() -> Data {
    let screenshot = XCUIScreen.main.screenshot()
    let image = screenshot.image
    guard image.imageOrientation != .up else { return screenshot.pngRepresentation }
    // XCTest can store landscape PNGs in portrait scan order with an EXIF rotation.
    // The host reads physical PNG dimensions and the accessibility tree uses upright screen points.
    return UIGraphicsImageRenderer(size: image.size, format: image.imageRendererFormat).pngData { _ in
        image.draw(in: CGRect(origin: .zero, size: image.size))
    }
}

@MainActor
private func quickView(_ root: XCUIElementSnapshot, bundleIdentifier: String) -> [String: Any] {
    let screen = root.frame
    var visited = 0, retained = 0
    var truncated = false
    func accessible(_ node: XCUIElementSnapshot) -> Bool {
        guard !node.frame.isEmpty, node.frame.intersects(screen) else { return false }
        if !node.identifier.isEmpty || !node.label.isEmpty || !node.title.isEmpty { return true }
        switch node.elementType {
        case .button, .checkBox, .radioButton, .link, .textField, .secureTextField, .textView,
             .searchField, .slider, .switch, .stepper, .pickerWheel, .key, .menuItem, .toggle,
             .scrollView, .table, .collectionView:
            return true
        default: return false
        }
    }
    func appendChildren(of parent: XCUIElementSnapshot, to result: inout [[String: Any]]) {
        for node in parent.children {
            guard visited < 4096, retained < 512 else { truncated = true; return }
            visited += 1
            if accessible(node) {
                retained += 1
                var children = [[String: Any]]()
                appendChildren(of: node, to: &children)
                result.append(["attributes": attributes(node), "children": children])
            } else {
                // Keep an accessible child even when its measured layout parent is unnamed.
                appendChildren(of: node, to: &result)
            }
            if truncated { return }
        }
    }
    var children = [[String: Any]]()
    appendChildren(of: root, to: &children)
    var app = attributes(root)
    app["bundleIdentifier"] = bundleIdentifier
    if truncated { app["truncated"] = "true" }
    return ["attributes": app, "children": children]
}

final class InspectorDriver: XCTestCase {
    private var executing = false
    private var failed = false
    private var previous: (id: String, app: XCUIApplication)?

    override func record(_ issue: XCTIssue) {
        // Some XCTest input APIs record an issue instead of throwing. Report that command to the host.
        if executing {
            failed = true
        } else {
            super.record(issue)
        }
    }

    @MainActor
    private func foreground(_ ids: [String]) throws -> (id: String, app: XCUIApplication) {
        let system = "com.apple.springboard"
        if let previous, ids.contains(previous.id), previous.app.state == .runningForeground {
            return previous
        }
        previous = nil
        for id in ids where id != system && id != Bundle.main.bundleIdentifier {
            let app = XCUIApplication(bundleIdentifier: id)
            if app.state == .runningForeground {
                previous = (id, app)
                return (id, app)
            }
        }
        let springboard = XCUIApplication(bundleIdentifier: system)
        guard ids.contains(system), springboard.state == .runningForeground else { throw DriverError.unavailable }
        return (system, springboard)
    }

    @MainActor
    private func perform(_ request: Request, in directory: URL) throws -> Any {
        if request.op == "orientation" {
            switch request.value {
            case "portrait": XCUIDevice.shared.orientation = .portrait
            case "portraitUpsideDown": XCUIDevice.shared.orientation = .portraitUpsideDown
            // The public action names the app interface orientation. UIDevice names the opposite landscape edge.
            case "landscapeLeft": XCUIDevice.shared.orientation = .landscapeRight
            case "landscapeRight": XCUIDevice.shared.orientation = .landscapeLeft
            default: throw DriverError.invalid
            }
            return NSNull()
        }

        if request.op == "action", request.action?.type == "key", request.action?.key == "Home" {
            XCUIDevice.shared.press(.home)
            return NSNull()
        }
        let (bundleIdentifier, app) = try foreground(request.apps)
        if request.op == "hierarchy" {
            let snapshot = try app.snapshot()
            let image = request.screenshot == true ? screenPNG() : nil
            let tree = request.detail == "quick"
                ? quickView(snapshot, bundleIdentifier: bundleIdentifier)
                : fullView(snapshot, bundleIdentifier: bundleIdentifier)
            guard app.state == .runningForeground else { throw DriverError.foregroundChanged }
            if let image {
                try image.write(to: directory.appendingPathComponent("image-\(request.id).png"), options: .atomic)
            }
            return tree
        }
        guard request.op == "action", let action = request.action else { throw DriverError.invalid }
        func coordinate(_ x: Int?, _ y: Int?) throws -> XCUICoordinate {
            guard let x, let y else { throw DriverError.invalid }
            let point = CGPoint(x: x, y: y)
            let frame = app.frame
            guard frame.contains(point) else { throw DriverError.outside }
            return app.coordinate(withNormalizedOffset: .zero)
                .withOffset(CGVector(dx: point.x - frame.minX, dy: point.y - frame.minY))
        }

        switch action.type {
        case "tap":
            try coordinate(action.x, action.y).tap()
        case "longPress":
            try coordinate(action.x, action.y).press(forDuration: 0.8)
        case "swipe":
            let start = try coordinate(action.fromX, action.fromY)
            let end = try coordinate(action.toX, action.toY)
            let from = start.screenPoint, to = end.screenPoint
            let distance = hypot(to.x - from.x, to.y - from.y)
            let milliseconds = action.durationMs ?? 400
            guard (1...10_000).contains(milliseconds) else { throw DriverError.invalid }
            let speed = XCUIGestureVelocity(rawValue: max(1, distance * 1000 / CGFloat(milliseconds)))
            start.press(forDuration: 0.01, thenDragTo: end, withVelocity: speed, thenHoldForDuration: 0)
        case "scroll":
            switch action.direction {
            case "up": app.swipeUp()
            case "down": app.swipeDown()
            case "left": app.swipeLeft()
            case "right": app.swipeRight()
            default: throw DriverError.invalid
            }
        case "inputText":
            guard let text = action.text, !text.isEmpty, text.utf16.count <= 4096 else { throw DriverError.invalid }
            app.typeText(text)
        case "key":
            let key: XCUIKeyboardKey
            switch action.key {
            case "Enter":
                app.typeText("\n")
                return NSNull()
            case "Backspace":
                app.typeText(XCUIKeyboardKey.delete.rawValue)
                return NSNull()
            case "Delete":
                // iOS can acknowledge typeKey(.forwardDelete) without deleting any text.
                throw DriverError.forwardDelete
            case "ArrowLeft": key = .leftArrow
            case "ArrowRight": key = .rightArrow
            case "ArrowUp": key = .upArrow
            case "ArrowDown": key = .downArrow
            default: throw DriverError.invalid
            }
            app.typeKey(key, modifierFlags: [])
        default:
            throw DriverError.invalid
        }
        return NSNull()
    }

    @MainActor
    func testServe() async throws {
        guard let run = ProcessInfo.processInfo.environment["OPENCODE_DRIVER_RUN"],
              UUID(uuidString: run) != nil else { throw DriverError.invalid }
        continueAfterFailure = true
        let files = FileManager.default
        let directory = try files.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("OpenCodeInspector", isDirectory: true).appendingPathComponent(run, isDirectory: true)
        try files.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let descriptor = open(directory.path, O_EVTONLY | O_CLOEXEC)
        guard descriptor >= 0 else { throw DriverError.unavailable }
        let (events, wake) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        let changes = DispatchSource.makeFileSystemObjectSource(fileDescriptor: descriptor, eventMask: [.write, .rename, .delete], queue: .global())
        changes.setEventHandler { wake.yield(()) }
        changes.setCancelHandler { close(descriptor) }
        let idle = DispatchSource.makeTimerSource(queue: .global())
        idle.setEventHandler { wake.yield(()) }
        changes.activate()
        idle.activate()
        defer { changes.cancel(); idle.cancel(); wake.finish() }

        func write(_ value: [String: Any], to filename: String) throws {
            let data = try JSONSerialization.data(withJSONObject: value, options: .sortedKeys)
            try data.write(to: directory.appendingPathComponent(filename), options: .atomic)
        }
        let input = directory.appendingPathComponent("request.json")
        let claimed = directory.appendingPathComponent("processing.json")
        let stop = directory.appendingPathComponent("stop")
        var deadline = DispatchTime.now() + 45
        idle.schedule(deadline: deadline)
        try write(["run": run], to: "ready.json")
        defer { try? files.removeItem(at: directory.appendingPathComponent("ready.json")) }
        wake.yield(())
        for await _ in events {
            if Task.isCancelled || DispatchTime.now() >= deadline || files.fileExists(atPath: stop.path)
                || !files.fileExists(atPath: directory.path) { return }
            // A host cancellation and the driver compete to claim this single request.
            guard rename(input.path, claimed.path) == 0 else {
                let code = errno
                if code == ENOENT { continue }
                throw POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO)
            }
            let data = try Data(contentsOf: claimed)
            try files.removeItem(at: claimed)
            let request = try JSONDecoder().decode(Request.self, from: data)
            guard request.run == run, UUID(uuidString: request.id) != nil else { throw DriverError.invalid }

            var reply: [String: Any] = ["run": run, "id": request.id]
            executing = true
            failed = false
            do {
                let result = try perform(request, in: directory)
                if failed { throw DriverError.failed }
                reply["result"] = result
            } catch {
                reply["error"] = (error as? DriverError)?.rawValue ?? DriverError.failed.rawValue
                if error as? DriverError == .unavailable { reply["missingForeground"] = true }
            }
            executing = false
            try write(reply, to: "reply-\(request.id).json")
            deadline = .now() + 45
            idle.schedule(deadline: deadline)
        }
    }
}
