import Foundation

public struct SearchHit: Encodable, Equatable {
    public let threadId: String
    public let chatRowid: Int64
    public let chatGuid: String
    public let isGroup: Bool
    public let message: Message

    enum CodingKeys: String, CodingKey { case threadId, chatRowid, chatGuid, isGroup }

    /// The message's own fields sit next to its thread, so a hit reads like a message of `getThread`.
    public func encode(to encoder: Encoder) throws {
        try message.encode(to: encoder)
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(threadId, forKey: .threadId)
        try fields.encode(chatRowid, forKey: .chatRowid)
        try fields.encode(chatGuid, forKey: .chatGuid)
        try fields.encode(isGroup, forKey: .isGroup)
    }
}

public struct SearchMeta: Encodable, Equatable {
    public let count: Int
    /// Messages this page looked at and could not read, so they could not match.
    public let undecodable: Int
    public let since: String
    public let hasMore: Bool
    public let nextCursor: String?
}

/// Where a search goes on: after this message, newest first.
public struct SearchCursor: Equatable, CustomStringConvertible {
    let date: Int64
    let rowid: Int64

    public init?(_ text: String) {
        let parts = text.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 2, let date = Int64(parts[0]), let rowid = Int64(parts[1]) else { return nil }
        self.init(date: date, rowid: rowid)
    }

    init(date: Int64, rowid: Int64) {
        self.date = date
        self.rowid = rowid
    }

    public var description: String { "\(date).\(rowid)" }
}

extension Reader {
    public enum SearchScope: Equatable {
        case everything
        case thread(String)
        /// A phone number or email address: everything in that person's one-to-one threads, and only what they wrote in groups.
        case contact(String)
    }

    public static let searchDays: TimeInterval = 90

    /// Messages whose text contains `query`, newest first, without reactions and retracted messages. Upper and lower case are the same.
    /// Nil when `scope` names a thread or contact that isn't there. After `seconds` a page ends with what it has, and `nextCursor` goes on from there.
    public func search(_ query: String, in scope: SearchScope = .everything, since: Date = Date(timeIntervalSinceNow: -Reader.searchDays * 86400),
                       limit: Int = 20, after cursor: SearchCursor? = nil, seconds: TimeInterval = 5) throws -> Envelope<[SearchHit], SearchMeta>? {
        let wanted = Self.folded(query)
        let started = Date()
        guard let threads = try searchThreads(in: scope) else { return nil }
        let candidates = try searchCandidates(in: threads, since: since, after: cursor)
        var hits: [SearchHit] = []
        var lastHit: (cursor: SearchCursor, undecodable: Int)?
        var undecodable = 0
        var next: SearchCursor?
        scan: for start in stride(from: 0, to: candidates.count, by: 500) {
            if start > 0, Date().timeIntervalSince(started) >= seconds {
                next = SearchCursor(date: candidates[start - 1].date, rowid: candidates[start - 1].rowid)
                break
            }
            let chunk = candidates[start..<min(start + 500, candidates.count)]
            var messages: [Int64: Message] = [:]
            try db.query(searchTextSQL(count: chunk.count), chunk.map { .int($0.rowid) }) { messages[$0.int(0)] = Self.message(from: $0) }
            for candidate in chunk {
                guard let message = messages[candidate.rowid], !message.retracted else { continue }
                if message.textStatus == "undecodable" { undecodable += 1 }
                guard TypedStream.find(wanted, in: Self.folded(message.text), from: 0) != nil else { continue }
                if hits.count == limit, let lastHit {
                    next = lastHit.cursor
                    undecodable = lastHit.undecodable
                    break scan
                }
                hits.append(SearchHit(threadId: candidate.thread.id, chatRowid: candidate.chat.rowid, chatGuid: candidate.chat.guid,
                                      isGroup: candidate.thread.isGroup, message: message))
                lastHit = (SearchCursor(date: candidate.date, rowid: candidate.rowid), undecodable)
            }
        }
        return Envelope(data: hits, meta: SearchMeta(count: hits.count, undecodable: undecodable, since: AppleTime.iso(since), hasMore: next != nil,
                                                     nextCursor: next?.description))
    }

    struct SearchThread {
        let id: String
        let isGroup: Bool
        /// Nil when every message counts, otherwise the handles whose messages do.
        let onlyFrom: Set<Int64>?
    }

    struct SearchCandidate {
        let rowid: Int64
        let date: Int64
        let chat: ChatInfo
        let thread: SearchThread
    }

    /// The messages to look at, newest first, without their text, so a long time range stays small in memory.
    func searchCandidates(in threads: [Int64: (ChatInfo, SearchThread)], since: Date, after cursor: SearchCursor?) throws -> [SearchCandidate] {
        var found: [Int64: SearchCandidate] = [:]
        let raw = AppleTime.raw(from: since)
        try db.query(searchSQL(), dateRangeBinds(raw) + [.int(raw)]) { row in
            let rowid = row.int(0), date = row.int(1)
            if let cursor, (date, rowid) >= (cursor.date, cursor.rowid) { return }
            guard let (chat, thread) = threads[row.int(2)] else { return }
            if let only = thread.onlyFrom, row.int(4) != 0 || !only.contains(row.int(3)) { return }
            if let known = found[rowid], known.chat.rowid <= chat.rowid { return }
            found[rowid] = SearchCandidate(rowid: rowid, date: date, chat: chat, thread: thread)
        }
        return found.values.sorted { ($0.date, $0.rowid) > ($1.date, $1.rowid) }
    }

    /// The chats a scope covers, by row id. Nil when it names a thread or contact that isn't there, so that never looks like "no such message".
    func searchThreads(in scope: SearchScope) throws -> [Int64: (ChatInfo, SearchThread)]? {
        var person: (key: String, handles: Set<Int64>)?
        if case .contact(let contact) = scope {
            let key = Self.contactKey(contact)
            var handles = Set<Int64>()
            try db.query("SELECT ROWID, id FROM handle", []) { if Self.contactKey($0.text(1) ?? "") == key { handles.insert($0.int(0)) } }
            person = (key, handles)
        }
        var result: [Int64: (ChatInfo, SearchThread)] = [:]
        var known = scope == .everything || person?.handles.isEmpty == false
        let byKey = try allChatsByKey()
        let handles = try participantsByChat(byKey.values.flatMap { $0 }.map(\.rowid))
        for chats in byKey.values {
            let id = chats.map(\.identifier).min() ?? ""
            if case .thread(let wanted) = scope, id.lowercased() != wanted.lowercased() { continue }
            let participants = Set(chats.flatMap { handles[$0.rowid] ?? [] }).sorted()
            var onlyFrom: Set<Int64>?
            if let person {
                let names = Set((participants + [id]).map(Self.contactKey))
                let isTheirs = !chats.contains { $0.style == 43 }
                    && (participants.count <= 1 ? names.contains(person.key) : names == [person.key])
                if isTheirs { known = true } else { onlyFrom = person.handles }
            } else {
                known = true
            }
            for chat in chats { result[chat.rowid] = (chat, SearchThread(id: id, isGroup: isGroup(chats, participants), onlyFrom: onlyFrom)) }
        }
        return known ? result : nil
    }

    static func contactKey(_ raw: String) -> String {
        PhoneKey.canonical(raw) ?? PhoneKey.email(raw)
    }

    /// Phones type curly quotes, long dashes and special spaces, and people search with the plain ones, so both count as the same.
    static func folded(_ text: String) -> [UInt8] {
        var out = ""
        for scalar in text.precomposedStringWithCanonicalMapping.lowercased().unicodeScalars {
            switch scalar {
            case "\u{2018}", "\u{2019}": out.unicodeScalars.append("'")
            case "\u{201C}", "\u{201D}": out.unicodeScalars.append("\"")
            case "\u{2013}", "\u{2014}": out.unicodeScalars.append("-")
            case "\u{2026}": out += "..."
            case _ where scalar.properties.isWhitespace: out.unicodeScalars.append(" ")
            default: out.unicodeScalars.append(scalar)
            }
        }
        return Array(out.utf8)
    }

    func searchSQL() -> String {
        let date = AppleTime.normalizedSQL("m.date")
        return """
        SELECT m.ROWID, \(date), cmj.chat_id, m.handle_id, m.is_from_me
        FROM message m JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
        WHERE (\(dateRanges("m.date").joined(separator: " OR "))) AND \(date) >= ? AND COALESCE(\(column("message", "date_retracted", "m", fallback: "0")), 0) = 0\(reactionFilter())
        """
    }

    func searchTextSQL(count: Int) -> String {
        """
        SELECT m.ROWID, m.guid, m.text, \(column("message", "attributedBody", "m", fallback: "NULL")), m.date, m.is_from_me, h.id,
               \(column("message", "cache_has_attachments", "m", fallback: "0")), \(column("message", "date_edited", "m", fallback: "0")),
               \(column("message", "date_retracted", "m", fallback: "0"))
        FROM message m LEFT JOIN handle h ON h.ROWID = m.handle_id
        WHERE m.ROWID IN (\(placeholders(count)))
        """
    }
}
