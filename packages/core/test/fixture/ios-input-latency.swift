import UIKit

@main final class InputFixture: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    private let button = UIButton(type: .system)
    private let field = UITextField()
    private var count = 0
    private var swipes = 0
    private var holds = 0

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        let controller = UIViewController()
        controller.view.backgroundColor = .white
        button.frame = CGRect(x: 130, y: 84, width: 100, height: 40)
        button.accessibilityIdentifier = "probe.count"
        button.addTarget(self, action: #selector(tapped), for: .touchUpInside)
        field.frame = CGRect(x: 130, y: 180, width: 180, height: 45)
        field.borderStyle = .roundedRect
        field.autocorrectionType = .no
        field.autocapitalizationType = .none
        field.addTarget(self, action: #selector(save), for: .editingChanged)
        let swipe = UISwipeGestureRecognizer(target: self, action: #selector(swiped))
        controller.view.addGestureRecognizer(swipe)
        let hold = UILongPressGestureRecognizer(target: self, action: #selector(held(_:)))
        hold.minimumPressDuration = 0.1
        controller.view.addGestureRecognizer(hold)
        controller.view.addSubview(button)
        controller.view.addSubview(field)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        self.window = window
        save()
        return true
    }

    @objc private func tapped() {
        count += 1
        save()
    }

    @objc private func swiped() {
        swipes += 1
        save()
    }

    @objc private func held(_ sender: UILongPressGestureRecognizer) {
        if sender.state == .began {
            holds += 1
            save()
        }
    }

    @objc private func save() {
        button.setTitle("Count \(count)", for: .normal)
        let state = ["count": String(count), "text": field.text ?? "", "swipes": String(swipes), "holds": String(holds)]
        let file = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("observed.json")
        try? JSONEncoder().encode(state).write(to: file, options: .atomic)
    }
}
