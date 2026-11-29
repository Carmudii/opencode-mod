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
                                                        onError: { NSLog("Refresh failed %@", $0.localizedDescription) })
                    try Data().write(to: url.deletingLastPathComponent().appendingPathComponent("complete"))
                } catch { NSLog("Inspector export failed %@", error.localizedDescription) }
            }
        }
        #endif
        return true
    }
}
