import Foundation
import SQLite3
import Testing
@testable import HelperCore

@Suite struct ReaderTests {
    @Test func listsNewestFirstAndMergesServices() throws {
        let fixture = Fixture.standard()
        let result = try reader(fixture).listThreads(limit: 30, includeLastMessage: true)
        #expect(result.data.map(\.threadId) == ["test@example.invalid", "chat900001", "+15550100", "12345"])
        let person = result.data[2]
        #expect(person.chatRowids == [1, 2])
        #expect(person.participants == ["+15550100"])
        #expect(person.participantCount == 2)
        #expect(person.isGroup == false)
        #expect(person.service == "iMessage,SMS")
        #expect(person.lastMessage?.text == "sms msg")
        let group = result.data[1]
        #expect(group.isGroup)
        #expect(group.displayName == "Test Group")
        #expect(group.participantCount == 3)
        #expect(group.lastMessage?.text == "group b")
        #expect(group.lastMessage?.from == "+15550111")
    }

    @Test func keepsTextPastAnEmbeddedNull() throws {
        let fixture = Fixture.standard()
        fixture.exec("UPDATE message SET text = CAST(X'6265666F7265006166746572' AS TEXT) WHERE ROWID = 1")
        let page = try #require(try reader(fixture).getThread(.identifier("+15550100"), sinceRowid: nil, since: nil, limit: 50, includeReactions: false))
        #expect(page.data.messages[0].text == "before\u{0}after")
    }

    @Test func listLimits() throws {
        let fixture = Fixture.standard()
        #expect(try reader(fixture).listThreads(limit: 2, includeLastMessage: false).data.count == 2)
        #expect(try reader(fixture).listThreads(limit: 2, includeLastMessage: false).data[0].lastMessage == nil)
    }

    @Test func getThreadMergesDecodesAndSkipsReactions() throws {
        let fixture = Fixture.standard()
        let page = try #require(try reader(fixture).getThread(.identifier("+15550100"), sinceRowid: nil, since: nil, limit: 50, includeReactions: false))
        #expect(page.data.messages.map(\.text) == ["hi one", "reply", "from body", "sms msg"])
        #expect(page.data.messages.map(\.id) == ["GUID-1", "GUID-2", "GUID-3", "GUID-5"])
        #expect(page.data.messages[1].isFromMe)
        #expect(page.data.messages[1].from == nil)
        #expect(page.data.messages[0].from == "+15550100")
        #expect(page.data.messages[0].fromIdentifier == "+15550100")
        #expect(page.data.messages[1].fromIdentifier == nil)
        #expect(page.data.messages[2].textStatus == "ok")
        #expect(page.data.messages[3].hasAttachments)
        #expect(page.data.messages[0].timestamp == "2026-01-01T00:01:00.000Z")
        #expect(page.data.contact == "+15550100")
        #expect(page.meta.hasMore == false)
        #expect(page.meta.nextSinceRowid == 5)
        let all = try #require(try reader(fixture).getThread(.identifier("+15550100"), sinceRowid: nil, since: nil, limit: 50, includeReactions: true))
        #expect(all.data.messages.count == 5)
    }

    @Test func rowidCursorPagesOldestFirst() throws {
        let fixture = Fixture.standard()
        let first = try #require(try reader(fixture).getThread(.identifier("+15550100"), sinceRowid: 1, since: nil, limit: 2, includeReactions: false))
        #expect(first.data.messages.map(\.rowid) == [2, 3])
        #expect(first.meta.hasMore)
        #expect(first.meta.nextSinceRowid == 3)
        let second = try #require(try reader(fixture).getThread(.identifier("+15550100"), sinceRowid: 3, since: nil, limit: 2, includeReactions: false))
        #expect(second.data.messages.map(\.rowid) == [5])
        #expect(second.meta.hasMore == false)
        let empty = try #require(try reader(fixture).getThread(.identifier("+15550100"), sinceRowid: 5, since: nil, limit: 2, includeReactions: false))
        #expect(empty.data.messages.isEmpty)
        #expect(empty.meta.nextSinceRowid == 5)
    }

    @Test func newestWithoutCursorAndTimeCursor() throws {
        let fixture = Fixture.standard()
        let newest = try #require(try reader(fixture).getThread(.identifier("+15550100"), sinceRowid: nil, since: nil, limit: 2, includeReactions: false))
        #expect(newest.data.messages.map(\.rowid) == [3, 5])
        #expect(newest.meta.hasMore)
        let since = AppleTime.date(fromRaw: minutes(2))
        let page = try #require(try reader(fixture).getThread(.identifier("+15550100"), sinceRowid: nil, since: since, limit: 50, includeReactions: false))
        #expect(page.data.messages.map(\.rowid) == [3, 5])
    }

    @Test func timeCursorPagesInRowOrder() throws {
        let fixture = Fixture.standard()
        let since = AppleTime.date(fromRaw: minutes(2))
        let first = try #require(try reader(fixture).getThread(.identifier("+15550100"), sinceRowid: nil, since: since, limit: 2, includeReactions: true))
        #expect(first.data.messages.map(\.rowid) == [3, 4])
        #expect(first.meta.hasMore)
        #expect(first.meta.nextSinceRowid == 4)
        let second = try #require(try reader(fixture).getThread(.identifier("+15550100"), sinceRowid: 4, since: since, limit: 2, includeReactions: true))
        #expect(second.data.messages.map(\.rowid) == [5])
        #expect(second.meta.hasMore == false)
    }

    @Test func activeSinceTimesByMessageDateAndReturnsEveryActiveThread() throws {
        let fixture = Fixture()
        fixture.exec("CREATE INDEX fixture_message_date ON message(date)")
        for (rowid, id) in [(1, "lag"), (2, "secs"), (3, "bound"), (4, "old"), (5, "react")] as [(Int64, String)] {
            fixture.chat(rowid, guid: id, identifier: id, handles: [])
        }
        fixture.message(1, chat: 1, text: "join date lags", date: minutes(10))
        fixture.exec("UPDATE chat_message_join SET message_date = 0 WHERE message_id = 1")
        fixture.message(2, chat: 2, text: "legacy seconds", date: minutes(7) / 1_000_000_000)
        fixture.message(3, chat: 3, text: "exactly at the bound", date: minutes(4))
        fixture.message(4, chat: 4, text: "old, join date leads", date: minutes(1))
        fixture.exec("UPDATE chat_message_join SET message_date = \(minutes(20)) WHERE message_id = 4")
        fixture.message(5, chat: 5, text: "old", date: minutes(1))
        fixture.message(6, chat: 5, text: "Loved", date: minutes(9), association: 2000)
        let bound = AppleTime.date(fromRaw: minutes(4))
        let result = try reader(fixture).listThreads(limit: 30, includeLastMessage: true, activeSince: bound)
        #expect(result.data.map(\.threadId) == ["bound", "lag", "secs"])
        #expect(result.data.map(\.lastMessageAt) == ["2026-01-01T00:04:00.000Z", "2026-01-01T00:10:00.000Z", "2026-01-01T00:07:00.000Z"])
        #expect(result.data.allSatisfy { $0.lastMessage == nil })
        #expect(result.meta.activeSince == "2026-01-01T00:04:00.000Z")
        #expect(result.meta.hasMore == false)
        #expect(result.meta.nextCursor == nil)
        let page1 = try reader(fixture).listThreads(limit: 2, includeLastMessage: false, activeSince: bound)
        #expect(page1.data.map(\.threadId) == ["bound", "lag"])
        #expect(page1.meta.hasMore == true)
        #expect(page1.meta.nextCursor == "lag")
        // A new message arriving on a later-page chat between pages must never cause keyset pagination to skip it.
        fixture.message(7, chat: 2, text: "arrived mid-scan", date: minutes(30))
        let page2 = try reader(fixture).listThreads(limit: 2, includeLastMessage: false, activeSince: bound, afterKey: page1.meta.nextCursor)
        #expect(page2.data.map(\.threadId) == ["secs"])
        #expect(page2.meta.hasMore == false)
        #expect(page2.meta.nextCursor == nil)
    }

    @Test func activeSinceDoesNotRenormalizeLegacySecondsNearTheReferenceEpoch() throws {
        let fixture = Fixture()
        fixture.chat(1, guid: "legacy", identifier: "legacy", handles: [])
        fixture.message(1, chat: 1, text: "legacy seconds", date: 35)
        let bound = try #require(AppleTime.parseISO("2001-01-01T00:00:30Z"))
        let result = try reader(fixture).listThreads(limit: 1, includeLastMessage: false, activeSince: bound)
        #expect(result.data.map(\.lastMessageAt) == ["2001-01-01T00:00:35.000Z"])
    }

    @Test func activeSinceKeepsTheListIdentifierAndMinimumRowidAcrossCaseVariants() throws {
        let fixture = Fixture()
        fixture.chat(1, guid: "upper", identifier: "Pat@Example.invalid", handles: [])
        fixture.chat(2, guid: "lower", identifier: "pat@example.invalid", handles: [])
        fixture.message(1, chat: 1, text: "Loved", date: minutes(12), association: 2000)
        fixture.message(2, chat: 2, text: "new date in seconds at low rowid", date: minutes(11) / 1_000_000_000)
        fixture.message(3, chat: 1, text: "earlier active", date: minutes(9))
        fixture.message(4, chat: 1, text: "old at highest rowid", date: minutes(1))
        fixture.exec("UPDATE chat_message_join SET message_date = 0 WHERE message_id = 2")
        let r = try reader(fixture)
        let since = AppleTime.date(fromRaw: minutes(5))
        let list = try r.listThreads(limit: 1, includeLastMessage: false, activeSince: since)
        #expect(list.data.map(\.threadId) == ["Pat@Example.invalid"])
        let chat = try #require(list.data.first)
        #expect(chat.firstActiveRowid == 2)
        let page = try #require(try r.getThread(.identifier(chat.threadId), sinceRowid: chat.firstActiveRowid.map { $0 - 1 }, since: since,
                                            limit: 50, includeReactions: false))
        #expect(page.data.messages.map(\.rowid) == [2, 3])
    }

    @Test func indexedTimeAndRowidCursorsSeekPastLongHistory() throws {
        let fixture = Fixture()
        fixture.chat(1, guid: "work", identifier: "work", handles: [])
        fixture.exec("""
            CREATE INDEX fixture_message_date ON message(date);
            WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n < 5000)
            INSERT INTO message(ROWID, guid, text, date) SELECT n, 'old-' || n, 'old', \(minutes(0)) FROM ids;
            INSERT INTO chat_message_join(chat_id, message_id, message_date) SELECT 1, ROWID, date FROM message;
            """)
        fixture.message(5001, chat: 1, text: "late date", date: minutes(20))
        fixture.message(5002, chat: 1, text: "old date at new rowid", date: minutes(0))
        fixture.message(5003, chat: 1, text: "earlier date in seconds", date: minutes(11) / 1_000_000_000)
        let r = try reader(fixture)
        let since = AppleTime.date(fromRaw: minutes(10))
        let list = try r.listThreads(limit: 1, includeLastMessage: false, activeSince: since)
        let floor = try #require(list.data.first?.firstActiveRowid)
        let maxSteps = try detailSteps(r) {
            let first = try #require(try r.getThread(.identifier("work"), sinceRowid: floor - 1, since: since,
                                                 limit: 1, includeReactions: false))
            #expect(first.data.messages.map(\.rowid) == [5001])
            #expect(first.meta.hasMore)
            let second = try #require(try r.getThread(.identifier("work"), sinceRowid: first.meta.nextSinceRowid, since: since, limit: 1, includeReactions: false))
            #expect(second.data.messages.map(\.rowid) == [5003])
            #expect(!second.meta.hasMore)
        }
        #expect(maxSteps > 0 && maxSteps < 5_000)
        #expect(floor == 5001)
    }

    private func detailSteps(_ reader: Reader, _ work: () throws -> Void) rethrows -> Int32 {
        var maxSteps: Int32 = 0
        try withUnsafeMutablePointer(to: &maxSteps) { counter in
            sqlite3_trace_v2(reader.db.handle, UInt32(SQLITE_TRACE_PROFILE), { _, context, statement, _ in
                guard let context, let statement, let sql = sqlite3_sql(OpaquePointer(statement)),
                      String(cString: sql).hasPrefix("SELECT m.ROWID") else { return 0 }
                let count = sqlite3_stmt_status(OpaquePointer(statement), SQLITE_STMTSTATUS_VM_STEP, 0)
                let observed = context.assumingMemoryBound(to: Int32.self)
                observed.pointee = max(observed.pointee, count)
                return 0
            }, counter)
            defer { sqlite3_trace_v2(reader.db.handle, 0, nil, nil) }
            try work()
        }
        return maxSteps
    }

    @Test func messageInTwoMergedChatsTakesOneSlot() throws {
        let fixture = Fixture.standard()
        fixture.exec("INSERT INTO chat_message_join (chat_id, message_id) VALUES (2, 2)")
        let page = try #require(try reader(fixture).getThread(.identifier("+15550100"), sinceRowid: 1, since: nil, limit: 2, includeReactions: false))
        #expect(page.data.messages.map(\.rowid) == [2, 3])
        #expect(page.meta.hasMore)
    }

    @Test func undecodableEditNeverFallsBackToOldText() {
        let resolved = Reader.resolveText(text: "old words", body: TypedStream.header + [0x84, 0x01, 0x40, 0xFF, 0xFF], edited: true, retracted: false)
        #expect(resolved.text == "")
        #expect(resolved.status == "undecodable")
    }

    @Test func flagsUndecodableEditedAndRetracted() throws {
        let fixture = Fixture.standard()
        let page = try #require(try reader(fixture).getThread(.identifier("test@example.invalid"), sinceRowid: nil, since: nil, limit: 50, includeReactions: false))
        let byRow = Dictionary(uniqueKeysWithValues: page.data.messages.map { ($0.rowid, $0) })
        #expect(byRow[10]?.textStatus == "undecodable")
        #expect(byRow[10]?.text == "")
        #expect(byRow[11]?.text == "new words")
        #expect(byRow[11]?.editedAt == "2026-01-01T00:12:00.000Z")
        #expect(byRow[12]?.retracted == true)
        #expect(byRow[12]?.text == "")
        #expect(byRow[12]?.textStatus == "empty")
        #expect(page.meta.undecodable == 1)
    }

    @Test func selectorsKeepShortCodesApartFromRowids() throws {
        let fixture = Fixture.standard()
        let byIdentifier = try #require(try reader(fixture).getThread(.identifier("12345"), sinceRowid: nil, since: nil, limit: 50, includeReactions: false))
        #expect(byIdentifier.data.messages.map(\.text) == ["code 1234"])
        #expect(byIdentifier.data.messages[0].timestamp == "2025-12-31T23:50:00.000Z")
        #expect(try reader(fixture).getThread(.chatRowid(12345), sinceRowid: nil, since: nil, limit: 50, includeReactions: false) == nil)
        #expect(try reader(fixture).getThread(.chatRowid(4), sinceRowid: nil, since: nil, limit: 50, includeReactions: false)?.data.threadId == "12345")
        #expect(try reader(fixture).getThread(.chatGuid("SMS;-;12345"), sinceRowid: nil, since: nil, limit: 50, includeReactions: false)?.data.threadId == "12345")
        #expect(try reader(fixture).getThread(.identifier("TEST@example.invalid"), sinceRowid: nil, since: nil, limit: 50, includeReactions: false) != nil)
        #expect(try reader(fixture).getThread(.identifier("nobody"), sinceRowid: nil, since: nil, limit: 50, includeReactions: false) == nil)
    }

    @Test func seesRowsStillInTheWriteAheadLog() throws {
        let fixture = Fixture.standard(wal: true)
        fixture.message(13, chat: 3, text: "fresh in wal", date: minutes(20), handle: 3)
        let wal = try FileManager.default.attributesOfItem(atPath: fixture.path + "-wal")[.size] as? Int ?? 0
        #expect(wal > 0)
        let page = try #require(try reader(fixture).getThread(.identifier("chat900001"), sinceRowid: 7, since: nil, limit: 50, includeReactions: false))
        #expect(page.data.messages.map(\.text) == ["fresh in wal"])
    }

    @Test func connectionCannotWrite() throws {
        let fixture = Fixture.standard()
        let db = try ChatDB.open(path: fixture.path)
        #expect(throws: DBError.self) { try db.query("INSERT INTO handle (id) VALUES ('x')", []) { _ in } }
        #expect(throws: DBError.self) { try db.query("PRAGMA query_only = 0", []) { _ in }; try db.query("DELETE FROM message", []) { _ in } }
    }

    @Test func legacySchemaStillWorks() throws {
        let fixture = Fixture(legacy: true)
        fixture.handle(1, "+15550100")
        fixture.chat(1, guid: "iMessage;-;+15550100", identifier: "+15550100", handles: [1])
        fixture.message(1, chat: 1, text: "plain", date: minutes(1), handle: 1)
        let r = try reader(fixture)
        try r.healthCheck()
        #expect(try r.listThreads(limit: 5, includeLastMessage: true).data.first?.lastMessage?.text == "plain")
    }

    @Test func reportsSchemaMismatchMissingAndNoAccess() throws {
        let broken = Fixture(skipTable: "chat_handle_join")
        #expect(throws: DBError.schemaMismatch("table chat_handle_join is missing")) { try ChatDB.open(path: broken.path).validateSchema() }
        #expect(throws: DBError.missing) { try ChatDB.open(path: "/nonexistent/chat.db") }
        let locked = Fixture.standard()
        locked.close()
        chmod(locked.path, 0)
        defer { chmod(locked.path, 0o644) }
        #expect(throws: DBError.noAccess) { try ChatDB.open(path: locked.path) }
    }

    @Test func statsCountOnly() throws {
        let fixture = Fixture.standard()
        let stats = try reader(fixture).stats()
        #expect(stats.threads == 4)
        #expect(stats.threadIdShapes == ["plus_digits": 1, "chat_digits": 1, "short_code": 1, "email": 1])
        #expect(stats.recentMessagesScanned == 10)
        #expect(stats.undecodable == 1)
        #expect(stats.decodedFromBody == 1)
        #expect(stats.edited == 1)
        #expect(stats.editedTextDiffers == 1)
        #expect(stats.retracted == 1)
    }

    @Test func uniformDatesListAndReadTheSameWithoutScanningAChat() throws {
        func build(uniform: Bool) -> Fixture {
            let fixture = Fixture()
            fixture.exec("CREATE INDEX fixture_join_date ON chat_message_join(chat_id, message_date, message_id)")
            fixture.handle(1, "+15550100")
            fixture.handle(2, "test@example.invalid")
            fixture.chat(1, guid: "iMessage;-;+15550100", identifier: "+15550100", handles: [1])
            fixture.chat(2, guid: "SMS;-;+15550100", identifier: "+15550100", service: "SMS", handles: [1])
            fixture.chat(3, guid: "iMessage;-;test@example.invalid", identifier: "Test@example.invalid", handles: [2, 1])
            fixture.chat(4, guid: "iMessage;-;empty", identifier: "empty", handles: [2])
            fixture.message(1, chat: 1, text: "older", date: minutes(1), handle: 1)
            fixture.message(2, chat: 2, text: "newest", date: minutes(10), handle: 1)
            fixture.message(3, chat: 3, text: "middle", date: minutes(5), handle: 2)
            fixture.message(4, chat: 1, text: "Loved", date: minutes(12), handle: 1, association: 2000)
            fixture.exec("INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (1, 2, \(minutes(10)))")
            if !uniform {
                fixture.chat(5, guid: "old", identifier: "old", handles: [])
                fixture.message(5, chat: 5, text: "seconds", date: base / 1_000_000_000 - 600)
            }
            return fixture
        }
        let fast = build(uniform: true), slow = build(uniform: false)
        let fastReader = try reader(fast), slowReader = try reader(slow)
        try fastReader.healthCheck()
        #expect(try fastReader.hasUniformJoinDates())
        #expect(try !slowReader.hasUniformJoinDates())
        let fastList = try fastReader.listThreads(limit: 10, includeLastMessage: true).data, slowList = try slowReader.listThreads(limit: 10, includeLastMessage: true).data
        #expect(fastList.map(\.threadId) == ["+15550100", "Test@example.invalid"])
        #expect(slowList.map(\.threadId) == ["+15550100", "Test@example.invalid", "old"])
        for (one, other) in zip(fastList, slowList) {
            #expect(one.lastMessage == other.lastMessage)
            #expect(one.participants == other.participants)
            #expect(one.chatRowids == other.chatRowids)
            #expect(one.service == other.service)
        }
        #expect(fastList.first?.lastMessage?.text == "newest")
        for (limit, reactions) in [(1, false), (2, false), (2, true), (10, true)] {
            let one = try #require(try fastReader.getThread(.identifier("+15550100"), sinceRowid: nil, since: nil, limit: limit, includeReactions: reactions))
            let other = try #require(try slowReader.getThread(.identifier("+15550100"), sinceRowid: nil, since: nil, limit: limit, includeReactions: reactions))
            #expect(one.data.messages == other.data.messages)
            #expect(one.meta.hasMore == other.meta.hasMore)
        }
        var plan: [String] = []
        try fastReader.db.query("EXPLAIN QUERY PLAN " + fastReader.newestSQL(includeReactions: false), [.int(1), .int(1)]) { plan.append($0.text(3) ?? "") }
        #expect(plan.contains { $0.contains("fixture_join_date") }, "\(plan)")
        #expect(!plan.contains { $0.contains("TEMP B-TREE") }, "\(plan)")
    }

    @Test func timeCursorKeepsMessagesStoredInSeconds() throws {
        let fixture = Fixture()
        fixture.handle(1, "+15550100")
        fixture.chat(1, guid: "iMessage;-;+15550100", identifier: "+15550100", handles: [1])
        fixture.message(1, chat: 1, text: "seconds", date: base / 1_000_000_000, handle: 1)
        fixture.exec("UPDATE chat_message_join SET message_date = \(base)")
        let page = try #require(try reader(fixture).getThread(.identifier("+15550100"), sinceRowid: nil, since: AppleTime.parseISO("2025-12-31T23:59:59Z"), limit: 10, includeReactions: false))
        #expect(page.data.messages.map(\.text) == ["seconds"])
    }
}
