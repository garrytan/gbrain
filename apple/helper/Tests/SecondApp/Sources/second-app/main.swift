import Foundation
import HelperCore

// A small app that includes HelperCore under its own name. scripts/second-app-e2e.sh runs it beside an installed GBrain Helper.
let arguments = Array(CommandLine.arguments.dropFirst())
let program = Bundle.main.executablePath ?? CommandLine.arguments[0]

func stop(_ message: String) -> Never {
    print("FAILED: \(message)")
    exit(1)
}

switch arguments.first {
case "forgets-its-name": break
case "names-itself-late":
    print(Config.defaultPath)
    HelperIdentity.use(appName: "Second App", bundleId: "com.example.second-app", executable: "second-app")
case "claims-to-be-gbrain-helper": HelperIdentity.use(appName: "GBrain Helper", bundleId: "io.gbrain.apple-helper", executable: "gbrain-apple-helper")
default: HelperIdentity.use(appName: "Second App", bundleId: "com.example.second-app", executable: "second-app")
}

let store = KeychainSendStateStore(helperPath: program)
let state = SendState(keys: [SendKey(name: "second", publicKey: Base64URL.encode([UInt8](repeating: 7, count: 32)))])

switch arguments.first {
case "extract-worker":
    exit(Worker.main(arguments: Array(arguments.dropFirst()), executable: program))
case "check-worker-sandbox":
    guard arguments.count == 3, let file = UUID(uuidString: arguments[1]), let port = UInt16(arguments[2]) else { exit(64) }
    let leaks = Worker.confinementLeaks(executable: program, file: file, port: port)
    print(leaks.isEmpty ? "confined" : leaks.joined(separator: ", "))
    exit(leaks.isEmpty ? 0 : 1)
case "claims-to-be-gbrain-helper":
    do {
        try store.save(state)
        stop("it replaced GBrain Helper's send keys")
    } catch {
        print("refused, \((error as? Problem)?.code ?? "\(error)")")
    }
case "run":
    do {
        try Log.open(path: Log.defaultPath)
        Log.line("started")
        try Config(port: 18795).write(path: Config.defaultPath)
        try store.save(state)
        guard try store.load() == state else { stop("its send keys changed") }
        if let problem = SelfTest.run(executable: Worker.program(of: program)) { stop(problem) }
    } catch {
        stop("\((error as? Problem)?.code ?? "\(error)")")
    }
    print("second app ok")
default:
    print(Config.defaultPath)
}
