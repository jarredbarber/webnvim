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
    ],
    dependencies: [],
    targets: [
        .target(
            name: "WebNvimKit",
            dependencies: []
        ),
        .testTarget(
            name: "WebNvimKitTests",
            dependencies: ["WebNvimKit"]
        ),
    ]
)
