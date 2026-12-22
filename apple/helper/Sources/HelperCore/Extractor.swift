import Darwin
import Foundation

public struct ExtractLimits {
    public var maxBytes = 50_000_000
    public var maxPixels = 100_000_000
    public var maxPages = 20
    public var maxPageCharacters = 200_000
    public var maxOutputBytes = 32_000_000
    public var softSeconds: Double = 20
    public var hardSeconds: Double = 60

    public init() {}
}

public struct ExtractedPage: Codable, Equatable {
    public let page: Int
    public let method: String
    public let text: String
    public let textStatus: String
    public let truncated: Bool
}

enum ExtractFailure: String, Codable {
    case unsupported, unreadable, passwordProtected, tooManyPixels, pageOutOfRange, sandbox, recognition
}

struct WorkerLine: Codable {
    var type: String?
    var pageCount: Int?
    var page: ExtractedPage?
    var failure: ExtractFailure?
}

struct Extraction {
    let type: String
    let pageCount: Int
    let pages: [ExtractedPage]

    var nextPage: Int? {
        guard let last = pages.last?.page, last < pageCount else { return nil }
        return last + 1
    }

    var isComplete: Bool { nextPage == nil && !pages.contains(where: \.truncated) }
}

public final class Extractor {
    let executable: String
    let limits: ExtractLimits
    let gate = NSLock()
    private var isConfined = false

    public init(executable: String, limits: ExtractLimits = ExtractLimits()) {
        self.executable = executable
        self.limits = limits
    }

    func alone<T>(_ work: () throws -> T) throws -> T {
        guard gate.try() else { throw Problem.attachmentBusy }
        defer { gate.unlock() }
        return try work()
    }

    /// Before the first file, checks that this macOS holds the worker to its sandbox. A failed check is tried again with the next file.
    func extract(_ data: Data, page: Int, maxPages: Int) throws -> Extraction {
        if !isConfined {
            guard SelfTest.confinement(executable: executable) == nil else { throw Problem.attachmentExtractFailed }
            isConfined = true
        }
        let run = try runWorker(data, page: page, maxPages: maxPages)
        let lines = run.output.split(separator: UInt8(ascii: "\n")).compactMap { try? JSONDecoder().decode(WorkerLine.self, from: Data($0)) }
        if let failure = lines.lazy.compactMap(\.failure).first { throw Self.problem(failure, limits: limits) }
        let pages = Array(zip(lines.compactMap(\.page), page...).prefix { $0.page == $1 }.map(\.0))
        guard let header = lines.first, let type = header.type, let pageCount = header.pageCount, !pages.isEmpty else {
            throw run.timedOut ? Problem.attachmentTimeout : Problem.attachmentExtractFailed
        }
        return Extraction(type: type, pageCount: pageCount, pages: pages)
    }

    static func problem(_ failure: ExtractFailure, limits: ExtractLimits) -> Problem {
        switch failure {
        case .unsupported: return .attachmentUnsupportedType
        case .unreadable: return .attachmentUnreadable
        case .passwordProtected: return .attachmentPasswordProtected
        case .tooManyPixels: return .attachmentTooLarge("The image has more than \(limits.maxPixels / 1_000_000) million pixels.")
        case .pageOutOfRange: return .badParam("page is past the end of the attachment")
        case .sandbox, .recognition: return .attachmentExtractFailed
        }
    }

    func runWorker(_ data: Data, page: Int, maxPages: Int) throws -> (output: Data, timedOut: Bool) {
        let arguments = ["extract-worker", String(page), String(maxPages), String(limits.softSeconds), String(limits.maxPixels), String(limits.maxPageCharacters)]
        guard let process = try? Worker.process(executable: executable, arguments: arguments) else { throw Problem.attachmentExtractFailed }
        let input = Pipe(), output = Pipe()
        process.standardInput = input
        process.standardOutput = output
        let deadline = Date().addingTimeInterval(limits.hardSeconds)
        do { try process.run() } catch { throw Problem.attachmentExtractFailed }
        let writer = input.fileHandleForWriting
        _ = fcntl(writer.fileDescriptor, F_SETNOSIGPIPE, 1)
        DispatchQueue.global(qos: .userInitiated).async {
            try? writer.write(contentsOf: data)
            try? writer.close()
        }
        let descriptor = output.fileHandleForReading.fileDescriptor
        var collected = Data()
        var chunk = [UInt8](repeating: 0, count: 1 << 16)
        var timedOut = false
        while true {
            let remaining = deadline.timeIntervalSinceNow
            guard remaining > 0 else { timedOut = true; break }
            var poller = pollfd(fd: descriptor, events: Int16(POLLIN), revents: 0)
            guard poll(&poller, 1, Int32(min(remaining, 1) * 1000) + 1) > 0 else { continue }
            let count = read(descriptor, &chunk, chunk.count)
            guard count > 0 else { break }
            collected.append(contentsOf: chunk[0..<count])
            guard collected.count <= limits.maxOutputBytes else { break }
        }
        kill(process.processIdentifier, SIGKILL)
        process.waitUntilExit()
        if let end = collected.lastIndex(of: UInt8(ascii: "\n")) { collected = collected[...end] } else { collected = Data() }
        return (collected, timedOut)
    }
}
