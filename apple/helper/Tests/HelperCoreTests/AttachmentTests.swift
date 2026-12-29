import CoreGraphics
import CoreText
import Darwin
import Foundation
import ImageIO
import PDFKit
import Testing
import UniformTypeIdentifiers
@testable import HelperCore

let friend = "%2B15550100"
let group = "chat900001"

@Suite(.serialized) struct AttachmentTests {
    @Test func listsOneMessagesAttachmentsAndLeavesThreadsUnchanged() {
        let fixture = Fixture.withAttachments()
        fixture.attach(1, to: 1, path: fixture.file("a/1/image.png", Data([1])))
        fixture.attach(2, to: 1, path: nil, name: "second.pdf", mime: "application/pdf", uti: "com.adobe.pdf")
        let r = attachmentRouter(fixture)
        let list = "/v1/imessage/attachments?thread_id="
        let first = ask(r, "\(list)\(friend)&message_id=GUID-1").body["data"] as? [[String: Any]] ?? []
        #expect(first.map { $0["id"] as? String } == ["ATT-1", "ATT-2"])
        #expect(first.last?["name"] as? String == "second.pdf")
        #expect(first.last?["mime_type"] as? String == "application/pdf")
        #expect(!String(describing: first).contains(fixture.attachments))
        #expect(ask(r, "\(list)\(friend)&message_id=GUID-2").code == "attachment_not_found")
        #expect(ask(r, "\(list)\(group)&message_id=GUID-1").code == "attachment_not_found")
        #expect(ask(r, "\(list)\(friend)").code == "bad_param")
        let thread = send(r, request("/v1/imessage/thread?thread_id=\(friend)"))
        #expect(!String(decoding: thread.response.body, as: UTF8.self).contains("ATT-1"))
    }

    @Test func databasesWithoutAttachmentTablesStillReadMessages() {
        let fixture = Fixture.standard()
        let r = attachmentRouter(fixture)
        #expect(ask(r, "/v1/imessage/thread?thread_id=\(friend)").status == 200)
        #expect(sources(send(r, request("/v1/sources"))).first?["state"] as? String == "ok")
        #expect(ask(r, attachmentTarget(friend, 1, 1)).code == "schema_mismatch")
    }

    @Test func sameFileNameInTwoMessagesReadsTheRightFile() {
        let fixture = Fixture.withAttachments()
        fixture.attach(1, to: 1, path: fixture.file("a/1/image.png", png(["Hotel Alpha"])))
        fixture.attach(2, to: 2, path: fixture.file("b/2/image.png", png(["Flight Bravo"])))
        let r = attachmentRouter(fixture)
        let first = ask(r, attachmentTarget(friend, 1, 1)), second = ask(r, attachmentTarget(friend, 2, 2))
        #expect(first.texts == ["Hotel Alpha"])
        #expect(second.texts == ["Flight Bravo"])
        #expect(first.data["sha256"] as? String != second.data["sha256"] as? String)
        #expect(first.data["message_id"] as? String == "GUID-1")
        #expect(first.data["attachment_id"] as? String == "ATT-1")
        #expect(first.data["type"] as? String == "public.png")
        #expect(first.data["method"] as? String == "vision")
        #expect(first.data["page_count"] as? Int == 1)
        #expect(first.data["bytes"] as? Int == png(["Hotel Alpha"]).count)
    }

    @Test func sameFileSentTwiceKeepsSeparateIds() {
        let fixture = Fixture.withAttachments()
        let picture = png(["Same Ticket"])
        fixture.attach(1, to: 1, path: fixture.file("a/1/ticket.png", picture))
        fixture.attach(2, to: 2, path: fixture.file("b/2/ticket.png", picture))
        let r = attachmentRouter(fixture)
        let first = ask(r, attachmentTarget(friend, 1, 1)), second = ask(r, attachmentTarget(friend, 2, 2))
        #expect(first.data["sha256"] as? String == second.data["sha256"] as? String)
        #expect(second.data["message_id"] as? String == "GUID-2")
        #expect(second.data["attachment_id"] as? String == "ATT-2")
        #expect(ask(r, attachmentTarget(friend, 1, 2)).code == "attachment_not_found")
    }

    @Test func refusesNeighboursOtherThreadsAndRetractedMessages() {
        let fixture = Fixture.withAttachments()
        let path = fixture.file("a/1/image.png", png(["Secret"]))
        fixture.attach(6, to: 6, path: path)
        fixture.attach(12, to: 12, path: path)
        let r = attachmentRouter(fixture)
        for target in [attachmentTarget(group, 7, 6), attachmentTarget(friend, 6, 6), attachmentTarget("%2B15559999", 6, 6),
                       attachmentTarget(group, 6, 99), attachmentTarget("test@example.invalid", 12, 12)] {
            let answer = ask(r, target)
            #expect(answer.status == 404, "\(target)")
            #expect(answer.code == "attachment_not_found")
        }
        #expect(ask(r, attachmentTarget(group, 6, 6)).texts == ["Secret"])
    }

    @Test func refusesPathsOutsideTheAttachmentsFolder() {
        let fixture = Fixture.withAttachments()
        let outside = fixture.directory.appendingPathComponent("Attachments-other")
        try! FileManager.default.createDirectory(at: outside, withIntermediateDirectories: true)
        try! png(["Outside"]).write(to: outside.appendingPathComponent("x.png"))
        let paths = ["/etc/hosts", "~/Documents/x.png", fixture.path, fixture.attachments + "/../chat.db", outside.path + "/x.png",
                     fixture.attachments, "~/Library/Messages/Attachments/../chat.db", "relative.png"]
        for (index, path) in paths.enumerated() { fixture.attach(Int64(index + 1), to: 1, path: path) }
        let r = attachmentRouter(fixture)
        for index in paths.indices {
            #expect(ask(r, attachmentTarget(friend, 1, Int64(index + 1))).code == "attachment_refused", "\(paths[index])")
        }
        #expect(AttachmentFile.relativePath("~/Library/Messages/Attachments/ab/x.png", root: "/r/Attachments") == "ab/x.png")
    }

    @Test func refusesSymlinksFoldersAndPipes() {
        let fixture = Fixture.withAttachments()
        let real = fixture.file("real/image.png", png(["Real"]))
        let link = fixture.attachments + "/link.png", linkedFolder = fixture.attachments + "/linked", fifo = fixture.attachments + "/pipe.png"
        symlink(real, link)
        symlink(fixture.attachments + "/real", linkedFolder)
        mkfifo(fifo, 0o600)
        fixture.attach(1, to: 1, path: link)
        fixture.attach(2, to: 1, path: linkedFolder + "/image.png")
        fixture.attach(3, to: 1, path: fixture.attachments + "/real")
        fixture.attach(4, to: 1, path: fifo)
        let r = attachmentRouter(fixture)
        for id in 1...4 { #expect(ask(r, attachmentTarget(friend, 1, Int64(id))).code == "attachment_refused", "\(id)") }
    }

    @Test func eachFileFailureHasItsOwnCode() {
        let fixture = Fixture.withAttachments()
        let locked = fixture.file("locked.png", png(["Locked"]))
        chmod(locked, 0)
        fixture.attach(1, to: 1, path: fixture.attachments + "/gone.png")
        fixture.attach(2, to: 1, path: nil, state: 0)
        fixture.attach(3, to: 1, path: fixture.attachments + "/pending.png", state: 0)
        fixture.attach(4, to: 1, path: locked)
        fixture.attach(5, to: 1, path: fixture.file("clip.mov", Data("not a picture".utf8)))
        fixture.attach(6, to: 1, path: fixture.file("broken.pdf", Data("%PDF-1.7 broken".utf8)))
        fixture.attach(7, to: 1, path: fixture.file("locked.pdf", pdf([.typed(["Private"])], password: "pw")))
        fixture.attach(8, to: 1, path: fixture.file("cut.png", png(["Cut"]).prefix(60)))
        let r = attachmentRouter(fixture)
        let expected: [(Int64, Int, String)] = [
            (1, 410, "attachment_missing"), (2, 409, "attachment_not_downloaded"), (3, 409, "attachment_not_downloaded"), (4, 503, "attachment_access_denied"),
            (5, 415, "attachment_unsupported_type"), (6, 422, "attachment_unreadable"), (7, 422, "attachment_password_protected"), (8, 422, "attachment_unreadable"),
        ]
        for (id, status, code) in expected {
            let answer = ask(r, attachmentTarget(friend, 1, id))
            #expect(answer.status == status, "\(id)")
            #expect(answer.code == code, "\(id)")
            #expect(answer.body["retryable"] as? Bool == false)
            #expect(answer.body["data"] == nil)
        }
    }

    @Test func aFileLeftInICloudIsNotDownloadedOrRead() {
        var info = stat()
        info.st_mode = S_IFREG | 0o600
        info.st_size = 10
        #expect(AttachmentFile.problem(info: info, maxBytes: 100) == nil)
        info.st_flags = UInt32(SF_DATALESS)
        #expect(AttachmentFile.problem(info: info, maxBytes: 100) == .attachmentNotDownloaded)
        #expect(AttachmentFile.problem(errno: EDEADLK, transferState: 5) == .attachmentNotDownloaded)
    }

    @Test func aBlankPictureIsAnAnswerNotAFailure() {
        let fixture = Fixture.withAttachments()
        fixture.attach(1, to: 1, path: fixture.file("blank.png", png([])))
        let answer = ask(attachmentRouter(fixture), attachmentTarget(friend, 1, 1))
        #expect(answer.status == 200)
        #expect(answer.pages.first?["text_status"] as? String == "no_text")
    }

    @Test func recognitionThatCannotRunIsNotReportedAsNoText() throws {
        let blank = try #require(SelfTest.picture([]))
        #expect(try Worker.recognize(blank).isEmpty)
        #expect(throws: Worker.WorkerError.self) { try Worker.recognize(blank, works: { false }) }
        #expect(try Worker.recognize(try #require(SelfTest.picture(["Gate B22"])), works: { false }) == "Gate B22")
        #expect(Extractor.problem(.recognition, limits: ExtractLimits()).code == "attachment_extract_failed")
    }

    @Test func longPDFsResumePageByPage() {
        let fixture = Fixture.withAttachments()
        let long = (1...12).map { "Typed line \($0) of the made-up itinerary" }
        let document = pdf([.typed(long), .scan(["Scanned Page Two"]), .stampedScan(stamp: "Scanned with a phone", ["Room 4471 Harbor View"]), .blank, .typed(["Short last page"])])
        fixture.attach(1, to: 1, path: fixture.file("trip.pdf", document), name: "trip.pdf", mime: "application/pdf", uti: "com.adobe.pdf")
        let r = attachmentRouter(fixture)
        let first = ask(r, attachmentTarget(friend, 1, 1, "&max_pages=2"))
        #expect(first.data["page_count"] as? Int == 5)
        #expect(first.methods == ["pdf_text", "vision"])
        #expect(first.data["method"] as? String == "pdf_text+vision")
        #expect(first.texts.first?.contains("Typed line 12") == true)
        #expect(first.texts.last == "Scanned Page Two")
        #expect(first.data["next_page"] as? Int == 3)
        #expect((first.body["meta"] as? [String: Any])?["complete"] as? Bool == false)
        let digest = first.data["sha256"] as! String
        let rest = ask(r, attachmentTarget(friend, 1, 1, "&page=3&max_pages=20&sha256=\(digest)"))
        #expect(rest.pages.map { $0["page"] as? Int } == [3, 4, 5])
        #expect(rest.texts.first?.contains("Room 4471 Harbor View") == true)
        #expect(rest.pages.map { $0["text_status"] as? String } == ["ok", "no_text", "ok"])
        #expect(rest.texts.last == "Short last page")
        #expect(rest.data["next_page"] == nil)
        #expect((rest.body["meta"] as? [String: Any])?["complete"] as? Bool == true)
        #expect(ask(r, attachmentTarget(friend, 1, 1, "&page=6")).code == "bad_param")
        #expect(ask(r, attachmentTarget(friend, 1, 1, "&page=2&sha256=\(String(repeating: "0", count: 64))")).code == "attachment_changed")
    }

    @Test func readsRotatedPhotosTallScreenshotsAndMultiPageTIFF() {
        let fixture = Fixture.withAttachments()
        let upright = SelfTest.picture(["Gate B22 Boarding"])!
        let sideways = CGContext(data: nil, width: 900, height: 1200, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
        sideways.translateBy(x: 900, y: 0)
        sideways.rotate(by: .pi / 2)
        sideways.draw(upright, in: CGRect(x: 0, y: 0, width: 1200, height: 900))
        fixture.attach(1, to: 1, path: fixture.file("photo.jpg", SelfTest.encode([sideways.makeImage()!], as: .jpeg, properties: [kCGImagePropertyOrientation: 6])!))
        let lines = (1...140).map { "Row number \($0) of 140" }
        fixture.attach(2, to: 1, path: fixture.file("tall.png", SelfTest.encode([SelfTest.picture(lines, height: 11_500)!], as: .png)!))
        fixture.attach(3, to: 1, path: fixture.file("fax.tiff", SelfTest.encode([SelfTest.picture(["Fax one"])!, SelfTest.picture(["Fax two"])!], as: .tiff)!))
        let turned = PDFDocument(data: pdf([.scan(["Sideways scan 88"])]))!
        turned.page(at: 0)!.rotation = 90
        fixture.attach(4, to: 1, path: fixture.file("turned.pdf", turned.dataRepresentation()!))
        let r = attachmentRouter(fixture)
        #expect(ask(r, attachmentTarget(friend, 1, 4)).methods == ["vision"])
        #expect(ask(r, attachmentTarget(friend, 1, 1)).texts == ["Gate B22 Boarding"])
        #expect(ask(r, attachmentTarget(friend, 1, 2)).texts.first?.components(separatedBy: "\n") == lines)
        #expect(ask(r, attachmentTarget(friend, 1, 3)).texts == ["Fax one", "Fax two"])
    }

    @Test func enforcesSizeAndPixelLimits() {
        let fixture = Fixture.withAttachments()
        fixture.attach(1, to: 1, path: fixture.file("image.png", png(["Large"])))
        var small = patientLimits()
        small.maxBytes = 100
        #expect(ask(attachmentRouter(fixture, limits: small), attachmentTarget(friend, 1, 1)).code == "attachment_too_large")
        var few = patientLimits()
        few.maxPixels = 1000
        let answer = ask(attachmentRouter(fixture, limits: few), attachmentTarget(friend, 1, 1))
        #expect(answer.status == 413)
        #expect(answer.code == "attachment_too_large")
        #expect(ask(attachmentRouter(fixture), attachmentTarget(friend, 1, 1, "&max_pages=21")).code == "bad_param")
    }

    @Test func aPageThatCannotBeReadKeepsThePagesBeforeIt() {
        let fixture = Fixture.withAttachments()
        fixture.attach(1, to: 1, path: fixture.file("fax.tiff", SelfTest.encode([SelfTest.picture(["Fax one"])!, SelfTest.picture(["Fax two"], height: 1800)!], as: .tiff)!))
        var limits = patientLimits()
        limits.maxPixels = 1_500_000
        let r = attachmentRouter(fixture, limits: limits)
        let answer = ask(r, attachmentTarget(friend, 1, 1))
        #expect(answer.status == 200)
        #expect(answer.texts == ["Fax one"])
        #expect(answer.data["next_page"] as? Int == 2)
        #expect((answer.body["meta"] as? [String: Any])?["complete"] as? Bool == false)
        #expect(ask(r, attachmentTarget(friend, 1, 1, "&page=2")).code == "attachment_too_large")
    }

    @Test func timeoutsStopTheWorkerAndKeepFinishedPages() {
        let fixture = Fixture.withAttachments()
        fixture.attach(1, to: 1, path: fixture.file("image.png", png(["Slow"])))
        var quick = ExtractLimits()
        quick.hardSeconds = 1
        let stuck = attachmentRouter(fixture, worker: executableScript(fixture, "exec sleep 30"), limits: quick)
        let started = Date()
        let answer = ask(stuck, attachmentTarget(friend, 1, 1))
        #expect(answer.status == 504)
        #expect(answer.code == "attachment_timeout")
        #expect(answer.body["retryable"] as? Bool == true)
        #expect(Date().timeIntervalSince(started) < 10)
        let header = #"{"type":"com.adobe.pdf","pageCount":9}"#
        let page = #"{"page":{"page":1,"method":"pdf_text","text":"done","textStatus":"ok","truncated":false}}"#
        let partial = ask(attachmentRouter(fixture, worker: executableScript(fixture, "echo '\(header)'\necho '\(page)'\nexec sleep 30"), limits: quick), attachmentTarget(friend, 1, 1))
        #expect(partial.status == 200)
        #expect(partial.texts == ["done"])
        #expect(partial.data["next_page"] as? Int == 2)
        #expect(ask(attachmentRouter(fixture, worker: executableScript(fixture, "exit 9")), attachmentTarget(friend, 1, 1)).code == "attachment_extract_failed")
    }

    @Test func aFileThatNeedsTooMuchMemoryIsStopped() {
        let fixture = Fixture.withAttachments()
        fixture.attach(1, to: 1, path: fixture.file("image.png", png(["Huge"])))
        var limits = ExtractLimits()
        limits.maxMemory = 150_000_000
        let started = Date()
        let answer = ask(attachmentRouter(fixture, worker: executableScript(fixture, "exec /usr/bin/perl -e '$n = 300_000_000; $x = \"a\" x $n; sleep 30'"), limits: limits), attachmentTarget(friend, 1, 1))
        #expect(answer.code == "attachment_too_large")
        #expect((answer.body["detail"] as? String)?.contains("memory") == true)
        #expect(Date().timeIntervalSince(started) < 20)
    }

    @Test func turningItOffDuringAReadReturnsNoText() {
        let fixture = Fixture.withAttachments()
        fixture.attach(1, to: 1, path: fixture.file("image.png", png(["Late"])))
        let started = fixture.directory.appendingPathComponent("started").path
        let header = #"{"type":"public.png","pageCount":1}"#
        let page = #"{"page":{"page":1,"method":"vision","text":"done","textStatus":"ok","truncated":false}}"#
        let program = executableScript(fixture, "/usr/bin/touch '\(started)'\necho '\(header)'\necho '\(page)'")
        #expect(ask(attachmentRouter(fixture, worker: program), attachmentTarget(friend, 1, 1)).texts == ["done"])
        try! FileManager.default.removeItem(atPath: started)
        let routed = send(attachmentRouter(fixture, worker: program, allowed: { !FileManager.default.fileExists(atPath: started) }),
                          request(attachmentTarget(friend, 1, 1), auth: "Bearer \(attachmentToken)"))
        #expect(FileManager.default.fileExists(atPath: started))
        #expect(code(routed) == "attachments_not_allowed")
        #expect(!String(decoding: routed.response.body, as: UTF8.self).contains("done"))
    }

    @Test func aGapOrACutPageIsNeverComplete() {
        let fixture = Fixture.withAttachments()
        fixture.attach(1, to: 1, path: fixture.file("image.png", png(["Gap"])))
        func line(_ page: Int) -> String { #"{"page":{"page":\#(page),"method":"pdf_text","text":"p\#(page)","textStatus":"ok","truncated":false}}"# }
        let script = "echo '{\"type\":\"com.adobe.pdf\",\"pageCount\":3}'\necho '\(line(1))'\necho garbled\necho '\(line(3))'"
        let gap = ask(attachmentRouter(fixture, worker: executableScript(fixture, script)), attachmentTarget(friend, 1, 1))
        #expect(gap.texts == ["p1"])
        #expect(gap.data["next_page"] as? Int == 2)
        #expect((gap.body["meta"] as? [String: Any])?["complete"] as? Bool == false)
        fixture.attach(2, to: 1, path: fixture.file("long.pdf", pdf([.typed((1...12).map { "Typed line \($0) of the made-up itinerary" })])))
        var short = patientLimits()
        short.maxPageCharacters = 250
        let cut = ask(attachmentRouter(fixture, limits: short), attachmentTarget(friend, 1, 2))
        #expect(cut.pages.first?["truncated"] as? Bool == true)
        #expect((cut.body["meta"] as? [String: Any])?["complete"] as? Bool == false)
    }

    @Test func listedAttachmentsCanBeReadWhenRetractionIsNull() {
        let fixture = Fixture.withAttachments()
        fixture.attach(1, to: 1, path: fixture.file("image.png", png(["Null date"])))
        fixture.exec("UPDATE message SET date_retracted = NULL WHERE ROWID = 1")
        #expect(ask(attachmentRouter(fixture), attachmentTarget(friend, 1, 1)).texts == ["Null date"])
    }

    @Test func anUnsentMessageIsRefusedAndAnEditedOneIsRead() {
        let fixture = Fixture.withAttachments()
        let path = fixture.file("image.png", png(["Still here"]))
        fixture.message(20, chat: 1, text: nil, date: minutes(20), handle: 1, edited: minutes(21))
        fixture.message(21, chat: 1, text: nil, body: archive("\u{FFFC}new words"), date: minutes(22), handle: 1, edited: minutes(23))
        fixture.message(22, chat: 1, text: nil, date: minutes(24), handle: 1)
        for id in [20, 21, 22] as [Int64] { fixture.attach(id, to: id, path: path) }
        let r = attachmentRouter(fixture)
        #expect(ask(r, attachmentTarget(friend, 20, 20)).code == "attachment_not_found")
        #expect(ask(r, "/v1/imessage/attachments?thread_id=\(friend)&message_id=GUID-20").code == "attachment_not_found")
        #expect(ask(r, attachmentTarget(friend, 21, 21)).texts == ["Still here"])
        #expect(ask(r, attachmentTarget(friend, 22, 22)).texts == ["Still here"])
    }

    @Test func aLinkedAttachmentsFolderIsRefused() {
        let fixture = Fixture.withAttachments()
        try! FileManager.default.removeItem(atPath: fixture.attachments)
        symlink(fixture.directory.path, fixture.attachments)
        fixture.attach(1, to: 1, path: fixture.attachments + "/chat.db")
        let answer = ask(attachmentRouter(fixture), attachmentTarget(friend, 1, 1))
        #expect(answer.status >= 400)
        #expect(answer.code != "attachment_unsupported_type")
        #expect(answer.body["data"] == nil)
    }

    @Test func theWorkerCannotReachFilesTheNetworkOrOtherServices() {
        #expect(SelfTest.run(executable: workerPath) == nil)
    }

    @Test func theSandboxCheckTouchesOnlyTheSelfTestsOwnFile() throws {
        func check(_ file: String) throws -> (status: Int32, output: String) {
            let process = try Worker.process(executable: workerPath, arguments: ["check-worker-sandbox", file, "9"])
            let output = Pipe()
            process.standardOutput = output
            process.standardError = output
            try process.run()
            let text = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
            process.waitUntilExit()
            return (process.terminationStatus, text)
        }
        let fixture = Fixture()
        let secret = fixture.directory.appendingPathComponent("secret").path
        try Data("private".utf8).write(to: URL(fileURLWithPath: secret))
        setxattr(secret, Worker.checkAttribute, "1", 1, 0, 0)
        #expect(try check(secret).status == 64)
        let id = UUID()
        symlink(secret, Worker.checkFile(id))
        defer { unlink(Worker.checkFile(id)) }
        let linked = try check(id.uuidString)
        #expect(linked.status == 1)
        #expect(linked.output.contains("the check could not run"))
        #expect(try FileManager.default.contentsOfDirectory(atPath: Worker.home).allSatisfy { !$0.hasPrefix("check-") })
    }

    @Test func everySaveChangesTheConfigsStampAlsoWithTheSameContent() throws {
        let fixture = Fixture()
        let path = fixture.directory.appendingPathComponent("config.json").path
        #expect(Config.stamp(path: path) == nil)
        let config = Config(port: 8792, tokens: [])
        try config.write(path: path)
        let first = Config.stamp(path: path), content = FileManager.default.contents(atPath: path)
        #expect(first != nil)
        #expect(Config.stamp(path: path) == first)
        try config.write(path: path)
        #expect(FileManager.default.contents(atPath: path) == content)
        #expect(Config.stamp(path: path) != first)
    }

    @Test func theInstalledAppReadsAttachmentsFromItsOwnCopyOfTheProgram() {
        #expect(Worker.program(of: "/Users/someone/Applications/GBrain Helper.app/Contents/MacOS/gbrain-apple-helper")
            == "/Users/someone/Applications/GBrain Helper.app/Contents/Helpers/gbrain-attachment-reader")
        #expect(Worker.program(of: workerPath) == workerPath)
    }

    @Test func workerSandboxAllowsOnlySystemFilesAndItsOwnFolder() {
        let profile = Worker.sandboxProfile(executable: "/Users/someone/bin/helper", home: "/Users/someone/Library/Caches/io.example.attachments")
        #expect(profile.contains("(deny file*)\n"))
        #expect(profile.contains("(allow file* (subpath \"/Users/someone/Library/Caches/io.example.attachments\"))"))
        #expect(profile.hasSuffix("(deny file-write* (literal \"/Users/someone/Library/Caches/io.example.attachments\"))"))
        #expect(!profile.contains("Messages"))
        #expect(Worker.home.hasSuffix("/Library/Caches/io.gbrain.apple-helper.attachments"))
    }

    @Test func theWorkersFolderMustBeAPlainFolder() throws {
        let fixture = Fixture()
        let real = fixture.directory.appendingPathComponent("real"), link = fixture.directory.appendingPathComponent("link"), file = fixture.directory.appendingPathComponent("file")
        try FileManager.default.createDirectory(at: real, withIntermediateDirectories: false)
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: real)
        try Data("x".utf8).write(to: file)
        #expect(Worker.plainFolder(real.path)?.hasSuffix("/real") == true)
        for path in [link.path, file.path, real.path + "/missing"] { #expect(Worker.plainFolder(path) == nil) }
    }

    @Test(arguments: [CGFloat(0), CGFloat(1)]) func readsTextOnASeeThroughBackground(gray: CGFloat) throws {
        let context = try #require(CGContext(data: nil, width: 1200, height: 400, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        let attributes: [NSAttributedString.Key: Any] = [NSAttributedString.Key(kCTFontAttributeName as String): CTFontCreateWithName("Helvetica" as CFString, 60, nil),
                                                         NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(red: gray, green: gray, blue: gray, alpha: 1)]
        context.textPosition = CGPoint(x: 60, y: 180)
        CTLineDraw(CTLineCreateWithAttributedString(NSAttributedString(string: "Boarding gate fourteen", attributes: attributes)), context)
        let picture = try #require(context.makeImage())
        let image = try #require(SelfTest.encode([picture], as: .png))
        let result = try Extractor(executable: workerPath, limits: patientLimits()).extract(image, page: 1, maxPages: 1)
        #expect(result.pages.first?.text == "Boarding gate fourteen")
    }

    @Test func noFileIsParsedWhenTheSandboxDoesNotHold() {
        let fixture = Fixture.withAttachments()
        let parsed = fixture.directory.appendingPathComponent("parsed").path
        for (check, reads) in [("confined", true), ("reads files", false), ("", false)] {
            try? FileManager.default.removeItem(atPath: parsed)
            let program = executableScript(fixture, "/usr/bin/touch '\(parsed)'", check: check)
            #expect(throws: Problem.self) { try Extractor(executable: program).extract(Data([1]), page: 1, maxPages: 1) }
            #expect(FileManager.default.fileExists(atPath: parsed) == reads)
        }
    }

    @Test func readsOneAttachmentAtATime() {
        let fixture = Fixture.withAttachments()
        fixture.attach(1, to: 1, path: fixture.file("image.png", png(["Busy"])))
        let r = attachmentRouter(fixture)
        let gate = r.settings.attachments!.extractor.gate
        gate.lock()
        try? FileManager.default.removeItem(atPath: fixture.attachments + "/image.png")
        let answer = ask(r, attachmentTarget(friend, 1, 1))
        gate.unlock()
        #expect(answer.status == 503)
        #expect(answer.code == "attachment_busy")
    }

    @Test func anyTypeComesBackUnchangedAndInPieces() throws {
        let fixture = Fixture.withAttachments()
        let clip = Data((0..<(AttachmentReader.maxPiece + 1000)).map { UInt8(truncatingIfNeeded: $0 &* 31 ^ $0 >> 8) })
        let path = fixture.file("clip.mov", clip)
        fixture.attach(1, to: 1, path: path, name: "clip.mov", mime: "video/quicktime", uti: "com.apple.quicktime-movie")
        fixture.attach(2, to: 1, path: fixture.file("empty.caf", Data()))
        let r = attachmentRouter(fixture, worker: "/nonexistent")
        func piece(_ id: Int64, _ extra: String = "") -> Routed { send(r, request(fileTarget(friend, 1, id, extra), auth: "Bearer \(attachmentToken)")) }
        let first = piece(1)
        #expect(first.response.status == 200)
        #expect(first.response.contentType == "application/octet-stream")
        #expect(first.response.header("X-Attachment-Bytes") == String(clip.count))
        #expect(first.route == AttachmentReader.fileRoute)
        let version = try #require(first.response.header("X-Attachment-Version"))
        let rest = piece(1, "&offset=\(first.response.body.count)&version=\(version)")
        #expect(rest.response.body.count == 1000)
        #expect(Data(first.response.body + rest.response.body) == clip)
        #expect(Data(piece(1, "&offset=5&length=7&version=\(version)").response.body) == clip[5..<12])
        #expect(piece(1, "&offset=\(clip.count)&version=\(version)").response.body.isEmpty)
        #expect(piece(2).response.status == 200 && piece(2).response.body.isEmpty)
        for extra in ["&offset=5", "&offset=\(clip.count + 1)&version=\(version)", "&offset=-1", "&length=0", "&length=\(AttachmentReader.maxPiece + 1)", "&offset=9223372036854775808"] {
            #expect(code(piece(1, extra)) == "bad_param", "\(extra)")
        }
        #expect(code(piece(1, "&offset=9223372036854775807&length=8&version=\(version)")) == "bad_param")
        try Data(clip.reversed()).write(to: URL(fileURLWithPath: path))
        #expect(code(piece(1, "&offset=5&version=\(version)")) == "attachment_changed")
        #expect(Data(piece(1, "&length=3").response.body) == Data(clip.reversed().prefix(3)))
    }

    @Test func aLivePhotosClipComesWithItsPicture() throws {
        let fixture = Fixture.withAttachments()
        let picture = Data(repeating: 1, count: 300), clip = Data((0..<2000).map { UInt8($0 % 251) })
        func photo(_ rowid: Int64, _ name: String, _ ending: String, message: Int64 = 1, listed: Int = 2300) -> String {
            fixture.attach(rowid, to: message, path: fixture.file("\(name)/IMG_1.HEIC", picture), name: "IMG_1.HEIC", mime: "image/heic", uti: "public.heic")
            fixture.exec("UPDATE attachment SET total_bytes = \(listed) WHERE ROWID = \(rowid)")
            return fixture.file("\(name)/IMG_1.\(ending)", clip)
        }
        let path = photo(1, "upper", "MOV")
        _ = photo(2, "lower", "mov")
        let r = attachmentRouter(fixture, worker: "/nonexistent")
        let listed = ask(r, "/v1/imessage/attachments?thread_id=\(friend)&message_id=GUID-1").body["data"] as? [[String: Any]] ?? []
        #expect(listed.map { $0["live_photo_bytes"] as? Int } == [2000, 2000])
        #expect(listed.map { $0["bytes"] as? Int } == [2300, 2300])
        func piece(_ id: Int64, _ extra: String = "") -> Routed { send(r, request(fileTarget(friend, 1, id, extra), auth: "Bearer \(attachmentToken)")) }
        #expect(Data(piece(1).response.body) == picture)
        #expect(Data(piece(2, "&part=live_photo").response.body) == clip)
        let first = piece(1, "&part=live_photo&length=1500").response
        #expect(first.header("X-Attachment-Bytes") == "2000")
        let version = try #require(first.header("X-Attachment-Version"))
        #expect(Data(first.body + piece(1, "&part=live_photo&offset=1500&version=\(version)").response.body) == clip)
        #expect(code(piece(1, "&offset=1&version=\(version)")) == "attachment_changed")
        #expect(code(piece(1, "&part=other")) == "bad_param")
        try clip.dropLast().write(to: URL(fileURLWithPath: path))
        #expect(code(piece(1, "&part=live_photo&offset=1500&version=\(version)")) == "live_photo_not_found")
    }

    @Test func onlyTheClipThatMessagesCountedIsServed() {
        let fixture = Fixture.withAttachments()
        let picture = Data(repeating: 1, count: 300), clip = Data(repeating: 2, count: 2000)
        func photo(_ rowid: Int64, message: Int64 = 1, listed: Int = 2300, picture name: String = "IMG_1.HEIC", clip other: String? = "IMG_1.MOV") {
            fixture.attach(rowid, to: message, path: fixture.file("\(rowid)/\(name)", picture))
            fixture.exec("UPDATE attachment SET total_bytes = \(listed) WHERE ROWID = \(rowid)")
            if let other { fixture.file("\(rowid)/\(other)", clip) }
        }
        photo(1, listed: 300)
        photo(2, listed: 2301)
        photo(3, clip: "IMG_2.MOV")
        photo(4, clip: "IMG_1.MP4")
        photo(5, clip: nil)
        photo(6, message: 6)
        photo(7, clip: nil)
        symlink(fixture.file("elsewhere/IMG_1.MOV", clip), fixture.attachments + "/7/IMG_1.MOV")
        photo(8, clip: nil)
        try! FileManager.default.removeItem(atPath: fixture.attachments + "/8/IMG_1.HEIC")
        fixture.file("8/IMG_1.MOV", clip)
        fixture.attach(9, to: 1, path: fixture.file("9/clip.mov", clip), name: "clip.mov", mime: "video/quicktime")
        fixture.exec("UPDATE attachment SET total_bytes = 2000 WHERE ROWID = 9")
        photo(12, message: 12)
        fixture.attach(13, to: 1, path: fixture.attachments + "/1/../2/IMG_1.HEIC")
        let r = attachmentRouter(fixture)
        let expected: [(String, Int64, Int64, String)] = [
            (friend, 1, 1, "live_photo_not_found"), (friend, 1, 2, "live_photo_not_found"), (friend, 1, 3, "live_photo_not_found"), (friend, 1, 4, "live_photo_not_found"),
            (friend, 1, 5, "live_photo_not_found"), (friend, 1, 6, "attachment_not_found"), (friend, 6, 6, "attachment_not_found"), (friend, 1, 7, "attachment_refused"),
            (friend, 1, 8, "attachment_missing"), (friend, 1, 9, "live_photo_not_found"), ("test@example.invalid", 12, 12, "attachment_not_found"), (friend, 1, 13, "attachment_refused"),
        ]
        for (thread, message, attachment, code) in expected {
            #expect(ask(r, fileTarget(thread, message, attachment, "&part=live_photo")).code == code, "\(thread) \(message) \(attachment)")
        }
        #expect(send(r, request(fileTarget(group, 6, 6, "&part=live_photo"), auth: "Bearer \(attachmentToken)")).response.status == 200)
        let listed = ask(r, "/v1/imessage/attachments?thread_id=\(friend)&message_id=GUID-1").body["data"] as? [[String: Any]] ?? []
        #expect(listed.count == 8 + 1 && listed.allSatisfy { $0["live_photo_bytes"] == nil })
    }

    @Test func aFileIsRefusedLikeItsText() {
        let fixture = Fixture.withAttachments()
        let path = fixture.file("a/1/image.png", png(["Secret"])), link = fixture.attachments + "/link.png", linkedFolder = fixture.attachments + "/linked"
        let locked = fixture.file("locked.png", png(["Locked"]))
        chmod(locked, 0)
        symlink(path, link)
        symlink(fixture.attachments + "/a", linkedFolder)
        fixture.attach(1, to: 1, path: link)
        fixture.attach(2, to: 1, path: linkedFolder + "/1/image.png")
        fixture.attach(3, to: 1, path: fixture.path)
        fixture.attach(4, to: 1, path: fixture.attachments + "/a")
        fixture.attach(5, to: 1, path: fixture.attachments + "/../chat.db")
        fixture.attach(6, to: 6, path: path)
        fixture.attach(7, to: 1, path: fixture.attachments + "/gone.png")
        fixture.attach(8, to: 1, path: nil, state: 0)
        fixture.attach(9, to: 1, path: locked)
        fixture.attach(12, to: 12, path: path)
        let r = attachmentRouter(fixture)
        let expected: [(String, Int64, Int64, String)] = [
            (friend, 1, 1, "attachment_refused"), (friend, 1, 2, "attachment_refused"), (friend, 1, 3, "attachment_refused"), (friend, 1, 4, "attachment_refused"),
            (friend, 1, 5, "attachment_refused"), (friend, 1, 7, "attachment_missing"), (friend, 1, 8, "attachment_not_downloaded"), (friend, 1, 9, "attachment_access_denied"),
            (friend, 6, 6, "attachment_not_found"), (group, 7, 6, "attachment_not_found"), (friend, 1, 6, "attachment_not_found"), ("test@example.invalid", 12, 12, "attachment_not_found"),
        ]
        for (thread, message, attachment, code) in expected {
            #expect(ask(r, fileTarget(thread, message, attachment)).code == code, "\(thread) \(message) \(attachment)")
        }
        #expect(ask(r, "/v1/imessage/attachment-file?thread_id=\(friend)&message_id=GUID-1").code == "bad_param")
        #expect(send(r, request(fileTarget(group, 6, 6), auth: "Bearer \(attachmentToken)")).response.status == 200)
    }

    @Test func onlyANamedTokenOnThisMacMayReadAttachments() {
        let fixture = Fixture.withAttachments()
        fixture.attach(1, to: 1, path: fixture.file("image.png", png(["Private"])))
        let r = attachmentRouter(fixture)
        let named = "Bearer \(attachmentToken)"
        for target in [attachmentTarget(friend, 1, 1), fileTarget(friend, 1, 1), "/v1/imessage/attachments?thread_id=\(friend)&message_id=GUID-1"] {
            #expect(code(send(r, request(target))) == "attachments_not_allowed")
            #expect(code(send(r, request(target, auth: "Bearer \(statusToken)"))) == "insufficient_scope")
            #expect(code(send(r, request(target, auth: "Bearer wrong"))) == "unauthorized")
            #expect(code(send(r, request(target, auth: named), peer: tailnetPeer)) == "forbidden_source")
            #expect(code(send(r, request(target, auth: named, origin: "null"))) == "forbidden_origin")
            #expect(code(send(r, request(target, auth: named, host: "attacker.example:8792"))) == "forbidden_host")
            #expect(send(r, request(target, auth: named, method: "POST")).response.status == 405)
            #expect(code(send(attachmentRouter(fixture, enabled: []), request(target, auth: named))) == "source_disabled")
            let remote = attachmentRouter(fixture, listener: .tailnet(allowed: [tailnetPeer]))
            #expect(code(send(remote, request(target, auth: named), peer: tailnetPeer)) == "attachments_not_allowed")
        }
        #expect(ask(r, "/v1/imessage/attachment-text?thread_id=\(friend)&message_id=GUID-1").code == "bad_param")
        #expect(ask(r, "/v1/imessage/attachment-text?thread_id=\(friend)&attachment_id=ATT-1").code == "bad_param")
    }

    @Test func oneOtherMachineReadsAttachmentsAndNothingElse() {
        let fixture = Fixture.withAttachments()
        fixture.attach(1, to: 1, path: fixture.file("image.png", png(["Gate Fourteen"])))
        let named = "Bearer \(attachmentToken)"
        let door = attachmentRouter(fixture, listener: .tailnet(allowed: [tailnetPeer, strangerPeer]), onlyFrom: tailnetPeer)
        let loopback = attachmentRouter(fixture, onlyFrom: tailnetPeer)
        let list = "/v1/imessage/attachments?thread_id=\(friend)&message_id=GUID-1", text = attachmentTarget(friend, 1, 1)
        #expect(send(door, request(list, auth: named), peer: tailnetPeer).response.status == 200)
        let answer = json(send(door, request(text, auth: named), peer: tailnetPeer))
        #expect(((answer["data"] as? [String: Any])?["pages"] as? [[String: Any]])?.first?["text"] as? String == "Gate Fourteen")
        let whole = send(door, request(fileTarget(friend, 1, 1), auth: named), peer: tailnetPeer).response
        #expect(whole.status == 200 && Data(whole.body) == png(["Gate Fourteen"]))
        for target in [list, text, fileTarget(friend, 1, 1)] {
            #expect(code(send(door, request(target, auth: named), peer: strangerPeer)) == "attachments_not_allowed")
            #expect(code(send(door, request(target, auth: named), peer: loopbackPeer)) == "forbidden_source")
            #expect(code(send(door, request(target, auth: named), peer: macTailnet)) == "forbidden_source")
            #expect(code(send(door, request(target), peer: tailnetPeer)) == "attachments_not_allowed")
            #expect(code(send(door, request(target, auth: "Bearer wrong"), peer: tailnetPeer)) == "unauthorized")
            #expect(code(send(door, request(target, auth: nil), peer: tailnetPeer)) == "unauthorized")
            #expect(code(send(door, request(target, auth: named, origin: "null"), peer: tailnetPeer)) == "forbidden_origin")
            #expect(send(door, request(target, auth: named, method: "POST"), peer: tailnetPeer).response.status == 405)
            #expect(code(send(loopback, request(target, auth: named))) == "unauthorized")
            let off = attachmentRouter(fixture, listener: .tailnet(allowed: [tailnetPeer]), enabled: [], onlyFrom: tailnetPeer)
            #expect(code(send(off, request(target, auth: named), peer: tailnetPeer)) == "source_disabled")
        }
        for target in ["/health", "/v1/sources", "/v1/imessage/threads", "/v1/imessage/thread?thread_id=\(friend)"] {
            #expect(code(send(door, request(target, auth: named), peer: tailnetPeer)) == "not_found")
            if target != "/health" { #expect(code(send(loopback, request(target, auth: named))) == "unauthorized") }
        }
    }

    @Test func theOtherMachinesTokenReadsAndChangesNoContacts() {
        let contacts = ContactsHarness(), changes = WriteHarness()
        contacts.store.records = [person("id-a", "alice")]
        let grant = TokenGrant(name: "server", verifier: Token.verifier(fromHex: Token.hexDigest(attachmentToken))!, scopes: [AttachmentReader.scope], onlyFrom: tailnetPeer)
        let settings = RouterSettings(listener: .tailnet(allowed: [tailnetPeer]), liveGrants: { [grant] }, liveEnabled: { ["contacts", "imessage"] },
                                      sources: [contacts.source], version: "test", writer: changes.writer)
        let door = Router(settings: settings, localAddresses: { [macTailnet] }), named = "Bearer \(attachmentToken)"
        #expect(code(send(door, request(ContactsSource.route, auth: named), peer: tailnetPeer)) == "insufficient_scope")
        let body = changes.body("batch-far-1", by: "enrich", changes: [["key": "key-far-01", "op": "fill", "id": "a", "field": "organization", "value": "x"]])
        let write = door.handle(HTTPRequest(method: "POST", path: ContactsWriter.route, query: [:], headers: ["authorization": named, "host": tailnetHost], body: body),
                                peer: tailnetPeer, port: 8792, requestId: "r")
        #expect(code(write) == "insufficient_scope")
    }

    @Test func aReadFromAnotherMachineReturnsNothingOnceItIsTurnedOff() {
        let fixture = Fixture.withAttachments()
        fixture.attach(1, to: 1, path: fixture.file("image.png", png(["Too Late"])))
        var asked = 0
        let door = attachmentRouter(fixture, listener: .tailnet(allowed: [tailnetPeer]), onlyFrom: tailnetPeer) { asked += 1; return asked == 1 }
        let routed = send(door, request(attachmentTarget(friend, 1, 1), auth: "Bearer \(attachmentToken)"), peer: tailnetPeer)
        #expect(code(routed) == "attachments_not_allowed")
        #expect(!String(decoding: routed.response.body, as: UTF8.self).contains("Late"))
        asked = 0
        let file = send(door, request(fileTarget(friend, 1, 1), auth: "Bearer \(attachmentToken)"), peer: tailnetPeer)
        #expect(asked == 2)
        #expect(code(file) == "attachments_not_allowed")
        #expect(file.response.header("X-Attachment-Bytes") == nil)
    }

    @Test func anotherMachineNeedsATokenOfItsOwn() throws {
        let door = ListenSetting(tailnet: TailnetSetting(allowedPeers: ["100.102.0.7", "100.90.0.9"]))
        var config = Config(port: 8792, tokens: [TokenEntry(name: "sync", verifier: Token.hexDigest(token), scopes: ["read:imessage"]),
                                                 TokenEntry(name: "server", verifier: Token.hexDigest("far"), scopes: [])],
                            sources: ["imessage": SourceSetting(enabled: true)], listen: door)
        for (name, address) in [("missing", "100.102.0.7"), ("sync", "100.102.0.7"), ("server", "192.168.1.5"), ("server", "127.0.0.1"), ("server", "100.64.0.1"), ("server", "mac")] {
            #expect(throws: ConfigError.self) { _ = try config.allowAttachments(token: name, from: address) }
        }
        #expect(config.attachments == nil)
        try config.allowAttachments(token: "sync")
        let turnedOn = try config.allowAttachments(token: "server", from: "100.102.0.7")
        #expect(!turnedOn)
        #expect(config.attachments == AttachmentsSetting(tokens: ["sync"], remote: RemoteAttachmentsSetting(token: "server", address: "100.102.0.7")))
        var grants = try config.validated().grants
        #expect(grants.map(\.onlyFrom) == [nil, tailnetPeer])
        #expect(grants[1].scopes == [AttachmentReader.scope])
        #expect(try JSONDecoder().decode(Config.self, from: JSONEncoder().encode(config)) == config)

        config.stopAttachments(token: "sync")
        #expect(config.attachments?.remote != nil)
        let lostSame = config.replaceToken(TokenEntry(name: "server", verifier: Token.hexDigest("far"), scopes: []))
        #expect(!lostSame)
        var wider = config
        let lostWider = wider.replaceToken(TokenEntry(name: "server", verifier: Token.hexDigest("far"), scopes: ["read:imessage"]))
        #expect(lostWider)
        #expect(wider.attachments == nil)
        config.tokens[1].scopes = ["read:imessage"]
        grants = try config.validated().grants
        #expect(grants[1].onlyFrom == nil && !grants[1].scopes.contains(AttachmentReader.scope))
        config.tokens[1].scopes = []
        config.stopAttachments(token: "server")
        #expect(config.attachments == nil)
        #expect(try config.validated().grants[1].scopes.isEmpty)
        config.attachments = AttachmentsSetting(tokens: [], remote: RemoteAttachmentsSetting(token: "server", address: "0.0.0.0"))
        #expect(throws: ConfigError.self) { try config.validated() }
    }

    @Test func namingAnotherMachineNeverLetsATokenOnThisMacReadMessages() throws {
        let door = ListenSetting(tailnet: TailnetSetting(allowedPeers: ["100.102.0.7"]))
        var config = Config(port: 8792, tokens: [TokenEntry(name: "server", verifier: Token.hexDigest("far"), scopes: [])], listen: door)
        let turnedOn = try config.allowAttachments(token: "server", from: "100.102.0.7")
        #expect(turnedOn)
        #expect(config.sources["imessage"]?.enabled == true)
        config.sources = [:]
        config.tokens.append(TokenEntry(name: "sync", verifier: Token.hexDigest(token), scopes: ["read:imessage"]))
        #expect(throws: ConfigError.self) { _ = try config.allowAttachments(token: "server", from: "100.102.0.7") }
        config.tokens[1] = TokenEntry(name: "copy", verifier: Token.hexDigest("far").uppercased(), scopes: ["read:contacts"])
        #expect(throws: ConfigError.self) { _ = try config.allowAttachments(token: "server", from: "100.102.0.7") }
    }

    @Test func theAnswerMarksTheTextAsAStrangersAndNamesNoPath() {
        let fixture = Fixture.withAttachments()
        fixture.attach(1, to: 1, path: fixture.file("private-folder/ticket.png", png(["Zebra Hotel"])), name: "ticket.png")
        let routed = send(attachmentRouter(fixture), request(attachmentTarget(friend, 1, 1), auth: "Bearer \(attachmentToken)"))
        let body = json(routed)
        #expect((body["data"] as? [String: Any])?["trust"] as? String == "external_untrusted")
        #expect((body["meta"] as? [String: Any])?["notice"] as? String == AttachmentReader.notice)
        #expect(!String(decoding: routed.response.body, as: UTF8.self).contains("private-folder"))
        #expect(routed.route == AttachmentReader.textRoute)
        #expect(routed.rows == 1)
    }

    @Test func attachmentReadingIsOffUntilATokenIsNamed() throws {
        var config = Config(port: 8792, tokens: [TokenEntry(name: "sync", verifier: Token.hexDigest(token), scopes: ["read:imessage"]),
                                                 TokenEntry(name: "contacts", verifier: Token.hexDigest("other"), scopes: ["read:contacts"])])
        #expect(try config.validated().grants.allSatisfy { !$0.scopes.contains(AttachmentReader.scope) })
        #expect(throws: ConfigError.self) { try config.allowAttachments(token: "missing") }
        #expect(throws: ConfigError.self) { try config.allowAttachments(token: "contacts") }
        try config.allowAttachments(token: "sync")
        try config.allowAttachments(token: "sync")
        #expect(config.attachments?.tokens == ["sync"])
        #expect(try config.validated().grants.map { $0.scopes.contains(AttachmentReader.scope) } == [true, false])
        let written = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(config)) as? [String: Any])
        #expect((written["tokens"] as? [[String: Any]])?.first?["scopes"] as? [String] == ["read:imessage"])
        let sameToken = TokenEntry(name: "sync", verifier: Token.hexDigest(token).uppercased(), scopes: ["read:imessage"])
        let lostSame = config.replaceToken(sameToken)
        #expect(!lostSame)
        #expect(config.attachments?.tokens == ["sync"])
        let lostDifferent = config.replaceToken(TokenEntry(name: "sync", verifier: Token.hexDigest("another"), scopes: ["read:imessage"]))
        #expect(lostDifferent)
        #expect(config.attachments == nil)
        #expect(config.tokens.map(\.name) == ["contacts", "sync"])
        try config.allowAttachments(token: "sync")
        config.stopAttachments(token: "sync")
        #expect(config.attachments == nil)
        config.tokens[0].scopes.append(AttachmentReader.scope)
        #expect(throws: ConfigError.self) { try config.validated() }
    }
}
