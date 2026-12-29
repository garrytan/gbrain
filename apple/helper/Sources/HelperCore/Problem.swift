import Foundation

public struct Problem: Error, Equatable {
    public static let docBase = "https://github.com/garrytan/gbrain/blob/master/apple/helper/README.md#"

    public let code: String
    public let status: Int
    public let title: String
    public let detail: String
    public let retryable: Bool
    public let retryAfter: Int?
    public let fix: String?
    public var sideEffects: String?
    public var outcome: String?
    public var replayed: Bool?
    public var serverTime: Int?

    public init(code: String, status: Int, title: String, detail: String, retryable: Bool = false, retryAfter: Int? = nil, fix: String? = nil) {
        self.code = code
        self.status = status
        self.title = title
        self.detail = detail
        self.retryable = retryable
        self.retryAfter = retryAfter
        self.fix = fix
    }

    public static var noAccess: Problem {
        Problem(code: "no_access", status: 503, title: "No access to the Messages database",
                detail: "macOS refused to open the Messages database because \(HelperIdentity.appName) has no Full Disk Access.",
                fix: "On the Mac, open System Settings > Privacy & Security > Full Disk Access, turn on \(HelperIdentity.appName), then run: launchctl kickstart -k gui/\(getuid())/\(HelperIdentity.bundleId)")
    }

    public static func dbMissing(path: String) -> Problem {
        Problem(code: "db_missing", status: 503, title: "Messages database not found",
                detail: "There is no Messages database at the configured path.",
                fix: "Check db_path in the helper's config (default \(path)) and that Messages is signed in on this Mac.")
    }

    public static let dbBusy = Problem(code: "db_busy", status: 503, title: "Messages database is busy",
                                       detail: "The database stayed locked for 2 seconds.", retryable: true, retryAfter: 2)

    public static func schemaMismatch(_ detail: String) -> Problem {
        Problem(code: "schema_mismatch", status: 503, title: "Messages database layout changed",
                detail: "A query the helper needs no longer fits the database: \(detail).",
                fix: "macOS changed the Messages database; rebuild the helper from a newer gbrain.")
    }

    public static var contactsNotAllowed: Problem {
        Problem(code: "contacts_not_allowed", status: 403, title: "No access to Contacts",
                detail: "macOS hasn't given \(HelperIdentity.appName) access to Contacts, so it reads none.",
                fix: "At the Mac, run: \"$HOME/Applications/\(HelperIdentity.appName).app/Contents/MacOS/\(HelperIdentity.executable)\" contacts-setup and click OK on the macOS Contacts dialog. If Don't Allow was clicked before, turn on \(HelperIdentity.appName) in System Settings > Privacy & Security > Contacts.")
    }

    public static let cursorExpired = Problem(code: "cursor_expired", status: 410, title: "Cursor expired",
                                              detail: "The helper no longer holds the snapshot this cursor belongs to.",
                                              fix: "Leave the cursor out to read a full snapshot.")

    public static func badParam(_ detail: String) -> Problem {
        Problem(code: "bad_param", status: 400, title: "Bad parameter", detail: detail)
    }

    public static func sourceDisabled(_ id: String) -> Problem {
        Problem(code: "source_disabled", status: 403, title: "Source turned off",
                detail: "The \(id) source is turned off in the helper's config.",
                fix: "Set sources.\(id).enabled to true in the helper's config.json; the running helper sees it on its next request.")
    }

    public static func insufficientScope(_ scope: String) -> Problem {
        Problem(code: "insufficient_scope", status: 403, title: "Token lacks the scope",
                detail: "This route needs a token with the \(scope) scope.")
    }

    public static let unauthorized = Problem(code: "unauthorized", status: 401, title: "Missing or wrong token",
                                             detail: "This route needs Authorization: Bearer <token>.",
                                             fix: "Send a token this helper knows as a bearer token.")
    public static let forbiddenSource = Problem(code: "forbidden_source", status: 403, title: "Caller not allowed",
                                                detail: "This listener does not accept requests from that address.")
    public static let forbiddenHost = Problem(code: "forbidden_host", status: 403, title: "Wrong Host header",
                                              detail: "The helper answers only requests addressed to 127.0.0.1 and its own port; other names, localhost included, are refused.",
                                              fix: "Call http://127.0.0.1:<port>/ directly.")
    public static let forbiddenOrigin = Problem(code: "forbidden_origin", status: 403, title: "Browser requests refused",
                                                detail: "A request with an Origin header comes from a web page, and the helper refuses it.")
    public static let overloaded = Problem(code: "overloaded", status: 503, title: "Too many requests at once",
                                           detail: "The helper handles a few requests at a time.", retryable: true, retryAfter: 1)
    public static let notFound = Problem(code: "not_found", status: 404, title: "Not found", detail: "No route or chat matches the request.")
    public static let tooLarge = Problem(code: "too_large", status: 413, title: "Request too large",
                                         detail: "Requests are limited to 8 KB, and a send's body to 32 KB.")
    public static let methodNotAllowed = Problem(code: "method_not_allowed", status: 405, title: "Method not allowed",
                                                 detail: "Read routes take GET; the send and admin routes take POST.")
    public static let lengthRequired = Problem(code: "bad_param", status: 411, title: "Content-Length required",
                                               detail: "A POST needs a Content-Length header; chunked bodies and Expect: 100-continue are refused.")
    public static let internalError = Problem(code: "internal", status: 500, title: "Internal error",
                                              detail: "The helper hit an unexpected error; the request id is in the helper's log.", retryable: true, retryAfter: 5)

    public static let attachmentsNotAllowed = Problem(code: "attachments_not_allowed", status: 403, title: "Attachment reading is off for this token",
                                                      detail: "The owner has not let this token read attachments. Reading messages is unchanged.",
                                                      fix: "Ask the owner; only they decide this. To allow it, they run at the Mac: \"$HOME/Applications/\(HelperIdentity.appName).app/Contents/MacOS/\(HelperIdentity.executable)\" attachments-setup --token <the token's name>")
    public static let attachmentsNotAllowedFromHere = Problem(code: "attachments_not_allowed", status: 403, title: "Attachment reading is off for this token and machine",
                                                              detail: "The owner has not let this machine read attachments with this token.",
                                                              fix: "Ask the owner; only they decide this. To allow it, they run at the Mac: \"$HOME/Applications/\(HelperIdentity.appName).app/Contents/MacOS/\(HelperIdentity.executable)\" attachments-setup --token <the token's name> --from <this machine's Tailscale address>")
    public static let attachmentNotFound = Problem(code: "attachment_not_found", status: 404, title: "Attachment not found",
                                                   detail: "That thread has no message with that id and that attachment. A retracted message has none.",
                                                   fix: "Take thread_id, message_id and attachment_id from the same /v1/imessage/attachments answer.")
    public static let livePhotoNotFound = Problem(code: "live_photo_not_found", status: 404, title: "No Live Photo clip",
                                                  detail: "This attachment has no moving part on this Mac.",
                                                  fix: "Leave out part to get the attachment itself. Only attachments with live_photo_bytes in the /v1/imessage/attachments answer have one.")
    public static let attachmentNotDownloaded = Problem(code: "attachment_not_downloaded", status: 409, title: "Attachment not on this Mac",
                                                        detail: "The file has not been downloaded from iCloud yet. The helper never starts a download.",
                                                        fix: "Open the chat in Messages on the Mac so it downloads the file, then ask again.")
    public static let attachmentAccessDenied = Problem(code: "attachment_access_denied", status: 503, title: "No access to the attachment",
                                                       detail: "macOS refused to open the file, although the Messages database opened.",
                                                       fix: "Check that \(HelperIdentity.appName) is on under Full Disk Access on the Mac.")
    public static let attachmentMissing = Problem(code: "attachment_missing", status: 410, title: "Attachment file missing",
                                                  detail: "Messages lists the file as received, but it is not on this Mac. It may have been deleted, or moved to iCloud.",
                                                  fix: "Open the chat in Messages on the Mac to see whether it can still be downloaded.")
    public static let attachmentUnsupportedType = Problem(code: "attachment_unsupported_type", status: 415, title: "Unsupported attachment type",
                                                          detail: "The helper reads text from images and PDFs only.")
    public static func attachmentTooLarge(_ detail: String) -> Problem {
        Problem(code: "attachment_too_large", status: 413, title: "Attachment too large", detail: detail)
    }

    public static let attachmentUnreadable = Problem(code: "attachment_unreadable", status: 422, title: "Attachment unreadable",
                                                     detail: "The file is damaged or could not be read.")
    public static let attachmentPasswordProtected = Problem(code: "attachment_password_protected", status: 422, title: "Attachment needs a password",
                                                            detail: "The PDF is locked with a password.")
    public static let attachmentRefused = Problem(code: "attachment_refused", status: 403, title: "Attachment refused",
                                                  detail: "The file is not a regular file inside the Messages attachments folder, or a symbolic link is in the way.")
    public static let attachmentChanged = Problem(code: "attachment_changed", status: 409, title: "Attachment changed",
                                                  detail: "This is no longer the file the sha256 or version in the request belongs to.", fix: "Start again from the beginning, without sha256 or version.")
    public static let attachmentTimeout = Problem(code: "attachment_timeout", status: 504, title: "Reading the attachment took too long",
                                                  detail: "No page finished within the time limit.", retryable: true, retryAfter: 5)
    public static let attachmentBusy = Problem(code: "attachment_busy", status: 503, title: "Another attachment is being read",
                                               detail: "The helper reads one attachment at a time.", retryable: true, retryAfter: 5)
    public static let attachmentExtractFailed = Problem(code: "attachment_extract_failed", status: 500, title: "Reading the attachment failed",
                                                        detail: "The text reader stopped before it finished a page.", retryable: true, retryAfter: 5)

    public static func from(_ error: Error, dbPath: String) -> Problem {
        if let problem = error as? Problem { return problem }
        switch error as? DBError {
        case .missing: return .dbMissing(path: dbPath)
        case .noAccess: return .noAccess
        case .busy: return .dbBusy
        case .schemaMismatch(let detail): return .schemaMismatch(detail)
        default: return .internalError
        }
    }
}

struct ProblemBody: Encodable {
    let type: String
    let title: String
    let status: Int
    let code: String
    let detail: String
    let retryable: Bool
    let fix: String?
    let requestId: String
    let sideEffects: String?
    let outcome: String?
    let replayed: Bool?
    let serverTime: Int?
}
