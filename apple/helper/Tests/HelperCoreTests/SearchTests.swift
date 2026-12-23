import Foundation
import Testing
@testable import HelperCore

@Suite struct SearchTests {
    let start = AppleTime.parseISO("2025-12-01T00:00:00Z")!

    func texts(_ fixture: Fixture, _ query: String, _ scope: Reader.SearchScope = .everything, since: Date? = nil) throws -> [String] {
        try #require(try reader(fixture).search(query, in: scope, since: since ?? start, limit: 50)).data.map(\.message.text)
    }

    @Test func findsTextWhereverItIsStoredNewestFirst() throws {
        let fixture = Fixture.standard()
        #expect(try texts(fixture, "O") == ["new words", "group b", "group a", "from body", "hi one", "code 1234"])
        #expect(try texts(fixture, "FROM BODY") == ["from body"])
        #expect(try texts(fixture, "new words") == ["new words"])
        for hidden in ["old words", "gone", "Loved a message"] { #expect(try texts(fixture, hidden).isEmpty) }
        let page = try #require(try reader(fixture).search("nothing like it", since: start))
        #expect(page.data.isEmpty && page.meta.undecodable == 1 && !page.meta.hasMore && page.meta.nextCursor == nil)
    }

    @Test func patternCharactersAreOrdinaryAndQuotesAndCaseMatch() throws {
        let fixture = Fixture.standard()
        fixture.message(20, chat: 1, text: "100% of it", date: minutes(20), handle: 1)
        fixture.message(21, chat: 1, text: "a_b", date: minutes(21), handle: 1)
        fixture.message(22, chat: 1, text: "I can\u{2019}t say \u{201C}no\u{201D}", date: minutes(22), handle: 1)
        fixture.message(23, chat: 1, text: "CAFE\u{301} \u{C4}rger", date: minutes(23), handle: 1)
        #expect(try texts(fixture, "%") == ["100% of it"])
        #expect(try texts(fixture, "_") == ["a_b"])
        #expect(try texts(fixture, "can't say \"NO\"").count == 1)
        #expect(try texts(fixture, "caf\u{E9} \u{E4}RGER").count == 1)
        #expect(try texts(fixture, "cafe ").isEmpty)
        fixture.message(24, chat: 1, text: "10:30\u{202F}PM \u{2014} or later\u{2026}", date: minutes(24), handle: 1)
        #expect(try texts(fixture, "10:30 pm - or later...").count == 1)
    }

    @Test func aContactGivesTheirThreadsWithTheOwnersWordsAndOnlyTheirOwnInGroups() throws {
        let fixture = Fixture.standard()
        fixture.message(30, chat: 3, text: "plan from me", date: minutes(30), fromMe: true, handle: 2)
        fixture.message(31, chat: 3, text: "plan from the other", date: minutes(31), handle: 3)
        fixture.message(32, chat: 3, text: "plan from them", date: minutes(32), handle: 2)
        fixture.message(33, chat: 5, text: "plan with them, from me", date: minutes(33), fromMe: true, handle: 2)
        #expect(try texts(fixture, "plan", .contact("Test@Example.invalid")) == ["plan with them, from me", "plan from them"])
        #expect(try texts(fixture, "plan", .contact("+1 555-0111")) == ["plan from the other"])
        #expect(try texts(fixture, "reply", .contact("+1 (555) 0100")) == ["reply"])
        #expect(try texts(fixture, "sms", .contact("+15550100")) == ["sms msg"])
        #expect(try texts(fixture, "nothing like it", .contact("+15550100")).isEmpty)
        for unknown in ["nobody@example.invalid", "5550100", "chat900001"] {
            #expect(try reader(fixture).search("plan", in: .contact(unknown), since: start) == nil, "\(unknown)")
        }
    }

    @Test func aSecondPersonInAnUnmarkedThreadIsNotTheContact() throws {
        let fixture = Fixture.standard()
        fixture.chat(6, guid: "SMS;-;+15550100x", identifier: "+1 555 0100", service: "SMS", style: 0, handles: [1, 3])
        fixture.message(34, chat: 6, text: "pair from the other", date: minutes(34), handle: 3)
        fixture.message(35, chat: 6, text: "pair from them", date: minutes(35), handle: 1)
        #expect(try texts(fixture, "pair", .contact("+15550100")) == ["pair from them"])
    }

    @Test func aThreadWithOnePersonIsTheirsUnderTheNumberAndTheAddress() throws {
        let fixture = Fixture.standard()
        fixture.handle(5, "+15550122")
        fixture.handle(6, "second@example.invalid")
        fixture.chat(7, guid: "iMessage;-;+15550122", identifier: "+15550122", handles: [6])
        fixture.message(36, chat: 7, text: "solo from them", date: minutes(36), handle: 6)
        fixture.message(37, chat: 7, text: "solo from me", date: minutes(37), fromMe: true)
        for contact in ["+15550122", "second@example.invalid"] {
            #expect(try texts(fixture, "solo", .contact(contact)) == ["solo from me", "solo from them"], "\(contact)")
        }
    }

    @Test func aThreadCoversAllItsChatsAndAnUnknownOneIsNotAnEmptyAnswer() throws {
        let fixture = Fixture.standard()
        #expect(try texts(fixture, "m", .thread("+15550100")) == ["sms msg", "from body"])
        #expect(try texts(fixture, "group", .thread("CHAT900001")) == ["group b", "group a"])
        #expect(try reader(fixture).search("m", in: .thread("+15559999"), since: start) == nil)
    }

    @Test func pagesNewestFirstWithoutRepeatingOrSkippingEvenAtTheSameMoment() throws {
        let fixture = Fixture.standard()
        for i in 0..<1203 { fixture.message(Int64(100 + i), chat: i % 2 == 0 ? 1 : 3, text: i % 3 == 0 ? "needle \(i)" : "hay", date: minutes(100 + Int64(i / 7)), handle: 1) }
        let db = try reader(fixture)
        var seen: [Int64] = [], cursor: SearchCursor?, pages = 0
        repeat {
            let page = try #require(try db.search("needle", since: start, limit: 50, after: cursor))
            seen += page.data.map(\.message.rowid)
            #expect(page.meta.count == page.data.count && page.data.count <= 50)
            #expect(page.meta.hasMore == (page.meta.nextCursor != nil))
            cursor = page.meta.nextCursor.flatMap(SearchCursor.init)
            pages += 1
        } while cursor != nil && pages < 20
        #expect(seen == stride(from: 1200, through: 0, by: -3).map { Int64(100 + $0) })
        #expect(pages == 9)
    }

    @Test func aPageThatRunsOutOfTimeGoesOnWhereItStopped() throws {
        let fixture = Fixture.standard()
        for i in 0..<1100 { fixture.message(Int64(100 + i), chat: 1, text: i % 550 == 0 ? "needle" : "hay", date: minutes(100 + Int64(i)), handle: 1) }
        let db = try reader(fixture)
        var seen: [Int64] = [], cursor: SearchCursor?, pages = 0, undecodable = 0
        repeat {
            let page = try #require(try db.search("needle", since: start, limit: 1, after: cursor, seconds: 0))
            seen += page.data.map(\.message.rowid)
            undecodable += page.meta.undecodable
            cursor = page.meta.nextCursor.flatMap(SearchCursor.init)
            pages += 1
        } while cursor != nil && pages < 20
        #expect(seen == [650, 100])
        #expect(pages > 2 && pages < 20)
        #expect(undecodable == 1)
    }

    @Test func aMessageInTwoThreadsIsOneHitAndADeletedOneIsNone() throws {
        let fixture = Fixture.standard()
        fixture.message(40, chat: 3, text: "twice", date: minutes(40), handle: 2)
        fixture.exec("INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (5, 40, \(minutes(40)))")
        fixture.message(41, chat: 1, text: "twice deleted", date: minutes(41), handle: 1)
        fixture.exec("DELETE FROM chat_message_join WHERE message_id = 41")
        let hit = try #require(try reader(fixture).search("twice", since: start)).data
        #expect(hit.map(\.threadId) == ["chat900001"])
        #expect(try #require(try reader(fixture).search("twice", in: .thread("test@example.invalid"), since: start)).data.map(\.chatRowid) == [5])
    }

    @Test func readsOldDatesAndOldLayouts() throws {
        let fixture = Fixture(legacy: true)
        fixture.handle(1, "+15550100")
        fixture.chat(1, guid: "iMessage;-;+15550100", identifier: "+15550100", handles: [1])
        fixture.message(1, chat: 1, text: "in seconds", date: base / 1_000_000_000, handle: 1)
        fixture.message(2, chat: 1, text: "in nanoseconds", date: minutes(1), handle: 1)
        #expect(try texts(fixture, "in ") == ["in nanoseconds", "in seconds"])
        #expect(try texts(fixture, "in ", since: AppleTime.date(fromRaw: minutes(1))) == ["in nanoseconds"])
        #expect(try texts(Fixture.standard(), "code") == ["code 1234"])
    }

    @Test func theRouteAnswersWithTheMessageFieldsItsThreadAndMeta() throws {
        let fixture = Fixture.standard()
        let r = router(dbPath: fixture.path)
        let routed = send(r, request("/v1/imessage/search?query=group&limit=1&since_iso=2025-12-01T00:00:00Z"))
        #expect(routed.response.status == 200 && routed.rows == 1 && routed.route == "/v1/imessage/search")
        let hit = try #require((json(routed)["data"] as? [[String: Any]])?.first), meta = try #require(json(routed)["meta"] as? [String: Any])
        #expect(hit["id"] as? String == "GUID-7" && hit["rowid"] as? Int == 7 && hit["text"] as? String == "group b" && hit["text_status"] as? String == "ok")
        #expect(hit["thread_id"] as? String == "chat900001" && hit["chat_rowid"] as? Int == 3 && hit["chat_guid"] as? String == "iMessage;+;chat900001" && hit["is_group"] as? Bool == true)
        #expect(hit["from"] as? String == "+15550111" && hit["is_from_me"] as? Bool == false && hit["timestamp"] as? String == "2026-01-01T00:07:00.000Z")
        #expect(meta["count"] as? Int == 1 && meta["has_more"] as? Bool == true)
        let cursor = try #require(meta["next_cursor"] as? String)
        let next = json(send(r, request("/v1/imessage/search?query=group&limit=1&since_iso=2025-12-01T00:00:00Z&cursor=\(cursor)")))
        #expect((next["data"] as? [[String: Any]])?.map { $0["id"] as? String } == ["GUID-6"])
        for bad in ["", "?query=", "?query=%20", "?query=a&limit=0", "?query=a&limit=51", "?query=a&since_iso=soon", "?query=a&cursor=x", "?query=a&cursor=",
                    "?query=a&thread_id=a&contact=b", "?query=a&contact=", "?query=a&contact=%20", "?query=+"] {
            #expect(code(send(r, request("/v1/imessage/search\(bad)"))) == "bad_param", "\(bad)")
        }
        for unknown in ["thread_id=nobody", "contact=nobody"] { #expect(code(send(r, request("/v1/imessage/search?query=a&\(unknown)"))) == "not_found") }
        for words in ["FROM+body", "from%20body", "from+body&contact=+15550100", "from+body&contact=%2B1%20555-0100"] {
            #expect(send(r, request("/v1/imessage/search?query=\(words)&since_iso=2025-12-01T00:00:00Z")).rows == 1, "\(words)")
        }
    }

    @Test func theDefaultLooksBackNinetyDays() throws {
        let fixture = Fixture.standard(), now = Date()
        fixture.message(50, chat: 1, text: "recent fig", date: AppleTime.raw(from: now.addingTimeInterval(-89 * 86400)), handle: 1)
        fixture.message(51, chat: 1, text: "older fig", date: AppleTime.raw(from: now.addingTimeInterval(-91 * 86400)), handle: 1)
        #expect(try #require(try reader(fixture).search("fig")).data.map(\.message.rowid) == [50])
    }

    @Test func otherMachinesReachItOnlyWhenTheAppNamesItAndWithEveryCheck() {
        let fixture = Fixture.standard(), all = grants(), target = "/v1/imessage/search?query=group&since_iso=2025-12-01T00:00:00Z"
        var enabled: Set<String> = ["imessage"]
        func ask(_ reads: Set<String>?, auth: String? = "Bearer \(token)", peer: UInt32 = tailnetPeer) -> Routed {
            let listener = Listener.tailnet(allowed: [tailnetPeer]), sources: [SourceModule] = [IMessageSource(dbPath: fixture.path)]
            let settings = reads.map { RouterSettings(listener: listener, liveGrants: { all }, liveEnabled: { enabled }, sources: sources, version: "test", tailnetReads: $0) }
                ?? RouterSettings(listener: listener, liveGrants: { all }, liveEnabled: { enabled }, sources: sources, version: "test")
            return send(Router(settings: settings, localAddresses: { [macTailnet] }), request(target, auth: auth, host: tailnetHost), peer: peer)
        }
        let named: Set<String> = ["/v1/imessage/search"]
        #expect(ask(named).response.status == 200)
        #expect(code(ask(nil)) == "not_found")
        #expect(code(ask(["/v1/imessage/threads", "/v1/imessage/thread"])) == "not_found")
        #expect(code(ask(named, auth: nil)) == "unauthorized")
        #expect(code(ask(named, auth: "Bearer \(statusToken)")) == "insufficient_scope")
        #expect(code(ask(named, peer: strangerPeer)) == "forbidden_source")
        enabled = []
        #expect(code(ask(named)) == "source_disabled")
    }
}
