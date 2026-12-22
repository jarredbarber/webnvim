// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "WebNvimKit",
    platforms: [
        .macOS(.v14),
        .iOS(.v17),
    ],
    products: [
        .library(
            name: "WebNvimKit",
            targets: ["WebNvimKit"]
        ),
        .library(
            name: "WebNvimAppCore",
            targets: ["WebNvimAppCore"]
        ),
    ],
    dependencies: [],
    targets: [
        .target(
            name: "WebNvimKit",
            dependencies: []
        ),
        .target(
            name: "WebNvimAppCore",
            dependencies: ["WebNvimKit"]
        ),
        .testTarget(
            name: "WebNvimKitTests",
            dependencies: ["WebNvimKit"]
        ),
        .testTarget(
            name: "WebNvimAppCoreTests",
            dependencies: ["WebNvimAppCore", "WebNvimKit"]
        ),
    ]
)
