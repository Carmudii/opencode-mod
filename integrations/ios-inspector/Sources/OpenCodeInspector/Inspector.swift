#if DEBUG && targetEnvironment(simulator) && os(iOS)
import UIKit
import SwiftUI

public struct InspectorUsage: Encodable {
    let name: String
    let file: String
    let line: Int

    public init(_ name: String, file: String = #fileID, line: Int = #line) {
        self.name = name
        self.file = file
        self.line = line
    }
}

private struct Source: Encodable {
    let file: String
    let line: Int
    let identifier: String
    let name: String
    var valueOrigin: String?
}

private final class SourceView: UIView {
    var source: Source?
    var appliedValues: [String: CGFloat] = [:]
}

private struct Marker: UIViewRepresentable {
    let source: Source
    let kind: InspectorBindingKind
    let usage: InspectorUsage?
    var appliedValues: [String: CGFloat] = [:]
    func makeUIView(context: Context) -> SourceView {
        let view = SourceView()
        view.isUserInteractionEnabled = false
        view.accessibilityElementsHidden = true
        return view
    }
    func updateUIView(_ view: SourceView, context: Context) {
        Metadata.of(view).sites.removeAll()
        view.source = source
        view.appliedValues = appliedValues.filter { $0.value.isFinite }
        if appliedValues.isEmpty {
            OpenCodeInspector.register(view, kind, source.name, file: source.file, line: source.line)
        } else {
            for name in view.appliedValues.keys.sorted() {
                OpenCodeInspector.register(view, .modifier, name, file: source.file, line: source.line)
            }
        }
        if let usage {
            OpenCodeInspector.register(view, .usage, usage.name, file: usage.file, line: usage.line)
        }
    }
}

public extension View {
    /// Applies an explicit padding length to the selected edges.
    func inspectorPadding(_ length: CGFloat, edges: SwiftUI.Edge.Set = .all, identifier: String,
                          file: String = #fileID, line: Int = #line) -> some View {
        padding(edges, length).background(Marker(
            source: Source(file: file, line: line, identifier: identifier, name: "padding", valueOrigin: "appliedConfiguration"),
            kind: .modifier, usage: nil, appliedValues: ["padding": length]))
    }

    /// Applies a system font with the supplied point size, weight and design.
    func inspectorFontSize(_ size: CGFloat, weight: Font.Weight = .regular, design: Font.Design = .default,
                           identifier: String, file: String = #fileID, line: Int = #line) -> some View {
        font(.system(size: size, weight: weight, design: design)).background(Marker(
            source: Source(file: file, line: line, identifier: identifier, name: "fontSize", valueOrigin: "appliedConfiguration"),
            kind: .modifier, usage: nil, appliedValues: ["fontSize": size]))
    }

    /// Applies a fixed frame on each specified axis. Unspecified axes have no numeric binding.
    func inspectorFrame(width: CGFloat? = nil, height: CGFloat? = nil, alignment: Alignment = .center,
                        identifier: String, file: String = #fileID, line: Int = #line) -> some View {
        frame(width: width, height: height, alignment: alignment).background(Marker(
            source: Source(file: file, line: line, identifier: identifier, name: "frame", valueOrigin: "appliedConfiguration"),
            kind: .modifier, usage: nil, appliedValues: ["frameWidth": width, "frameHeight": height].compactMapValues { $0 }))
    }

    func inspectorSource(_ identifier: String, modifier: String = "inspectorSource",
                         kind: InspectorBindingKind = .modifier, usage: InspectorUsage? = nil,
                         file: String = #fileID, line: Int = #line) -> some View {
        background(Marker(source: Source(file: file, line: line, identifier: identifier, name: modifier),
                          kind: kind, usage: usage))
            .accessibilityIdentifier(identifier)
    }
}

public enum OpenCodeInspector {
    @MainActor static func captureIdentifier(_ view: UIView) -> String? {
        (view as? SourceView)?.source?.identifier ?? view.accessibilityIdentifier
    }

    private struct Node: Encodable {
        let path: [Int]
        let className: String
        let identifier: String?
        let instanceId: String
        let layoutGuides: [Guide]
        let layoutConstraints: [Edge]
        let geometry: Geometry
        let properties: ViewProperties
        let appearance: Appearance
        let bindings: [EvidenceManifest.Binding]
        let safeAreaFrame, frame: Box
        let constraints: [String]
        let source: Source?
    }
    struct Screen: Encodable {
        let width, height: CGFloat
        let interfaceOrientation, contentSizeCategory, userInterfaceStyle: String?

        @MainActor init(_ window: UIWindow) {
            let size = window.screen.coordinateSpace.bounds.size
            width = size.width
            height = size.height
            let traits = window.traitCollection
            let category = traits.preferredContentSizeCategory
            contentSizeCategory = category == .unspecified ? nil : category.rawValue
            switch traits.userInterfaceStyle {
            case .light: userInterfaceStyle = "light"
            case .dark: userInterfaceStyle = "dark"
            default: userInterfaceStyle = nil
            }
            switch window.windowScene?.interfaceOrientation {
            case .portrait: interfaceOrientation = "portrait"
            case .portraitUpsideDown: interfaceOrientation = "portraitUpsideDown"
            case .landscapeLeft: interfaceOrientation = "landscapeLeft"
            case .landscapeRight: interfaceOrientation = "landscapeRight"
            default: interfaceOrientation = nil
            }
        }
    }

    private struct Snapshot: Encodable {
        let schemaVersion = 1
        let graphVersion = 2
        let build: EvidenceManifest.Build?
        let refresh: RefreshStamp?
        let previewEnabled, previewActive: Bool
        let bundleId: String
        let screen: Screen?
        let capturedAt: String
        let nodes: [Node]
    }

    private struct SceneDiscovery: Encodable {
        let bundleId: String
        let build: EvidenceManifest.Build?
        let refresh: RefreshStamp
    }

    /// Explicitly exports a single snapshot of the supplied application windows.
    @MainActor @discardableResult
    public static func export(windows: [UIWindow]) throws -> URL {
        try capture(windows: windows, refresh: nil)
    }

    static func directory() throws -> URL {
        let directory = try FileManager.default.url(for: .cachesDirectory, in: .userDomainMask,
                                                    appropriateFor: nil, create: true)
            .appendingPathComponent("OpenCodeInspector", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return directory
    }

    @MainActor @discardableResult
    static func capture(windows: [UIWindow], refresh: RefreshStamp?, previewEnabled: Bool = false) throws -> URL {
        let manifest = try EvidenceManifest.load()
        var nodes: [Node] = []
        var hasPreview = InspectorPreviewChannel.active
        func visit(_ view: UIView, window: UIWindow, path: [Int]) {
            if Metadata.of(view).localPreviewCount > 0 || view.constraints.contains(where: { Metadata.of($0).localPreviewCount > 0 }) {
                hasPreview = true
            }
            let screen = window.screen.coordinateSpace
            let rect = view.convert(view.bounds, to: screen)
            let registered = Metadata.of(view).registeredConstraints
            let installed = view.constraints
            let inactive = (registered?.allObjects ?? []).filter { !$0.isActive }
            let edges = installed.map { Edge($0, owner: view, registration: registered?.contains($0) == true ? view : nil) }
                + inactive.map { Edge($0, owner: nil, registration: view) }
            // Accessing safeAreaLayoutGuide can install constraints on UIKit-managed title labels.
            let safeAreaFrame = view.convert(view.bounds.inset(by: view.safeAreaInsets), to: screen)
            nodes.append(Node(path: path, className: NSStringFromClass(type(of: view)),
                              identifier: view.accessibilityIdentifier,
                              instanceId: Metadata.of(view).id, layoutGuides: view.layoutGuides.map { Guide($0, owner: view, screen: screen) },
                              layoutConstraints: edges,
                              geometry: Geometry(bounds: Box(view.bounds), center: ["x": view.center.x, "y": view.center.y]),
                              properties: ViewProperties(view, appliedValues: (view as? SourceView)?.appliedValues ?? [:]),
                              appearance: Appearance(view), bindings: manifest?.bindings(Metadata.of(view)) ?? [],
                              safeAreaFrame: Box(safeAreaFrame), frame: Box(rect),
                              constraints: (installed + inactive).map { $0.description },
                              source: (view as? SourceView)?.source))
            for (index, child) in view.subviews.enumerated() {
                visit(child, window: window, path: path + [index])
            }
        }
        for (index, window) in windows.enumerated() {
            window.layoutIfNeeded()
            visit(window, window: window, path: [index])
        }
        guard let bundleId = Bundle.main.bundleIdentifier else { throw CocoaError(.fileWriteUnknown) }
        let screen = windows.first.map(Screen.init)
        let snapshot = Snapshot(build: manifest?.build, refresh: refresh, previewEnabled: previewEnabled,
                                previewActive: hasPreview, bundleId: bundleId,
                                screen: screen, capturedAt: ISO8601DateFormatter().string(from: Date()), nodes: nodes)
        let directory = try directory()
        let url = directory.appendingPathComponent("v1.json")
        try JSONEncoder().encode(snapshot).write(to: url, options: .atomic)
        let discovery = directory.appendingPathComponent("view-scene-info.json")
        if let refresh, refresh.viewHierarchy {
            let header = SceneDiscovery(bundleId: bundleId, build: manifest?.build, refresh: refresh)
            try JSONEncoder().encode(header).write(to: discovery, options: .atomic)
        } else if FileManager.default.fileExists(atPath: discovery.path) {
            try FileManager.default.removeItem(at: discovery)
        }
        return url
    }
}
#endif
