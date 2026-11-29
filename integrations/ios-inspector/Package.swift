// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "OpenCodeInspector",
    platforms: [.iOS(.v15)],
    products: [.library(name: "OpenCodeInspector", targets: ["OpenCodeInspector"])],
    targets: [.target(name: "OpenCodeInspector")]
)
