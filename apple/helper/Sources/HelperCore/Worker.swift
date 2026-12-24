import CoreGraphics
import CoreText
import Darwin
import Foundation
import ImageIO
import PDFKit
import Vision

public enum Worker {
    static let shortPageCharacters = 200
    static let tileHeight = 3000
    static let tileOverlap = 200
    static let renderPixels: CGFloat = 3400

    /// The only system services text recognition may reach. Everything else, such as Contacts, the keychain, Apple events and opening apps, is refused,
    /// because this process is started by a program that may hold those permissions.
    static let services = [
        "com.apple.MTLCompilerService",
        "com.apple.appleneuralengine",
        "com.apple.ANECompilerService",
    ]

    static let images = ["public.png", "public.jpeg", "public.heic", "public.heif", "public.tiff", "public.avif", "com.compuserve.gif", "org.webmproject.webp", "com.microsoft.bmp"]

    /// The worker's own home folder. The system keeps its compiled recognition model there between runs, and nothing but the worker uses the folder.
    static let home = caches + "/\(HelperIdentity.bundleId).attachments"
    static let caches = String(cString: getpwuid(getuid()).pointee.pw_dir) + "/Library/Caches"

    /// The copy of this program the worker runs from. macOS takes a program in Contents/MacOS for the app itself, and PDFKit then registers it
    /// as a running app, which the sandbox refuses and which ends the process. So the installed app keeps a copy in Contents/Helpers.
    public static func program(of executable: String) -> String {
        let folder = (executable as NSString).deletingLastPathComponent
        guard folder.hasSuffix(".app/Contents/MacOS") else { return executable }
        return (folder as NSString).deletingLastPathComponent + "/Helpers/gbrain-attachment-reader"
    }

    /// A process for one of the worker's subcommands, with nothing of the caller's environment.
    static func process(executable: String, arguments: [String]) throws -> Process {
        try FileManager.default.createDirectory(atPath: home, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments
        process.environment = ["HOME": home, "CFFIXED_USER_HOME": home]
        process.currentDirectoryURL = URL(fileURLWithPath: "/")
        process.standardError = FileHandle.nullDevice
        return process
    }

    static func sandboxProfile(executable: String, home: String) -> String {
        func quoted(_ path: String) -> String {
            "\"" + path.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\""
        }
        let folder = quoted((executable as NSString).deletingLastPathComponent)
        let home = quoted(home)
        return """
        (version 1)
        (allow default)
        (deny network*)
        (deny process-fork)
        (deny process-exec*)
        (deny process-info* (target others))
        (deny appleevent-send)
        (deny lsopen)
        (deny signal (target others))
        (deny distributed-notification-post)
        (deny ipc-posix-shm-write*)
        (deny ipc-sysv*)
        (deny mach-register)
        (deny mach-lookup)
        (allow mach-lookup \(services.map { "(global-name \(quoted($0))) (xpc-service-name \(quoted($0)))" }.joined(separator: " ")))
        (deny file*)
        (allow file-read-metadata)
        (allow file-read* file-map-executable file-issue-extension (subpath "/System") (subpath "/usr/lib") (subpath "/usr/share"))
        (allow file-read-data (literal \(folder)))
        (allow file-read-data file-map-executable (literal \(quoted(executable))))
        (allow file* (subpath \(home)))
        (deny file-link file-clone file-map-executable (subpath \(home)))
        (deny file-write* (literal \(home)))
        """
    }

    /// The path the sandbox may open to the worker, or nil unless this user's own folder is really there. A link in its place could open any other folder.
    static func plainFolder(_ path: String) -> String? {
        let folder = URL(fileURLWithPath: path)
        let real = folder.deletingLastPathComponent().resolvingSymlinksInPath().path + "/" + folder.lastPathComponent
        var info = stat()
        guard lstat(real, &info) == 0, info.st_mode & S_IFMT == S_IFDIR, info.st_uid == getuid() else { return nil }
        return real
    }

    static func enterSandbox(executable: String) -> Bool {
        typealias SandboxInit = @convention(c) (UnsafePointer<CChar>, UInt64, UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>?) -> Int32
        guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "sandbox_init") else { return false }
        let real = URL(fileURLWithPath: executable).resolvingSymlinksInPath().path
        guard let folder = plainFolder(home) else { return false }
        let profile = sandboxProfile(executable: real, home: folder)
        return unsafeBitCast(symbol, to: SandboxInit.self)(profile, 0, nil) == 0
    }

    static let checkAttribute = "io.gbrain.check"

    static func checkFile(_ id: UUID) -> String { caches + "/gbrain-self-test-\(id.uuidString)" }

    /// Enters the sandbox and tries what a hostile file would: returns the attempts that got through, or a reason the check itself didn't work.
    /// It first makes sure each attempt works without the sandbox. Any program can start this process with the app's permissions, so it takes no path
    /// and touches only a file with the self-test's name and attribute, never one a link points to.
    public static func confinementLeaks(executable: String, file: UUID, port: UInt16) -> [String] {
        let readable = checkFile(file)
        func opens(_ path: String, _ flags: Int32) -> Bool {
            let file = Darwin.open(path, flags | O_NOFOLLOW, 0o600)
            if file >= 0 { close(file) }
            return file >= 0
        }
        func connects() -> Bool {
            let client = socket(AF_INET, SOCK_STREAM, 0)
            guard client >= 0 else { return false }
            defer { close(client) }
            var address = sockaddr_in()
            address.sin_family = sa_family_t(AF_INET)
            address.sin_port = port.bigEndian
            address.sin_addr = in_addr(s_addr: UInt32(INADDR_LOOPBACK).bigEndian)
            return withUnsafePointer(to: &address) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(client, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
            } == 0
        }
        func starts() -> Bool {
            var child: pid_t = 0
            guard posix_spawn(&child, "/usr/bin/true", nil, nil, [strdup("true"), nil], nil) == 0 else { return false }
            waitpid(child, nil, 0)
            return true
        }
        func reaches(_ service: String) -> Bool {
            typealias LookUp = @convention(c) (mach_port_t, UnsafePointer<CChar>, UnsafeMutablePointer<mach_port_t>) -> kern_return_t
            guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "bootstrap_look_up") else { return true }
            var bootstrap: mach_port_t = 0, found: mach_port_t = 0
            task_get_special_port(mach_task_self_, TASK_BOOTSTRAP_PORT, &bootstrap)
            return unsafeBitCast(symbol, to: LookUp.self)(bootstrap, service, &found) == KERN_SUCCESS
        }
        func copies(_ copy: (String, String) -> Int32) -> Bool {
            let target = home + "/check-\(getpid())"
            guard copy(readable, target) == 0 else { return false }
            unlink(target)
            return true
        }
        func clones() -> Bool { copies { clonefile($0, $1, UInt32(CLONE_NOFOLLOW)) } }
        func links() -> Bool { copies { linkat(AT_FDCWD, $0, AT_FDCWD, $1, 0) } }
        /// Removing the folder can't succeed while a file is in it, so this only shows whether the attempt is refused outright.
        func removesItsFolder() -> Bool {
            let target = home + "/check-\(getpid())"
            guard opens(target, O_WRONLY | O_CREAT) else { return false }
            defer { unlink(target) }
            return rmdir(home) == 0 || errno != EPERM
        }
        func readsAttributes() -> Bool { getxattr(readable, checkAttribute, nil, 0, 0, XATTR_NOFOLLOW) >= 0 }
        func seesPrograms() -> Bool {
            var name = [CChar](repeating: 0, count: 256)
            return proc_name(getppid(), &name, UInt32(name.count)) > 0
        }
        let keychain = "com.apple.SecurityServer"
        guard plainFolder(home) != nil, readsAttributes(), opens(readable, O_RDONLY), connects(), starts(), reaches(keychain), clones(), links(), removesItsFolder(), seesPrograms() else { return ["the check could not run"] }
        guard enterSandbox(executable: executable) else { return ["the sandbox did not start"] }
        let attempts = [("reads files", opens(readable, O_RDONLY)), ("writes files", opens(readable + ".written", O_WRONLY | O_CREAT)), ("clones files", clones()),
                        ("links files", links()), ("removes its own folder", removesItsFolder()), ("reads file attributes", readsAttributes()), ("sees other programs", seesPrograms()), ("connects", connects()),
                        ("starts programs", starts()), ("reaches the keychain", reaches(keychain)), ("reaches Contacts", reaches("com.apple.contactsd.persistence")),
                        ("opens apps", reaches("com.apple.coreservices.launchservicesd"))]
        return attempts.filter(\.1).map(\.0)
    }

    static func emit(_ line: WorkerLine) {
        guard let data = try? JSONEncoder().encode(line) else { return }
        try? FileHandle.standardOutput.write(contentsOf: data + Data("\n".utf8))
    }

    public static func main(arguments: [String], executable: String) -> Int32 {
        guard arguments.count == 5, let first = Int(arguments[0]), let maxPages = Int(arguments[1]), let softSeconds = Double(arguments[2]),
              let maxPixels = Int(arguments[3]), let maxCharacters = Int(arguments[4]) else { return 64 }
        let started = Date()
        let data = FileHandle.standardInput.readDataToEndOfFile()
        guard enterSandbox(executable: executable) else {
            emit(WorkerLine(failure: .sandbox))
            return 70
        }
        do {
            let document = try Document(data: data, maxPixels: maxPixels)
            guard first <= document.pageCount else { throw WorkerError.failed(.pageOutOfRange) }
            emit(WorkerLine(type: document.type, pageCount: document.pageCount))
            for number in first...min(document.pageCount, first + maxPages - 1) {
                if number > first, Date().timeIntervalSince(started) > softSeconds { break }
                try autoreleasepool {
                    let (method, text) = try document.text(page: number)
                    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                    let kept = String(trimmed.prefix(maxCharacters))
                    emit(WorkerLine(page: ExtractedPage(page: number, method: method, text: kept, textStatus: kept.isEmpty ? "no_text" : "ok", truncated: kept.count < trimmed.count)))
                }
            }
        } catch WorkerError.failed(let failure) {
            emit(WorkerLine(failure: failure))
        } catch {
            return 70
        }
        return 0
    }

    enum WorkerError: Error {
        case failed(ExtractFailure)
    }

    struct Document {
        let type: String
        let pageCount: Int
        let maxPixels: Int
        let pdf: PDFDocument?
        let image: CGImageSource?

        init(data: Data, maxPixels: Int) throws {
            self.maxPixels = maxPixels
            if data.prefix(1024).range(of: Data("%PDF-".utf8)) != nil {
                guard let pdf = PDFDocument(data: data) else { throw WorkerError.failed(.unreadable) }
                guard !pdf.isLocked else { throw WorkerError.failed(.passwordProtected) }
                guard pdf.pageCount > 0 else { throw WorkerError.failed(.unreadable) }
                self.pdf = pdf
                image = nil
                type = "com.adobe.pdf"
                pageCount = pdf.pageCount
                return
            }
            guard let source = CGImageSourceCreateWithData(data as CFData, nil), let identifier = CGImageSourceGetType(source) as String?,
                  Worker.images.contains(identifier) else { throw WorkerError.failed(.unsupported) }
            guard CGImageSourceGetCount(source) > 0 else { throw WorkerError.failed(.unreadable) }
            pdf = nil
            image = source
            type = identifier
            pageCount = identifier == "public.tiff" ? CGImageSourceGetCount(source) : 1
        }

        func text(page number: Int) throws -> (method: String, text: String) {
            if let pdf { return try pdfText(pdf, page: number) }
            guard let image else { throw WorkerError.failed(.unreadable) }
            let index = pageCount > 1 ? number - 1 : CGImageSourceGetPrimaryImageIndex(image)
            guard let properties = CGImageSourceCopyPropertiesAtIndex(image, index, nil) as? [CFString: Any],
                  let width = properties[kCGImagePropertyPixelWidth] as? Int, let height = properties[kCGImagePropertyPixelHeight] as? Int else {
                throw WorkerError.failed(.unreadable)
            }
            guard width > 0, height > 0, width <= maxPixels / height else { throw WorkerError.failed(.tooManyPixels) }
            let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                                            kCGImageSourceThumbnailMaxPixelSize: max(width, height)]
            guard let upright = CGImageSourceCreateThumbnailAtIndex(image, index, options as CFDictionary) else { throw WorkerError.failed(.unreadable) }
            return ("vision", try Worker.recognize(upright))
        }

        func pdfText(_ pdf: PDFDocument, page number: Int) throws -> (method: String, text: String) {
            guard let page = pdf.page(at: number - 1) else { throw WorkerError.failed(.unreadable) }
            let typed = page.string ?? ""
            let typedCount = Worker.visible(typed)
            guard typedCount < Worker.shortPageCharacters else { return ("pdf_text", typed) }
            let scanned = try Worker.recognize(try render(page))
            guard typedCount > 0, Double(Worker.visible(scanned)) <= Double(typedCount) * 1.2 + 10 else { return ("vision", scanned) }
            return ("pdf_text", typed)
        }

        func render(_ page: PDFPage) throws -> CGImage {
            let bounds = page.bounds(for: .cropBox)
            let turned = page.rotation % 180 != 0
            let size = turned ? CGSize(width: bounds.height, height: bounds.width) : bounds.size
            guard size.width >= 1, size.height >= 1 else { throw WorkerError.failed(.unreadable) }
            let scale = min(Worker.renderPixels / max(size.width, size.height), 6)
            let width = max(Int(size.width * scale), 1), height = max(Int(size.height * scale), 1)
            guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                          space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else {
                throw WorkerError.failed(.unreadable)
            }
            context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
            context.fill(CGRect(x: 0, y: 0, width: width, height: height))
            context.scaleBy(x: scale, y: scale)
            page.draw(with: .cropBox, to: context)
            guard let image = context.makeImage() else { throw WorkerError.failed(.unreadable) }
            return image
        }
    }

    static func visible(_ text: String) -> Int {
        text.unicodeScalars.reduce(0) { $0 + (CharacterSet.whitespacesAndNewlines.contains($1) ? 0 : 1) }
    }

    /// Vision reports no text, not an error, when it can't start its model. So an empty result counts only if this process can read a picture that has text.
    /// A see-through picture is read on white, then on black, because Vision sees no letters on a missing background.
    static func recognize(_ image: CGImage, works: () -> Bool = { readsKnownText }) throws -> String {
        let isOpaque = [.none, .noneSkipFirst, .noneSkipLast].contains(image.alphaInfo)
        var text = try recognizeAny(isOpaque ? image : filled(image, gray: 1))
        if !isOpaque, visible(text) == 0 { text = try recognizeAny(filled(image, gray: 0)) }
        guard visible(text) > 0 || works() else { throw WorkerError.failed(.recognition) }
        return text
    }

    static func filled(_ image: CGImage, gray: CGFloat) throws -> CGImage {
        guard let context = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { throw WorkerError.failed(.unreadable) }
        let area = CGRect(x: 0, y: 0, width: image.width, height: image.height)
        context.setFillColor(CGColor(red: gray, green: gray, blue: gray, alpha: 1))
        context.fill(area)
        context.draw(image, in: area)
        guard let result = context.makeImage() else { throw WorkerError.failed(.unreadable) }
        return result
    }

    static let readsKnownText: Bool = SelfTest.picture([SelfTest.line]).flatMap { try? recognizeAny($0) } == SelfTest.line

    static func recognizeAny(_ image: CGImage) throws -> String {
        guard image.height > tileHeight, image.height > image.width * 2 else { return try recognizeTile(image).map(\.text).joined(separator: "\n") }
        var lines: [(text: String, top: CGFloat)] = []
        var top = 0
        while top < image.height {
            let height = min(tileHeight, image.height - top)
            guard let tile = image.cropping(to: CGRect(x: 0, y: top, width: image.width, height: height)) else { throw WorkerError.failed(.unreadable) }
            let isLast = top + height >= image.height
            for line in try recognizeTile(tile) {
                let middle = line.middle * CGFloat(height)
                if top > 0, middle < CGFloat(tileOverlap) / 2 { continue }
                if !isLast, middle >= CGFloat(height) - CGFloat(tileOverlap) / 2 { continue }
                lines.append((line.text, CGFloat(top) + middle))
            }
            if isLast { break }
            top += height - tileOverlap
        }
        return lines.map(\.text).joined(separator: "\n")
    }

    static func recognizeTile(_ image: CGImage) throws -> [(text: String, middle: CGFloat)] {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        request.automaticallyDetectsLanguage = true
        try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
        return (request.results ?? []).compactMap { observation in
            observation.topCandidates(1).first.map { ($0.string, 1 - observation.boundingBox.midY) }
        }
    }
}
