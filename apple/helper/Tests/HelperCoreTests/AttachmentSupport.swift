import CoreGraphics
import CoreText
import Foundation
import ImageIO
import SQLite3
import UniformTypeIdentifiers
@testable import HelperCore

private final class BundleMarker {}

let workerPath = Bundle(for: BundleMarker.self).bundleURL.deletingLastPathComponent().appendingPathComponent(HelperIdentity.executable).path

func patientLimits() -> ExtractLimits {
    var limits = ExtractLimits()
    limits.softSeconds = 200
    limits.hardSeconds = 300
    return limits
}

let attachmentToken = "synthetic-attachment-token"

func attachmentRouter(_ fixture: Fixture, worker: String = workerPath, limits: ExtractLimits = patientLimits(), listener: Listener = .loopback,
                      enabled: Set<String> = ["imessage"], onlyFrom: UInt32? = nil, allowed: @escaping () -> Bool = { true }) -> Router {
    let reader = TokenGrant(name: "attachments", verifier: Token.verifier(fromHex: Token.hexDigest(attachmentToken))!,
                            scopes: onlyFrom == nil ? [SourceCatalog.readScope("imessage"), AttachmentReader.scope] : [AttachmentReader.scope], onlyFrom: onlyFrom)
    let settings = RouterSettings(listener: listener, liveGrants: { grants() + (allowed() ? [reader] : []) }, liveEnabled: { enabled }, sources: [IMessageSource(dbPath: fixture.path)],
                                  version: "test", attachments: AttachmentReader(dbPath: fixture.path, extractor: Extractor(executable: worker, limits: limits)))
    return Router(settings: settings, localAddresses: { [macTailnet] })
}

func png(_ lines: [String]) -> Data { SelfTest.encode([SelfTest.picture(lines)!], as: .png)! }

enum PDFPageKind {
    case typed([String])
    case scan([String])
    case stampedScan(stamp: String, [String])
    case blank
}

func pdf(_ pages: [PDFPageKind], password: String? = nil) -> Data {
    let data = NSMutableData()
    var box = CGRect(x: 0, y: 0, width: 612, height: 792)
    let options: [CFString: Any] = password.map { [kCGPDFContextUserPassword: $0, kCGPDFContextOwnerPassword: $0] } ?? [:]
    let context = CGContext(consumer: CGDataConsumer(data: data)!, mediaBox: &box, options as CFDictionary)!
    func type(_ lines: [String], from top: CGFloat) {
        let attributes = [NSAttributedString.Key(kCTFontAttributeName as String): CTFontCreateWithName("Helvetica" as CFString, 14, nil)]
        for (index, line) in lines.enumerated() {
            context.textPosition = CGPoint(x: 60, y: top - CGFloat(index) * 24)
            CTLineDraw(CTLineCreateWithAttributedString(NSAttributedString(string: line, attributes: attributes)), context)
        }
    }
    for page in pages {
        context.beginPDFPage(nil)
        switch page {
        case .typed(let lines): type(lines, from: 720)
        case .scan(let lines): context.draw(SelfTest.picture(lines)!, in: CGRect(x: 0, y: 300, width: 612, height: 459))
        case .stampedScan(let stamp, let lines):
            context.draw(SelfTest.picture(lines)!, in: CGRect(x: 0, y: 300, width: 612, height: 459))
            type([stamp], from: 40)
        case .blank: break
        }
        context.endPDFPage()
    }
    context.closePDF()
    return data as Data
}

/// A stand-in for the helper: `check` is its answer to the sandbox check, `body` what it does with a file.
func executableScript(_ fixture: Fixture, _ body: String, check: String = "confined") -> String {
    let path = fixture.directory.appendingPathComponent("worker-\(UUID().uuidString)").path
    FileManager.default.createFile(atPath: path, contents: Data("#!/bin/sh\n[ \"$1\" = check-worker-sandbox ] && { echo '\(check)'; exit 0; }\n\(body)\n".utf8), attributes: [.posixPermissions: 0o755])
    return path
}

extension Fixture {
    var attachments: String { directory.appendingPathComponent("Attachments").path }

    func addAttachmentTables() {
        exec("CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, filename TEXT, uti TEXT, mime_type TEXT, transfer_state INTEGER DEFAULT 0, transfer_name TEXT, total_bytes INTEGER DEFAULT 0)")
        exec("CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER, UNIQUE(message_id, attachment_id))")
        try! FileManager.default.createDirectory(atPath: attachments, withIntermediateDirectories: true)
    }

    static func withAttachments() -> Fixture {
        let fixture = Fixture.standard()
        fixture.addAttachmentTables()
        return fixture
    }

    @discardableResult
    func file(_ relative: String, _ data: Data) -> String {
        let path = attachments + "/" + relative
        try! FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        try! data.write(to: URL(fileURLWithPath: path))
        return path
    }

    func attach(_ rowid: Int64, to message: Int64, path: String?, name: String = "image.png", mime: String = "image/png", uti: String = "public.png", state: Int = 5) {
        let filename = path.map { "'\($0)'" } ?? "NULL"
        exec("INSERT INTO attachment (ROWID, guid, filename, uti, mime_type, transfer_state, transfer_name, total_bytes) VALUES (\(rowid), 'ATT-\(rowid)', \(filename), '\(uti)', '\(mime)', \(state), '\(name)', 10)")
        link(rowid, to: message)
    }

    func link(_ rowid: Int64, to message: Int64) {
        exec("INSERT INTO message_attachment_join (message_id, attachment_id) VALUES (\(message), \(rowid)); UPDATE message SET cache_has_attachments = 1 WHERE ROWID = \(message)")
    }
}

func attachmentTarget(_ thread: String, _ message: Int64, _ attachment: Int64, _ extra: String = "") -> String {
    "/v1/imessage/attachment-text?thread_id=\(thread)&message_id=GUID-\(message)&attachment_id=ATT-\(attachment)\(extra)"
}

func fileTarget(_ thread: String, _ message: Int64, _ attachment: Int64, _ extra: String = "") -> String {
    "/v1/imessage/attachment-file?thread_id=\(thread)&message_id=GUID-\(message)&attachment_id=ATT-\(attachment)\(extra)"
}

extension HTTPResponse {
    func header(_ name: String) -> String? { extraHeaders.first { $0.0 == name }?.1 }
}

struct Answer {
    let status: Int
    let body: [String: Any]
    var code: String? { body["code"] as? String }
    var data: [String: Any] { body["data"] as? [String: Any] ?? [:] }
    var pages: [[String: Any]] { data["pages"] as? [[String: Any]] ?? [] }
    var texts: [String] { pages.map { $0["text"] as? String ?? "?" } }
    var methods: [String] { pages.map { $0["method"] as? String ?? "?" } }
}

func ask(_ router: Router, _ target: String) -> Answer {
    let routed = send(router, request(target, auth: "Bearer \(attachmentToken)"))
    return Answer(status: routed.response.status, body: json(routed))
}
