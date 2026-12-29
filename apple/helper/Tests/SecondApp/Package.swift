// swift-tools-version:5.10
import PackageDescription

let package = Package(
    name: "second-app",
    platforms: [.macOS(.v13)],
    dependencies: [.package(name: "gbrain-apple-helper", path: "../..")],
    targets: [.executableTarget(name: "second-app", dependencies: [.product(name: "HelperCore", package: "gbrain-apple-helper")])]
)
