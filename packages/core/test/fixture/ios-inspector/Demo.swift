import UIKit
import SwiftUI
import OpenCodeInspector

#if DEBUG && targetEnvironment(simulator)
private struct ReviewButton: View {
    let id: String
    let usage: InspectorUsage
    var body: some View {
        Button("SwiftUI review") {}.inspectorSource(id, modifier: "ReviewButton", kind: .creation, usage: usage) // inspector-evidence
    }
}
#endif

@main
final class Demo: UIResponder, UIApplicationDelegate {
    var window: UIWindow?

    #if DEBUG && targetEnvironment(simulator)
    private var refresh: InspectorRefresh?
    private var alternateHeight: NSLayoutConstraint?
    #endif

    private func button(_ id: String, title: String = "Review", file: String = #fileID, line: Int = #line) -> UIButton {
        let button = UIButton(type: .system) // inspector-evidence
        #if DEBUG && targetEnvironment(simulator)
        OpenCodeInspector.register(button, .creation, "UIButton", line: #line - 2)
        OpenCodeInspector.register(button, .usage, "button", file: file, line: line)
        #endif
        button.setTitle(title, for: .normal) // inspector-evidence
        #if DEBUG && targetEnvironment(simulator)
        OpenCodeInspector.register(button, .property, "title", line: #line - 2)
        #endif
        button.accessibilityIdentifier = id
        button.backgroundColor = .systemYellow
        button.translatesAutoresizingMaskIntoConstraints = false
        return button
    }

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        #if DEBUG && targetEnvironment(simulator)
        let title = VStack {
            ReviewButton(id: "demo.primary", usage: InspectorUsage("ReviewButton")) // inspector-evidence
                .inspectorFontSize(15, identifier: "demo.font") // inspector-evidence
                .inspectorFrame(width: 120, height: 36, identifier: "demo.frame") // inspector-evidence
                .inspectorPadding(8, identifier: "demo.title") // inspector-evidence
                .accessibilityIdentifier("demo.title")
            ReviewButton(id: "demo.secondary", usage: InspectorUsage("ReviewButton")) // inspector-evidence
        }
        #else
        let title = Button("SwiftUI review") {}.font(.system(size: 15)).frame(width: 120, height: 36).padding(8)
        #endif
        let controller = UIHostingController(rootView: title)
        window.rootViewController = controller
        let badge = button("demo.badge", title: "Badge") // inspector-evidence
        let sibling = button("demo.sibling") // inspector-evidence
        controller.view.addSubview(badge)
        controller.view.addSubview(sibling)
        let width = badge.widthAnchor.constraint(equalToConstant: 82) // inspector-evidence
        #if DEBUG && targetEnvironment(simulator)
        OpenCodeInspector.register(badge, .constraint, "width", constraint: width, line: #line - 2)
        #endif
        #if DEBUG && targetEnvironment(simulator)
        let alternate = badge.heightAnchor.constraint(equalToConstant: 56) // inspector-evidence
        OpenCodeInspector.register(badge, .constraint, "alternateHeight", constraint: alternate, line: #line - 1)
        alternate.identifier = "demo.alternateHeight"
        alternateHeight = alternate

        let ambiguous = UIView()
        ambiguous.accessibilityIdentifier = "demo.ambiguous"
        ambiguous.translatesAutoresizingMaskIntoConstraints = false
        controller.view.addSubview(ambiguous)
        NSLayoutConstraint.activate([ambiguous.leftAnchor.constraint(equalTo: controller.view.leftAnchor),
                                     ambiguous.topAnchor.constraint(equalTo: controller.view.topAnchor),
                                     ambiguous.widthAnchor.constraint(equalToConstant: 10)])
        #endif
        badge.titleLabel?.accessibilityIdentifier = "demo.badge.title"
        badge.titleLabel?.font = UIFont(name: "HelveticaNeue", size: 19)
        badge.setContentHuggingPriority(UILayoutPriority(253), for: .horizontal)
        badge.setContentHuggingPriority(UILayoutPriority(257), for: .vertical)
        width.identifier = "demo.width"
        let guide = controller.view.safeAreaLayoutGuide
        let top = badge.topAnchor.constraint(equalTo: guide.topAnchor, constant: 12)
        top.identifier = "demo.safeTop"
        NSLayoutConstraint.activate([width, badge.heightAnchor.constraint(equalToConstant: 32),
                                     badge.leadingAnchor.constraint(equalTo: guide.leadingAnchor), top,
                                     sibling.topAnchor.constraint(equalTo: badge.bottomAnchor),
                                     sibling.leadingAnchor.constraint(equalTo: badge.leadingAnchor)])
        let rotated = UIView(frame: CGRect(x: 0, y: 0, width: 80, height: 40))
        rotated.accessibilityIdentifier = "demo.rotated"
        rotated.semanticContentAttribute = .forceRightToLeft
        rotated.center = CGPoint(x: 200, y: 250)
        rotated.transform = CGAffineTransform(rotationAngle: .pi / 2)
        window.addSubview(rotated)
        let inset = UILayoutGuide()
        inset.identifier = "demo.rotated.guide"
        rotated.addLayoutGuide(inset)
        NSLayoutConstraint.activate([inset.leftAnchor.constraint(equalTo: rotated.leftAnchor, constant: 10),
                                     inset.topAnchor.constraint(equalTo: rotated.topAnchor, constant: 5),
                                     inset.widthAnchor.constraint(equalToConstant: 20),
                                     inset.heightAnchor.constraint(equalToConstant: 12)])
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.arguments.contains("--scene-fixture") { installViewScene(in: controller.view) }
        #endif
        self.window = window
        window.makeKeyAndVisible()
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.arguments.contains("--export-inspector") {
            DispatchQueue.main.async {
                do {
                    let undo = OpenCodeInspector.preview(width, constant: 110)
                    let restoreEnabled = OpenCodeInspector.preview(badge, property: \.isEnabled, value: false)
                    let restoreAlpha = OpenCodeInspector.preview(badge, property: \.alpha, value: 0.5)
                    let url = try OpenCodeInspector.export(windows: [window])
                    try Data(contentsOf: url).write(to: url.deletingLastPathComponent().appendingPathComponent("preview.json"))
                    restoreEnabled()
                    restoreAlpha()
                    undo()
                    if ProcessInfo.processInfo.arguments.contains("--hold-preview") {
                        _ = OpenCodeInspector.preview(width, constant: 110)
                    }
                    let enablePreview = ProcessInfo.processInfo.arguments.contains("--enable-inspector-preview")
                    self.refresh = try InspectorRefresh(windows: { [window] in [window] }, enablePreview: enablePreview,
                                                        enableComponentCapture: true,
                                                        enableViewHierarchy: ProcessInfo.processInfo.arguments.contains("--enable-view-hierarchy"),
                                                        onError: { NSLog("Refresh failed %@", $0.localizedDescription) })
                    try Data().write(to: url.deletingLastPathComponent().appendingPathComponent("complete"))
                } catch { NSLog("Inspector export failed %@", error.localizedDescription) }
            }
        }
        #endif
        return true
    }
}

#if DEBUG && targetEnvironment(simulator)
private final class SceneSwatch: UIView {
    override func draw(_ rect: CGRect) {
        UIColor.red.setFill()
        UIRectFill(bounds)
        UIColor.yellow.setFill()
        UIRectFill(CGRect(x: 4, y: 4, width: 14, height: 10))
    }
}

private final class SceneMetalView: UIView {
    override class var layerClass: AnyClass { CAMetalLayer.self }
}

@MainActor private func installViewScene(in root: UIView) {
    let parent = UIView(frame: CGRect(x: 40, y: 330, width: 180, height: 140))
    parent.accessibilityIdentifier = "scene.parent"
    parent.backgroundColor = .green
    parent.clipsToBounds = true
    root.addSubview(parent)

    let area = CGRect(x: 12, y: 14, width: 100, height: 56)
    let back = SceneSwatch(frame: area) // inspector-evidence
    OpenCodeInspector.register(back, .creation, "SceneSwatch", line: #line - 1)
    back.accessibilityIdentifier = "scene.back"
    back.accessibilityLabel = "Covered swatch"
    parent.addSubview(back)
    let front = UIView(frame: area)
    front.accessibilityIdentifier = "scene.front"
    front.backgroundColor = .blue
    front.layer.zPosition = 2
    parent.addSubview(front)

    let rotated = UIView(frame: CGRect(x: 0, y: 0, width: 48, height: 24))
    rotated.center = CGPoint(x: 124, y: 96)
    rotated.transform = CGAffineTransform(rotationAngle: .pi / 6)
    rotated.backgroundColor = .cyan
    rotated.accessibilityIdentifier = "scene.rotated"
    parent.addSubview(rotated)

    let hidden = UIView(frame: area)
    hidden.accessibilityIdentifier = "scene.hidden"
    hidden.isHidden = true
    let child = UIView(frame: hidden.bounds)
    child.accessibilityIdentifier = "scene.hidden.child"
    hidden.addSubview(child)
    parent.addSubview(hidden)

    let metal = SceneMetalView(frame: CGRect(x: 155, y: 2, width: 12, height: 12))
    metal.accessibilityIdentifier = "scene.metal"
    parent.addSubview(metal)
    if ProcessInfo.processInfo.arguments.contains("--scene-limit") {
        var branch = parent
        for level in 0..<96 {
            let next = UIView(frame: CGRect(x: 0, y: 0, width: 8, height: 8))
            next.accessibilityIdentifier = "scene.deep.\(level)"
            branch.addSubview(next)
            branch = next
        }
        let bulk = UIView()
        bulk.accessibilityIdentifier = "scene.bulk"
        parent.addSubview(bulk)
        for index in 0..<6144 {
            let leaf = UIView(frame: index < 80 ? CGRect(x: 0, y: 0, width: 2, height: 2) : .zero)
            leaf.accessibilityIdentifier = "scene.bulk.\(index)"
            if index < 80 { leaf.backgroundColor = .brown }
            bulk.addSubview(leaf)
        }
        let late = UIView(frame: area)
        late.accessibilityIdentifier = "scene.late.hidden"
        late.isHidden = true
        let empty = UIView()
        empty.accessibilityIdentifier = "scene.late.empty"
        late.addSubview(empty)
        parent.addSubview(late)
        for id in ["scene.late.back", "scene.late.front"] {
            let layer = UIView(frame: area)
            layer.accessibilityIdentifier = id
            layer.backgroundColor = .blue
            parent.addSubview(layer)
        }
    }
}
#endif
