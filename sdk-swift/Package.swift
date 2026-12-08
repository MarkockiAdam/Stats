// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "Stats",
    platforms: [.iOS(.v15), .macOS(.v12), .tvOS(.v15), .visionOS(.v1)],
    products: [
        .library(name: "Stats", targets: ["Stats"]),
    ],
    targets: [
        .target(name: "Stats", path: "Sources/Stats"),
        .testTarget(name: "StatsTests", dependencies: ["Stats"], path: "Tests/StatsTests"),
    ]
)
