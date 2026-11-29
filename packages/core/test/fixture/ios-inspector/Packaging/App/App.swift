import SwiftUI
import OpenCodeInspector

@main
struct PackagingApp: App {
    var body: some Scene {
        WindowGroup {
            #if DEBUG && targetEnvironment(simulator)
            LabelView().inspectorSource("packaging.label") // inspector-evidence
            #else
            LabelView()
            #endif
        }
    }
}
