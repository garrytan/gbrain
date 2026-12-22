import CoreGraphics
import CoreText
import Darwin
import Foundation
import ImageIO
import UniformTypeIdentifiers

public enum SelfTest {
    static let line = "Self test line"

    static func picture(_ lines: [String], width: Int = 1200, height: Int = 900) -> CGImage? {
        guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
        context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        let font = CTFontCreateWithName("Helvetica" as CFString, 40, nil)
        let attributes: [NSAttributedString.Key: Any] = [NSAttributedString.Key(kCTFontAttributeName as String): font]
        for (index, line) in lines.enumerated() {
            context.textPosition = CGPoint(x: 60, y: CGFloat(height - (index + 1) * 80))
            CTLineDraw(CTLineCreateWithAttributedString(NSAttributedString(string: line, attributes: attributes)), context)
        }
        return context.makeImage()
    }

    static func encode(_ images: [CGImage], as type: UTType, properties: [CFString: Any] = [:]) -> Data? {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, type.identifier as CFString, images.count, nil) else { return nil }
        for image in images { CGImageDestinationAddImage(destination, image, properties as CFDictionary) }
        return CGImageDestinationFinalize(destination) ? data as Data : nil
    }

    /// Checks that the worker's sandbox holds, then reads a made-up picture through the worker. Nil when both pass.
    public static func run(executable: String) -> String? {
        if let failure = confinement(executable: executable) { return failure }
        var limits = ExtractLimits()
        limits.hardSeconds = 180
        guard let image = picture([line]), let data = encode([image], as: .png) else { return "self-test failed: no test picture" }
        do {
            let result = try Extractor(executable: executable, limits: limits).extract(data, page: 1, maxPages: 1)
            guard result.pages.first?.text == line else { return "self-test failed: wrong text" }
            return nil
        } catch {
            return "self-test failed: \((error as? Problem)?.code ?? "error")"
        }
    }

    static func confinement(executable: String) -> String? {
        let readable = NSHomeDirectory() + "/Library/Caches/gbrain-self-test-\(UUID().uuidString)"
        guard FileManager.default.createFile(atPath: readable, contents: Data("made up".utf8)), setxattr(readable, Worker.checkAttribute, "1", 1, 0, 0) == 0 else { return "self-test failed: no test file" }
        defer { for path in [readable, readable + ".written"] { try? FileManager.default.removeItem(atPath: path) } }
        let listener = socket(AF_INET, SOCK_STREAM, 0)
        defer { close(listener) }
        var address = sockaddr_in()
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr = in_addr(s_addr: UInt32(INADDR_LOOPBACK).bigEndian)
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let bound = withUnsafeMutablePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listener, $0, length) == 0 && listen(listener, 8) == 0 && getsockname(listener, $0, &length) == 0 }
        }
        guard bound else { return "self-test failed: no test port" }
        guard let process = try? Worker.process(executable: executable, arguments: ["check-worker-sandbox", readable, String(UInt16(bigEndian: address.sin_port))]) else {
            return "self-test failed: no folder for the attachment process"
        }
        let output = Pipe()
        process.standardOutput = output
        do { try process.run() } catch { return "self-test failed: the sandbox check did not start" }
        let answer = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        process.waitUntilExit()
        return answer == "confined" ? nil : "self-test failed: the attachment process is not confined (\(answer.isEmpty ? "no answer" : answer))"
    }
}
