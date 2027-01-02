//! What a save does, who may make it, and what the caller is told.

mod common;

use common::{Test, by_agent, local, member, new_page, with};
use gbrain_records::row_num;
use gbrain_records::rows::{Change, Chunk, Fact, Source};
use gbrain_save::commands::Who;
use gbrain_save::memory::fact_id;
use gbrain_save::page::revision;
use serde_json::{Value, json};

const ALICE: &str =
    "---\ntitle: \"Alice\"\ntags: [a,   b]   # odd\n---\n# Alice\n\nShe likes tea.\t\n\nLast line";

#[test]
fn a_page_is_saved_as_it_is_and_read_back_at_once() {
    let b = Test::new("put");
    let saved = by_agent(ALICE);
    let bob = member("bob", "team");
    let a = b.ok(
        &bob,
        "put_page",
        with(
            &new_page("People/Alice", ALICE, "r1"),
            json!({ "reason": "met her" }),
        ),
    );
    assert_eq!(
        (
            &a["slug"],
            &a["status"],
            &a["state"],
            &a["source_id"],
            &a["request_id"]
        ),
        (
            &json!("people/alice"),
            &json!("created_or_updated"),
            &json!("committed"),
            &json!("team"),
            &json!("r1")
        )
    );
    assert_eq!(
        (&a["persistence"]["git_state"], &a["revision"]),
        (&json!("queued"), &json!(revision(&saved)))
    );
    assert_eq!(b.text("team", "people/alice").unwrap(), saved);
    let read = b.ok(
        &member("carol", "team"),
        "get_page",
        json!({ "slug": "people/alice", "include_content": true }),
    );
    assert_eq!(
        (
            &read["content"],
            &read["revision"],
            &read["title"],
            &read["compiled_truth"]
        ),
        (
            &json!(saved),
            &a["revision"],
            &json!("Alice"),
            &json!("# Alice\n\nShe likes tea.\t\n\nLast line")
        )
    );
    // And in Git, under his name and with his key.
    b.commit("team");
    assert_eq!(b.in_git("team", "people/alice").unwrap(), saved);
    let log = b.git("team", &["log", "-1", "--format=%an|%ae|%B"]);
    assert!(
        log.starts_with("bob|bob@example.com|met her\n") && log.contains(" with bob's laptop"),
        "{log}"
    );
}

#[test]
fn a_page_is_found_by_the_name_it_was_saved_under() {
    let b = Test::new("names");
    let bob = member("bob", "team");
    for (n, (given, slug)) in [
        ("Notes/Caf\u{e9}", "notes/cafe"),
        ("notes/cafe\u{301}-2", "notes/cafe-2"),
        ("_index", "_index"),
        ("v1.0.0", "v1.0.0"),
        ("people/\u{674e}", "people/\u{674e}"),
    ]
    .into_iter()
    .enumerate()
    {
        assert_eq!(
            b.ok(&bob, "put_page", new_page(given, "x\n", &format!("r{n}")))["slug"],
            slug
        );
        assert_eq!(
            b.ok(&bob, "get_page", json!({ "slug": given }))["slug"],
            slug
        );
        assert_eq!(b.text("team", slug).unwrap(), by_agent("x\n"));
    }
    // Files that nobody reads as pages.
    for slug in ["log", "readme/index", "build/plan", "notes/schema"] {
        assert_eq!(
            b.code(&bob, "put_page", new_page(slug, "x\n", slug)),
            "invalid_params",
            "{slug}"
        );
    }
    let titled = "---\ntitle: All of it\n---\nx\n";
    b.ok(&bob, "put_page", new_page("notes/index", titled, "s1"));
    assert_eq!(
        b.ok(&bob, "get_page", json!({ "slug": "notes/index" }))["title"],
        "All of it"
    );
    assert_eq!(
        b.code(
            &bob,
            "put_page",
            with(
                &new_page("notes/index", "x\n", "s2"),
                json!({ "force": true })
            )
        ),
        "invalid_params"
    );
}

#[test]
fn a_repeated_request_is_saved_once() {
    let mut b = Test::new("repeat");
    let bob = member("bob", "team");
    let first = b.ok(&bob, "put_page", new_page("a", "one\n", "r1"));
    let edit = json!({ "slug": "a", "expected_revision": revision(&by_agent("one\n")), "edits": [{ "old_text": "one", "new_text": "two" }], "request_id": "r2" });
    let second = b.ok(&bob, "edit_page", edit.clone());
    // Both again, though the page is another one by now.
    assert_eq!(b.ok(&bob, "put_page", new_page("a", "one\n", "r1")), first);
    assert_eq!(b.ok(&bob, "edit_page", edit), second);
    assert_eq!(b.text("team", "a").unwrap(), by_agent("two\n"));
    assert_eq!(
        b.code(&bob, "put_page", new_page("a", "other\n", "r1")),
        "idempotency_conflict"
    );
    // Another person's request of the same name is another one.
    b.ok(
        &member("carol", "team"),
        "put_page",
        new_page("c", "hers\n", "r1"),
    );
    assert_eq!(b.text("team", "c").unwrap(), by_agent("hers\n"));
    // A fact isn't there twice, and gets the same id.
    let fact = json!({ "fact": "Bob plays chess", "provenance": "chat", "share": true, "request_id": "r3" });
    let first = b.ok(&bob, "remember", fact.clone());
    assert_eq!(b.ok(&bob, "remember", fact.clone()), first);
    assert_eq!(
        b.text("team", "memory/unattributed")
            .unwrap()
            .matches("Bob plays chess")
            .count(),
        1
    );
    // After a rebuild the first answer is gone, and it still isn't saved again.
    b.commit("team");
    b.rebuilt();
    let again = b.ok(&bob, "remember", fact);
    assert_eq!(
        (&again["status"], &again["persistence"]["git_state"]),
        (&json!("already_saved"), &json!("committed"))
    );
    assert_eq!(
        b.text("team", "memory/unattributed")
            .unwrap()
            .matches("Bob plays chess")
            .count(),
        1
    );
}

#[test]
fn a_change_of_an_older_version_is_refused() {
    let b = Test::new("versions");
    let bob = member("bob", "team");
    b.write("team", "a", "one\n");
    let put = |more: Value, r: &str| with(&new_page("a", "mine\n", r), more);
    assert_eq!(
        b.code(&bob, "put_page", put(json!({}), "r1")),
        "revision_required"
    );
    assert_eq!(
        b.code(
            &bob,
            "put_page",
            put(json!({ "expected_revision": "0" }), "r2")
        ),
        "revision_conflict"
    );
    assert_eq!(
        b.code(
            &bob,
            "delete_page",
            json!({ "slug": "a", "request_id": "r3" })
        ),
        "revision_required"
    );
    b.ok(&bob, "put_page", put(json!({ "force": true }), "r5"));
    assert_eq!(b.text("team", "a").unwrap(), by_agent("mine\n"));
    // A fact goes on top of whatever somebody has written there in the moment before it's saved.
    let say = |fact: &str, r: &str| json!({ "fact": fact, "provenance": "chat", "entity": "No Such Page", "source_id": "team", "request_id": r });
    b.ok(&bob, "remember", say("one", "r6"));
    *b.first.borrow_mut() = Some(Box::new(|b| {
        b.write(
            "team",
            "memory/unattributed",
            &b.text("team", "memory/unattributed")
                .unwrap()
                .replace("Facts without a page", "His title"),
        )
    }));
    b.ok(&bob, "remember", say("two", "r7"));
    let text = b.text("team", "memory/unattributed").unwrap();
    assert!(
        text.contains("title: His title\n")
            && text.contains("| 1 | one |")
            && text.contains("| 2 | two |"),
        "{text}"
    );
}

#[test]
fn who_may_save_where() {
    let b = Test::new("rights");
    let put = |source: &str, r: &str| {
        with(
            &new_page("x", "x\n", r),
            json!({ "source_id": source, "force": true }),
        )
    };
    let bob = member("bob", "team");
    for (who, source, code) in [
        (&bob, "team", ""),
        (&bob, "bob", ""),
        (&bob, "alice", "permission_denied"),
        (&bob, "nowhere", "permission_denied"),
        (&local(), "alice", ""),
        (&local(), "nowhere", "unknown_source"),
        (&member("olga", "team"), "alice", "permission_denied"),
        (&member("nobody", "team"), "team", "permission_denied"),
        (
            &Who {
                source: Some("alice".into()),
                ..bob.clone()
            },
            "alice",
            "permission_denied",
        ),
        (
            &Who {
                read_only: true,
                ..bob.clone()
            },
            "team",
            "permission_denied",
        ),
        (
            &Who {
                read_only: true,
                ..bob.clone()
            },
            "bob",
            "permission_denied",
        ),
        (&Who::default(), "team", "permission_denied"),
    ] {
        let said = b.code(
            who,
            "put_page",
            put(source, &format!("{source} {:?}", who.read_only)),
        );
        assert!(
            if code.is_empty() {
                said.starts_with("saved")
            } else {
                said == code
            },
            "{:?} {source}: {said}",
            who.caller
        );
    }
    // Whoever is disabled in the moment before it's written saves nothing.
    *b.first.borrow_mut() = Some(Box::new(|b| b.disable("bob")));
    assert_eq!(b.code(&bob, "remember", json!({ "fact": "late", "provenance": "chat", "entity": "No Such Page", "share": true, "request_id": "late" })), "permission_denied");
    assert_eq!(b.text("team", "memory/unattributed"), None);
    assert_eq!(
        b.code(&bob, "get_page", json!({ "slug": "x" })),
        "permission_denied"
    );
    b.source("team", &[], true);
    assert_eq!(
        b.code(&local(), "put_page", put("team", "archived")),
        "unknown_source"
    );
    // What only the program in front of the engine may say isn't a parameter.
    assert_eq!(
        b.code(
            &local(),
            "put_page",
            with(&new_page("y", "y", "y"), json!({ "member": "olga" }))
        ),
        "invalid_params"
    );
}

#[test]
fn a_page_he_read_in_another_source_is_not_made_again_in_his_usual_one() {
    let b = Test::new("elsewhere");
    let bob = member("bob", "team");
    let secret = "---\nvisibility: private\n---\nx\n";
    b.write("bob", "a", secret);
    let refused = |name: &str, params: Value| {
        let e = b.ask(&bob, name, params).unwrap_err();
        assert!(
            e.code == "invalid_params" && e.suggestion.contains("source_id: bob "),
            "{name}: {e:?}"
        );
    };
    // Sent back without its mark, it would be open to everybody.
    refused(
        "put_page",
        with(&new_page("a", "x and y\n", "r1"), json!({ "force": true })),
    );
    refused(
        "edit_page",
        json!({ "slug": "a", "expected_revision": revision(secret), "edits": [{ "old_text": "x", "new_text": "y" }], "request_id": "r2" }),
    );
    refused(
        "delete_page",
        json!({ "slug": "a", "expected_revision": revision(secret), "request_id": "r3" }),
    );
    assert_eq!(
        (b.text("team", "a"), b.text("bob", "a").as_deref()),
        (None, Some(secret))
    );
    // Whoever can't read it learns nothing of it.
    assert_eq!(
        b.ok(
            &member("carol", "team"),
            "put_page",
            new_page("a", "hers\n", "r1")
        )["source_id"],
        "team"
    );
    // He says which one he means, or both have one by now.
    b.ok(
        &bob,
        "put_page",
        with(
            &new_page("a", "x and y\n", "r4"),
            json!({ "source_id": "bob", "force": true }),
        ),
    );
    assert!(b.text("bob", "a").unwrap().contains("visibility: private"));
    b.ok(
        &bob,
        "put_page",
        with(&new_page("a", "his\n", "r5"), json!({ "force": true })),
    );
    assert_eq!(b.text("team", "a").unwrap(), by_agent("his\n"));
}

#[test]
fn a_private_page_stays_private_and_belongs_to_the_owner_of_its_source() {
    let b = Test::new("private");
    let (alice, bob) = (member("alice", "alice"), member("bob", "team"));
    let secret = "---\ntitle: S\nvisibility: private\n---\nsecret\n";
    let a = b.ok(&alice, "put_page", new_page("s", secret, "r1"));
    assert_eq!(
        (&a["visibility"], &a["persistence"]["git_state"]),
        (&json!("private"), &json!("private"))
    );
    assert_eq!(
        b.code(&member("olga", "team"), "get_page", json!({ "slug": "s" })),
        "page_not_found"
    );
    // New texts without the mark, whole and by an edit, keep it.
    let now = |b: &Test| b.revision("alice", "s");
    let a = b.ok(
        &alice,
        "put_page",
        with(
            &new_page("s", "---\ntitle: S\n---\nmore\n", "r2"),
            json!({ "expected_revision": now(&b) }),
        ),
    );
    assert_eq!(
        (&a["visibility"], &a["notices"][0]["code"]),
        (&json!("private"), &json!("visibility_kept"))
    );
    b.ok(&alice, "edit_page", json!({ "slug": "s", "expected_revision": now(&b), "edits": [{ "old_text": "visibility: private\n", "new_text": "" }], "request_id": "r3" }));
    assert_eq!(
        b.text("alice", "s").unwrap(),
        "---\ntitle: S\ntrust_tier: agent_written\nvisibility: private\n---\nmore\n"
    );
    // Only its owner can say otherwise.
    b.ok(&alice, "edit_page", json!({ "slug": "s", "expected_revision": now(&b), "edits": [{ "old_text": "private", "new_text": "world" }], "request_id": "r4" }));
    b.ok(
        &member("alice", "team"),
        "get_page",
        json!({ "slug": "s", "source_id": "alice" }),
    );

    // In the shared source it would be the brain owner's, so Bob is told to use his own.
    let e = b
        .ask(&bob, "put_page", new_page("s", secret, "r5"))
        .unwrap_err();
    assert_eq!(
        (e.code.as_ref(), e.suggestion.contains("source_id: bob")),
        ("visibility_not_applied", true)
    );
    b.write("team", "open", "text\n");
    let edit = json!({ "slug": "open", "expected_revision": b.revision("team", "open"), "request_id": "r6", "section": { "heading": "x", "mode": "append", "content": "y", "create_if_missing": true } });
    b.ok(&bob, "edit_page", edit);
    assert_eq!(
        b.code(
            &bob,
            "put_page",
            with(&new_page("open", secret, "r7"), json!({ "force": true }))
        ),
        "visibility_not_applied"
    );
    // The brain's owner marks one there, and from then on it's gone for the others, with its name taken.
    b.ok(
        &member("olga", "team"),
        "put_page",
        with(&new_page("open", secret, "r8"), json!({ "force": true })),
    );
    for (name, params) in [
        ("get_page", json!({ "slug": "open" })),
        (
            "put_page",
            with(&new_page("open", "mine\n", "r9"), json!({ "force": true })),
        ),
        (
            "edit_page",
            json!({ "slug": "open", "expected_revision": "x", "edits": [{ "old_text": "secret", "new_text": "x" }], "request_id": "r10" }),
        ),
        (
            "delete_page",
            json!({ "slug": "open", "force": true, "request_id": "r11" }),
        ),
        (
            "restore_page",
            json!({ "slug": "open", "request_id": "r12" }),
        ),
    ] {
        assert_eq!(b.code(&bob, name, params), "page_not_found", "{name}");
    }
    assert_eq!(b.text("team", "open").unwrap(), by_agent(secret));
    // Deleted, it's still hers.
    b.ok(
        &member("olga", "team"),
        "delete_page",
        json!({ "slug": "open", "force": true, "request_id": "r13" }),
    );
    assert_eq!(
        b.code(
            &bob,
            "restore_page",
            json!({ "slug": "open", "request_id": "r14" })
        ),
        "page_not_found"
    );
    assert_eq!(
        b.code(
            &bob,
            "get_page",
            json!({ "slug": "open", "include_deleted": true })
        ),
        "page_not_found"
    );
    assert_eq!(
        b.ok(
            &member("olga", "team"),
            "restore_page",
            json!({ "slug": "open", "request_id": "r15" })
        )["visibility"],
        "private"
    );
}

#[test]
fn a_fact_goes_where_he_says_or_to_his_own_source() {
    let b = Test::new("where");
    let fact = |more: Value, r: &str| {
        with(
            &json!({ "fact": format!("fact {r}"), "provenance": "chat", "request_id": r }),
            more,
        )
    };
    let (bob, carol) = (member("bob", "team"), member("carol", "team"));
    let own = b.ok(&bob, "remember", fact(json!({}), "r1"));
    assert_eq!(
        (&own["source_id"], &own["visibility"], &own["warnings"]),
        (&json!("bob"), &json!("world"), &json!(["NO_ENTITY"]))
    );
    assert_eq!(
        b.ok(&bob, "remember", fact(json!({ "share": true }), "r2"))["source_id"],
        "team"
    );
    assert_eq!(
        b.ok(
            &carol,
            "remember",
            fact(json!({ "source_id": "team" }), "r3")
        )["source_id"],
        "team"
    );
    let e = b
        .ask(&carol, "remember", fact(json!({}), "r4"))
        .unwrap_err();
    assert_eq!(e.code, "invalid_params");
    assert!(e.suggestion.contains("share: true") && e.suggestion.contains("source_id"));
    assert_eq!(
        b.ok(&local(), "remember", fact(json!({}), "r5"))["source_id"],
        "team"
    );
    // Private: on a page of its own in the source that is his.
    let mine = b.ok(
        &bob,
        "remember",
        fact(json!({ "visibility": "private", "entity": "Zed" }), "r6"),
    );
    assert_eq!(
        (
            &mine["source_id"],
            &mine["page"],
            &mine["notices"][0]["code"]
        ),
        (
            &json!("bob"),
            &json!("memory/private"),
            &json!("entity_not_attached")
        )
    );
    assert!(
        b.text("bob", "memory/private")
            .unwrap()
            .contains("visibility: private\n")
    );
    // Beside the page it's about if that one is open, and on it if it's private too.
    b.write("bob", "people/zed", "open\n");
    b.write("bob", "people/yan", "---\nvisibility: private\n---\nhers\n");
    for (r, entity, page) in [
        ("r9", "people/zed", "people/memory/unattributed"),
        ("r10", "people/yan", "people/yan"),
    ] {
        let a = b.ok(
            &bob,
            "remember",
            fact(json!({ "visibility": "private", "entity": entity }), r),
        );
        assert_eq!(
            (&a["page"], &a["entity_slug"], &a["notices"]),
            (&json!(page), &json!(entity), &Value::Null),
            "{a}"
        );
        assert!(
            a["id"].is_string()
                && b.text("bob", page)
                    .unwrap()
                    .contains("visibility: private\n")
        );
        assert_eq!(
            b.code(
                &carol,
                "forget",
                json!({ "fact_id": a["id"], "request_id": r })
            ),
            "not_found"
        );
    }
    assert_eq!(b.text("bob", "people/zed").unwrap(), "open\n");
    assert_eq!(
        b.code(
            &bob,
            "remember",
            fact(
                json!({ "visibility": "private", "source_id": "team" }),
                "r7"
            )
        ),
        "visibility_not_applied"
    );
    assert_eq!(
        b.code(
            &member("carol", "team"),
            "forget",
            json!({ "fact_id": mine["id"], "request_id": "r8" })
        ),
        "not_found"
    );
    assert!(b.text("team", "memory/private").is_none());
}

#[test]
fn a_fact_is_about_whom_he_names_and_nobody_is_guessed() {
    let b = Test::new("entity");
    let bob = member("bob", "team");
    for (slug, title) in [
        ("people/dora", "Dora"),
        ("people/eve-1", "Eve"),
        ("people/eve-2", "Eve"),
    ] {
        b.write("team", slug, &format!("---\ntitle: {title}\n---\ntext\n"));
    }
    let say = |entity: &str, r: &str| {
        b.ok(&bob, "remember", json!({ "fact": "Dora likes tea", "provenance": "chat", "entity": entity, "source_id": "team", "request_id": r }))
    };
    for (entity, page, about, code) in [
        ("people/dora", "people/dora", "people/dora", Value::Null),
        ("dora", "people/dora", "people/dora", Value::Null),
        (
            "Eve",
            "memory/unattributed",
            "eve",
            json!("entity_ambiguous"),
        ),
        (
            "people/frank",
            "memory/unattributed",
            "people/frank",
            json!("entity_page_missing"),
        ),
    ] {
        let a = say(entity, entity);
        assert_eq!(
            (&a["page"], &a["entity_slug"], &a["notices"][0]["code"]),
            (&json!(page), &json!(about), &code),
            "{entity}"
        );
    }
    let once = say("people/dora", "again");
    assert_eq!(
        (&once["status"], once["id"].is_string()),
        (&json!("duplicate"), true)
    );
    assert_eq!(
        b.text("team", "people/dora")
            .unwrap()
            .matches("likes tea")
            .count(),
        1
    );
    let held = b.text("team", "memory/unattributed").unwrap();
    assert!(
        held.contains("| eve |\n") && held.contains("| people/frank |\n"),
        "{held}"
    );
}

#[test]
fn forgetting_strikes_out_that_fact_and_no_other() {
    let b = Test::new("forget");
    let bob = member("bob", "team");
    let say = |entity: &str, more: Value, r: &str| {
        b.ok(&bob, "remember", with(&json!({ "fact": "likes tea", "provenance": "chat", "entity": entity, "source_id": "team", "request_id": r }), more))
    };
    let (x, y) = (
        say("people/x", json!({}), "r1"),
        say("people/y", json!({}), "r2"),
    );
    assert_ne!(x["id"], y["id"]);
    let a = b.ok(
        &bob,
        "forget",
        json!({ "fact_id": x["id"], "request_id": "r3" }),
    );
    assert_eq!(
        (&a["expired"], &a["reason"], &a["source_id"]),
        (&json!(true), &json!("memory withdrawn"), &json!("team"))
    );
    let page = b.text("team", "memory/unattributed").unwrap();
    assert!(
        page.contains("| 1 | ~~likes tea~~ |") && page.contains("| 2 | likes tea |"),
        "{page}"
    );
    assert_eq!(
        b.code(&bob, "forget", json!({ "id": x["id"], "request_id": "r4" })),
        "not_found"
    );
    assert_eq!(b.text("team", "memory/unattributed").unwrap(), page);
    // An id the brain never gave, or gave to a page.
    for id in [
        json!(999),
        json!("999"),
        json!("people/x"),
        json!(0),
        json!(-1),
        json!("1.5"),
    ] {
        assert_eq!(
            b.code(&bob, "forget", json!({ "fact_id": id, "request_id": "r5" })),
            "not_found",
            "{id}"
        );
    }
    // One in place of another.
    let new = say(
        "people/y",
        json!({ "fact": "likes coffee", "replaces": y["id"] }),
        "r6",
    );
    assert_eq!(
        (&new["status"], &new["replaced"]),
        (&json!("superseded"), &y["id"])
    );
    let page = b.text("team", "memory/unattributed").unwrap();
    assert!(
        page.contains("| 2 | ~~likes tea~~ |")
            && page.contains("superseded by #3")
            && page.contains("| 3 | likes coffee |"),
        "{page}"
    );
    // Who said it stays at the end, also of a row that ended, and the new row has its own.
    for (n, origin, note) in [
        ("r8", "tool_output", "origin: outside text"),
        ("r9", "inferred", "origin: agent"),
    ] {
        let old = say(
            "people/y",
            json!({ "fact": n, "content_origin": origin }),
            n,
        );
        say(
            "people/y",
            json!({ "fact": format!("{n} now"), "replaces": old["id"], "content_origin": "user_said" }),
            &format!("{n} now"),
        );
        let page = b.text("team", "memory/unattributed").unwrap();
        let has =
            |start: &str, end: &str| page.lines().any(|l| l.contains(start) && l.contains(end));
        assert!(
            has(&format!("| ~~{n}~~ |"), &format!(" \\| {note} |"))
                && has(
                    &format!("| {n} now |"),
                    "| chat | origin: user, told to an agent |"
                ),
            "{page}"
        );
    }
    // Whoever only reads the source can't.
    let carol = member("carol", "carol");
    assert_eq!(
        b.code(
            &carol,
            "forget",
            json!({ "fact_id": new["id"], "request_id": "r7" })
        ),
        "permission_denied"
    );
}

#[test]
fn facts_of_others_are_kept_and_not_shown() {
    let b = Test::new("hidden");
    let (olga, bob) = (member("olga", "team"), member("bob", "team"));
    let table = "---\ntitle: P\n---\nintro\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|--|--|--|--|--|--|--|--|--|--|\n| 5 | open | fact | 1.0 | world | medium |  |  | chat |  |\n|2| hidden |fact|1.0|private|medium||||\n<!--- gbrain:facts:end -->\n\nend\n";
    b.write("team", "p", table);
    let read = b.ok(
        &bob,
        "get_page",
        json!({ "slug": "p", "include_content": true }),
    );
    assert!(!read.to_string().contains("| hidden |"), "{read}");
    let edit = |who: &Who, old: &str, new: &str, r: &str| json!({ "slug": "p", "expected_revision": b.ok(who, "get_page", json!({ "slug": "p" }))["revision"], "edits": [{ "old_text": old, "new_text": new }], "request_id": r });
    b.ok(&bob, "edit_page", edit(&bob, "intro", "INTRO", "r1"));
    let table = &by_agent(table);
    assert_eq!(
        b.text("team", "p").unwrap(),
        table.replace("intro", "INTRO")
    );
    // He can't find out by trying, also not with the revision, which is of what he reads.
    assert_eq!(
        read["revision"],
        revision(read["content"].as_str().unwrap())
    );
    assert_eq!(
        b.code(&bob, "edit_page", edit(&bob, "hidden", "x", "r2")),
        "edit_no_match"
    );
    assert_eq!(
        b.code(&olga, "edit_page", edit(&olga, "hidden", "x", "r3")),
        "edit_protected_span"
    );
    let read = b.ok(
        &bob,
        "get_page",
        json!({ "slug": "p", "include_content": true }),
    );
    for guess in ["hidden", "something else"] {
        let new = read["content"].as_str().unwrap().replace("<!--- gbrain:facts:end", &format!("| 2 | {guess} | fact | 1.0 | world | medium |  |  | chat |  |\n<!--- gbrain:facts:end"));
        assert_eq!(
            b.code(
                &bob,
                "put_page",
                with(
                    &new_page("p", &new, guess),
                    json!({ "expected_revision": read["revision"] })
                )
            ),
            "invalid_params"
        );
    }
    // The text he read, changed and sent back.
    let new = read["content"]
        .as_str()
        .unwrap()
        .replace("\nend\n", "\nEND\n");
    b.ok(
        &bob,
        "put_page",
        with(
            &new_page("p", &new, "r4"),
            json!({ "expected_revision": read["revision"] }),
        ),
    );
    let table = &table.replace("intro", "INTRO");
    assert_eq!(
        b.text("team", "p").unwrap(),
        table.replace("\nend\n", "\nEND\n")
    );
    // A table nobody can read.
    b.write("team", "p", &table.replace("|2| hidden", "|x| hidden"));
    let read = b.ok(
        &bob,
        "get_page",
        json!({ "slug": "p", "include_content": true }),
    );
    assert!(
        !read.to_string().contains("| hidden |")
            && read["content"].as_str().unwrap().ends_with("\n\nend\n"),
        "{read}"
    );
    b.ok(&bob, "edit_page", edit(&bob, "INTRO", "x", "r5"));
    assert_eq!(
        b.text("team", "p").unwrap(),
        table
            .replace("|2| hidden", "|x| hidden")
            .replace("INTRO", "x")
    );
}

#[test]
fn a_deleted_page_comes_back_and_a_purged_one_does_not() {
    let mut b = Test::new("delete");
    let bob = member("bob", "team");
    b.write("team", "a", ALICE);
    let a = b.ok(
        &bob,
        "delete_page",
        json!({ "slug": "a", "expected_revision": b.revision("team", "a"), "request_id": "r1" }),
    );
    assert_eq!(
        (&a["status"], b.text("team", "a")),
        (&json!("soft_deleted"), None)
    );
    assert_eq!(
        b.code(&bob, "get_page", json!({ "slug": "a" })),
        "page_not_found"
    );
    assert_eq!(
        b.ok(
            &bob,
            "get_page",
            json!({ "slug": "a", "include_deleted": true })
        )["content"],
        ALICE
    );
    assert_eq!(
        b.ok(
            &bob,
            "restore_page",
            json!({ "slug": "a", "request_id": "r2" })
        )["revision"],
        revision(ALICE)
    );
    assert_eq!(b.text("team", "a").unwrap(), ALICE);
    assert_eq!(
        b.code(
            &bob,
            "restore_page",
            json!({ "slug": "a", "request_id": "r3" })
        ),
        "invalid_params"
    );

    let purge = |more: Value, r: &str| {
        with(
            &json!({ "slug": "a", "purge": true, "request_id": r }),
            more,
        )
    };
    assert_eq!(
        b.code(
            &member("olga", "team"),
            "delete_page",
            purge(json!({ "force": true }), "r4")
        ),
        "permission_denied"
    );
    assert_eq!(
        b.code(&local(), "delete_page", purge(json!({}), "r5")),
        "revision_required"
    );
    let a = b.ok(
        &local(),
        "delete_page",
        purge(json!({ "force": true }), "r6"),
    );
    assert!(a["status"] == "purged" && a["residuals"].as_str().unwrap().contains("Git's history"));
    b.commit("team");
    for _ in 0..2 {
        assert_eq!(
            b.code(
                &local(),
                "restore_page",
                json!({ "slug": "a", "request_id": "r7" })
            ),
            "page_not_found"
        );
        assert_eq!((b.text("team", "a"), b.in_git("team", "a")), (None, None));
        b.rebuilt();
    }
}

#[test]
fn an_id_from_before_a_rebuild_never_hits_another_fact() {
    let mut b = Test::new("rebuilt");
    let bob = member("bob", "team");
    // The later pages come first in the folder.
    let old: Vec<Value> = (0..6)
        .map(|n| {
            let slug = format!("p{}", 9 - n);
            b.ok(&bob, "put_page", new_page(&slug, "x\n", &slug));
            let say = json!({ "fact": format!("fact {n}"), "provenance": "chat", "entity": slug, "share": true, "request_id": format!("f{n}") });
            b.ok(&bob, "remember", say)["id"].clone()
        })
        .collect();
    b.commit("team");
    b.rebuilt();
    let all = |b: &Test| {
        (4..10)
            .map(|n| b.text("team", &format!("p{n}")).unwrap())
            .collect::<String>()
    };
    for (n, id) in old.iter().enumerate() {
        let said = b.code(
            &bob,
            "forget",
            json!({ "fact_id": id, "request_id": format!("g{n}") }),
        );
        assert_eq!(said, "not_found", "{id}: {}", all(&b));
    }
    assert_eq!(all(&b).matches("~~").count(), 0);
}

#[test]
fn a_save_that_git_did_not_take_is_merged_or_given_up() {
    let b = Test::new("held");
    let (bob, carol) = (member("bob", "team"), member("carol", "team"));
    b.ok(&bob, "put_page", new_page("a", "bob's\n", "r1"));
    b.by_hand("team", "a", "Git's\n");
    b.commit("team");
    let number = b.brain().held("team")[0].id.clone();
    assert_eq!(
        b.ok(&bob, "get_page", json!({ "slug": "a" }))["compiled_truth"],
        "Git's\n"
    );
    let own = b.ok(&bob, "get_write_request", json!({ "request_id": "r1" }));
    assert_eq!(
        (
            &own["state"],
            &own["write_conflict"]["pages"][0]["held"],
            &own["write_conflict"]["pages"][0]["now"]
        ),
        (
            &json!("conflict"),
            &json!(by_agent("bob's\n")),
            &json!("Git's\n")
        )
    );
    // Anybody who reads the page can merge it, by the number in the list.
    let all = b.ok(&carol, "list_write_conflicts", json!({}));
    assert_eq!(
        (
            &all["conflicts"][0]["request_id"],
            &all["conflicts"][0]["saved_by"]
        ),
        (&json!(number), &json!("bob"))
    );
    let merged = with(
        &new_page("a", "both\n", "r3"),
        json!({ "expected_revision": b.revision("team", "a") }),
    );
    b.ok(&carol, "put_page", merged);
    b.ok(
        &bob,
        "cancel_write_request",
        json!({ "request_id": number }),
    );
    assert_eq!(
        (
            b.text("team", "a").unwrap().as_str(),
            b.ok(&carol, "list_write_conflicts", json!({}))
        ),
        (by_agent("both\n").as_str(), json!({ "conflicts": [] }))
    );

    b.commit("team");
    b.ok(
        &bob,
        "put_page",
        with(&new_page("a", "bob's\n", "r4"), json!({ "force": true })),
    );
    assert_eq!(
        b.code(&bob, "cancel_write_request", json!({ "request_id": "r4" })),
        "invalid_params"
    );
    b.by_hand("team", "a", &by_agent("Git's again\n"));
    b.commit("team");
    let number = b.brain().held("team")[0].id.clone();
    let secret = "---\nvisibility: private\n---\nx\n";
    b.write("team", "a", secret);
    assert_eq!(
        b.ok(&carol, "list_write_conflicts", json!({})),
        json!({ "conflicts": [] })
    );
    assert_eq!(
        b.code(
            &carol,
            "cancel_write_request",
            json!({ "request_id": number })
        ),
        "not_found"
    );
    b.ok(
        &member("olga", "team"),
        "cancel_write_request",
        json!({ "request_id": number }),
    );
    assert_eq!(b.text("team", "a").unwrap(), secret);
    assert_eq!(b.brain().held("team").len(), 0);
    assert_eq!(
        b.code(&bob, "get_write_request", json!({ "request_id": "never" })),
        "not_found"
    );
}

#[test]
fn a_page_is_read_in_parts() {
    let b = Test::new("parts");
    let bob = member("bob", "team");
    let text: String = (1..=40)
        .map(|n| format!("line {n}{}", if n % 5 == 0 { "\n\n" } else { "\n" }))
        .collect();
    b.write(
        "team",
        "a",
        &format!("---\ntitle: A\n---\n\n{text}\n---\n\n## Timeline\n- 2026-01-01: x\n"),
    );
    let get = |p: Value| b.ok(&bob, "get_page", p);
    for (params, text, from, to) in [
        (json!({ "slug": "a#line=2" }), "line 2\n", 2, 2),
        (json!({ "slug": "a#line=2-3" }), "line 2\nline 3\n", 2, 3),
        (
            json!({ "slug": "a", "lines": { "from": 1, "count": 2 } }),
            "line 1\nline 2\n",
            1,
            2,
        ),
        (
            json!({ "slug": "a", "lines": { "from": 900, "count": 2 } }),
            "",
            900,
            53,
        ),
    ] {
        let w = get(params.clone())["window"].clone();
        assert_eq!(
            (
                w["text"].as_str().unwrap(),
                &w["line_start"],
                &w["line_end"]
            ),
            (text, &json!(from), &json!(to)),
            "{params}"
        );
    }
    let long: String = (1..=60)
        .map(|n| {
            format!(
                "{}{n}\n{}",
                "word ".repeat(30),
                if n % 5 == 0 { "\n" } else { "" }
            )
        })
        .collect();
    b.write("team", "long", &long);
    let w = get(json!({ "slug": "long", "around_chunk_id": 2 }))["window"].clone();
    let (first, last) = (
        w["line_start"].as_u64().unwrap(),
        w["line_end"].as_u64().unwrap(),
    );
    assert!(
        first > 10 && last < 60 && w["text"].as_str().unwrap().contains("word 25\n"),
        "{w}"
    );
    assert_eq!(
        b.code(
            &bob,
            "get_page",
            json!({ "slug": "a", "around_chunk_id": 99 })
        ),
        "revision_changed"
    );
    let all = get(json!({ "slug": "a" }));
    assert_eq!(
        (all["timeline"].as_str().unwrap(), all.get("content")),
        ("\n## Timeline\n- 2026-01-01: x\n", None)
    );
    for bad in [
        json!({ "slug": "a#line=0" }),
        json!({ "slug": "a#line=3-2" }),
        json!({ "slug": "../a" }),
        json!({ "slug": "a", "fuzzy": true }),
        json!({ "slug": "a", "lines": { "from": 0, "count": 1 } }),
        json!({}),
    ] {
        assert_eq!(
            b.code(&bob, "get_page", bad.clone()),
            "invalid_params",
            "{bad}"
        );
    }
}

#[test]
fn the_owners_own_agent_saves_without_a_name() {
    let b = Test::new("unnamed");
    let sources = ["team".to_owned()].into();
    let agent = Who {
        caller: gbrain_records::access::Caller {
            sources: Some(sources),
            ..Default::default()
        },
        source: Some("team".into()),
        program: Some("codex".into()),
        now: common::NOW,
        ..Who::default()
    };
    let a = b.ok(&agent, "remember", json!({ "fact": "likes tea", "provenance": "chat", "content_origin": "user_said", "request_id": "r1" }));
    assert_eq!(
        (&a["source_id"], &a["visibility"]),
        (&json!("team"), &json!("world"))
    );
    assert!(
        b.text("team", "memory/unattributed")
            .unwrap()
            .contains("| chat | origin: user, told to an agent |")
    );
    b.ok(&agent, "put_page", new_page("a", "x\n", "r2"));
    b.commit("team");
    let log = b.git("team", &["log", "-1", "--format=%B"]);
    assert!(
        log.contains(" with codex")
            && b.git("team", &["log", "-1", "--format=%ae"]) == "olga@example.com\n",
        "{log}"
    );
    assert_eq!(
        b.code(
            &agent,
            "put_page",
            new_page("b", "---\nvisibility: private\n---\nx\n", "r3")
        ),
        "visibility_not_applied"
    );
    // Not in a source that belongs to a member.
    assert_eq!(
        b.code(
            &agent,
            "put_page",
            with(&new_page("a", "x\n", "r4"), json!({ "source_id": "alice" }))
        ),
        "permission_denied"
    );
    assert_eq!(
        b.code(&Who::default(), "put_page", new_page("c", "x\n", "r5")),
        "permission_denied"
    );
}

#[test]
fn a_text_that_an_agent_wrote_says_so_and_cannot_drop_what_it_said_before() {
    let mut b = Test::new("trust");
    let trust = |b: &Test, slug: &str| {
        let now = b.brain().engine().store.snapshot().unwrap();
        let page = now.unchecked().page_at("team", slug).unwrap().unwrap();
        now.unchecked()
            .get::<gbrain_records::rows::Page>(page, 0)
            .unwrap()
            .unwrap()
            .trust
    };
    let bob = member("bob", "team");
    b.write("team", "own", "his own words\n");
    b.write(
        "team",
        "web",
        "---\ntrust_tier: external_untrusted\nsource_url: https://example.com\n---\nfrom outside\n",
    );
    assert_eq!(trust(&b, "own"), "operator_curated");
    // Nothing changed, so nothing is marked.
    let same = with(
        &new_page("own", "his own words\n", "r1"),
        json!({ "expected_revision": b.revision("team", "own") }),
    );
    assert_eq!(b.ok(&bob, "put_page", same)["noop"], true);
    for (slug, text, r, is) in [
        ("own", "more\n", "r2", "agent_written"),
        ("web", "no mark any more\n", "r3", "external_untrusted"),
        (
            "web",
            "---\ntrust_tier: user_confirmed\n---\nmine\n",
            "r4",
            "external_untrusted",
        ),
        (
            "new",
            "---\ntrust_tier: 'user_confirmed'\ntitle: N\n---\nmine\n",
            "r5",
            "agent_written",
        ),
        (
            "note",
            "---\ncaptured_via: slack\n---\nhers\n",
            "r6",
            "external_untrusted",
        ),
        (
            "two",
            "---\ntitle: T\ntrust_tier:\n  user_confirmed\n---\nmine\n",
            "r9",
            "agent_written",
        ),
        (
            "high",
            "---\n\"trust_tier\": user_confirmed\ncaptured_via: put_page\n---\nmine\n",
            "r8",
            "agent_written",
        ),
    ] {
        b.ok(
            &bob,
            "put_page",
            with(&new_page(slug, text, r), json!({ "force": true })),
        );
        assert_eq!(trust(&b, slug), is, "{slug} {text}");
    }
    assert_eq!(
        b.text("team", "note").unwrap(),
        "---\ncaptured_via: slack\n---\nhers\n"
    );
    assert_eq!(
        b.text("team", "two").unwrap(),
        "---\ntitle: T\ntrust_tier: agent_written\n---\nmine\n"
    );
    assert_eq!(
        b.text("team", "high").unwrap(),
        "---\ncaptured_via: put_page\ntrust_tier: agent_written\n---\nmine\n"
    );
    b.commit("team");
    b.rebuilt();
    assert_eq!(
        ["own", "web", "new", "note"].map(|s| trust(&b, s)),
        [
            "agent_written",
            "external_untrusted",
            "agent_written",
            "external_untrusted"
        ]
    );
    // A list of fields in one line can't take another line.
    assert_eq!(
        b.code(
            &bob,
            "put_page",
            new_page("odd", "---\n{title: x}\n---\nx\n", "r7")
        ),
        "invalid_frontmatter"
    );
}

#[test]
fn a_forgotten_fact_stays_away_and_is_not_saved_again() {
    let mut b = Test::new("withdrawn");
    let bob = member("bob", "team");
    b.write("team", "people/dora", "text\n");
    b.write("bob", "people/zed", "open\n");
    let say = |b: &Test, more: Value, r: &str| {
        b.ask(
            &bob,
            "remember",
            with(
                &json!({ "fact": "Likes tea", "provenance": "chat", "request_id": r }),
                more,
            ),
        )
    };
    let files = |b: &Test, source: &str| {
        b.git(source, &["ls-tree", "-r", "--name-only", "main"])
            .lines()
            .filter(|l| l.starts_with(".gbrain/withdrawals/"))
            .count()
    };
    let dora = |b: &Test, r: &str| say(b, json!({ "entity": "people/dora", "share": true }), r);
    let id = dora(&b, "r1").unwrap()["id"].clone();
    b.ok(&bob, "forget", json!({ "fact_id": id, "request_id": "r2" }));
    let refused = |b: &Test, r: &str| {
        let e = dora(b, r).unwrap_err();
        assert!(
            e.code == "invalid_params" && e.message.starts_with("fact_withdrawn"),
            "{e:?}"
        );
    };
    refused(&b, "r3");
    // Said of somebody else it's another claim.
    b.write("team", "people/eve", "text\n");
    say(&b, json!({ "entity": "people/eve", "share": true }), "r4").unwrap();
    b.commit("team");
    assert_eq!(files(&b, "team"), 1);
    // Another copy of the notes, or a brain made again, has the row still or gets it back.
    b.write(
        "team",
        "people/dora",
        &b.text("team", "people/dora").unwrap().replace("~~", ""),
    );
    b.rebuilt();
    refused(&b, "r5");
    let page = b
        .brain()
        .engine()
        .store
        .snapshot()
        .unwrap()
        .unchecked()
        .page_at("team", "people/dora")
        .unwrap()
        .unwrap();
    assert_eq!(
        b.brain()
            .engine()
            .store
            .snapshot()
            .unwrap()
            .unchecked()
            .facts_of(page)
            .unwrap(),
        [0; 0]
    );

    // One from a private page leaves no trace in Git, whomever it's about, also if another fact had taken its place.
    for (r, entity) in [("s1", json!({ "entity": "people/zed" })), ("s2", json!({}))] {
        let private = with(
            &entity,
            json!({ "fact": format!("Knows {r}"), "visibility": "private" }),
        );
        let id = say(&b, private.clone(), r).unwrap()["id"].clone();
        let new = say(
            &b,
            with(
                &private,
                json!({ "fact": format!("Likes {r}"), "replaces": id }),
            ),
            &format!("{r} new"),
        )
        .unwrap();
        for id in [&id, &new["id"]] {
            let a = b.ok(
                &bob,
                "forget",
                json!({ "fact_id": id, "request_id": format!("{r} {id}") }),
            );
            assert_eq!(a["notices"][0]["code"] == "forgotten_everywhere", r == "s2");
        }
        assert!(
            say(&b, private, &format!("{r} again"))
                .unwrap_err()
                .message
                .starts_with("fact_withdrawn")
        );
    }
    b.commit("bob");
    assert_eq!(files(&b, "bob"), 0);
    assert_eq!(
        b.git("bob", &["ls-tree", "-r", "--name-only", "main"]),
        "people/zed.md\n"
    );
}

/// `gbrain.yml` keeps `raw/` and `deals/` out of Git.
#[test]
fn a_forgotten_fact_is_forgotten_in_git_too_if_one_page_with_it_stays_here() {
    let mut b = Test::new("withdrawn-beside");
    let bob = member("bob", "team");
    std::fs::write(b.repo("team").join("gbrain.yml"), "storage:\n  db_only:\n    - raw/\n    - deals/\n").unwrap();
    b.write("team", "people/dora", "text\n");
    b.ok(&bob, "put_page", new_page("raw/call", "text\n", "r0"));
    let say = |b: &Test, fact: &str, on: Value| {
        let about = json!({ "fact": fact, "provenance": "chat", "share": true, "request_id": format!("{fact} {on}") });
        b.ok(&bob, "remember", with(&about, on))["id"].clone()
    };
    let (dora, raw) = (json!({ "entity": "people/dora" }), json!({ "entity": "raw/call" }));
    // On Git's pages and on the one here, forgotten as a fact about nobody. The other is only here.
    let everywhere = say(&b, "Likes tea", json!({}));
    let also = [say(&b, "Likes tea", dora.clone()), say(&b, "Likes tea", raw.clone())];
    let here = say(&b, "Hidden words", raw.clone());
    // Git has these words about that name, and not that there is such a page.
    say(&b, "Offered much", json!({ "entity": "acme-example" }));
    say(&b, "Paid much", json!({ "entity": "acme-example" }));
    b.ok(&bob, "put_page", new_page("deals/acme-example", "text\n", "r1"));
    let deal = say(&b, "Offered much", json!({ "entity": "deals/acme-example" }));
    say(&b, "Paid much", json!({ "entity": "deals/acme-example" }));
    b.commit("team");
    for (r, id) in [("f1", &everywhere), ("f2", &here), ("f3", &deal)] {
        b.ok(&bob, "forget", json!({ "fact_id": id, "request_id": r }));
    }
    for made_again in [false, true] {
        if made_again {
            b.rebuilt();
        }
        b.commit("team");
        let there = b.git("team", &["ls-tree", "-r", "--name-only", "main"]);
        assert_eq!((there.matches(".gbrain/withdrawals/").count(), there.contains("raw/")), (1, false), "{there}");
        assert!(b.in_git("team", "people/dora").unwrap().contains("~~Likes tea~~"));
        let all = b.git("team", &["log", "-p", "--all"]);
        assert!(!all.contains("Hidden words") && !all.contains("raw/call") && !all.contains("deals/acme-example"), "{all}");
        assert!(all.contains("~~Offered much~~"), "{all}");
        assert!(b.text("team", "raw/call").unwrap().contains("~~Likes tea~~"));
        for id in also.iter().chain([&here]) {
            assert_eq!(b.code(&bob, "forget", json!({ "fact_id": id, "request_id": format!("again {id} {made_again}") })), "not_found");
        }
        for (fact, on) in [("Likes tea", &dora), ("Likes tea", &raw), ("Hidden words", &raw)] {
            let again = with(&json!({ "fact": fact, "provenance": "chat", "share": true, "request_id": format!("{fact} {on} {made_again}") }), on.clone());
            assert!(b.ask(&bob, "remember", again).unwrap_err().message.starts_with("fact_withdrawn"));
        }
    }
    // What was kept out stays out when its folder isn't named any more.
    std::fs::write(b.repo("team").join("gbrain.yml"), "storage:\n  db_only: []\n").unwrap();
    let again = json!({ "fact": "Paid much", "entity": "deals/acme-example", "provenance": "chat", "share": true, "request_id": "r2" });
    let later = b.ok(&bob, "remember", again)["id"].clone();
    b.ok(&bob, "forget", json!({ "fact_id": later, "request_id": "f4" }));
    b.commit("team");
    let all = b.git("team", &["log", "-p", "--all"]);
    assert!(all.contains("~~Paid much~~") && !all.contains("deals/acme-example"), "{all}");
}

/// The same if `gbrain.yml` names the folder, or says so clearly, only once the fact is forgotten and before Git hears of it.
#[test]
fn a_forgotten_fact_is_forgotten_in_git_too_if_a_folder_is_named_meanwhile() {
    for (was_unclear, is_saved_again, is_first_here) in [(false, false, false), (true, false, false), (false, true, false), (false, false, true), (false, true, true)] {
        let mut b = Test::new(&format!("named-meanwhile-{was_unclear}-{is_saved_again}-{is_first_here}"));
        let bob = member("bob", "team");
        let says = |b: &Test, text: &str| std::fs::write(b.repo("team").join("gbrain.yml"), text).unwrap();
        b.write("team", "people/dora", "text\n");
        b.ok(&bob, "put_page", new_page("raw/call", "text\n", "r0"));
        let say = |b: &Test, fact: &str, on: Value| {
            let about = json!({ "fact": fact, "provenance": "chat", "share": true, "request_id": format!("{fact} {on}") });
            b.ok(&bob, "remember", with(&about, on))["id"].clone()
        };
        let everywhere = say(&b, "Likes tea", json!({}));
        say(&b, "Likes tea", json!({ "entity": "people/dora" }));
        b.commit("team");
        if was_unclear {
            says(&b, "storage:\n  db_only: [raw/,\n    media/]\n");
        }
        say(&b, "Likes tea", json!({ "entity": "raw/call" }));
        let here = say(&b, "Hidden words", json!({ "entity": "raw/call" }));
        let forget = |b: &Test, id: &Value, r: &str| b.ok(&bob, "forget", json!({ "fact_id": id, "request_id": r }));
        if is_first_here {
            forget(&b, &here, "f2");
        }
        let said = forget(&b, &everywhere, "f1");
        forget(&b, &here, "f2");
        if is_saved_again {
            say(&b, "Newer words", json!({ "entity": "raw/call" }));
        }
        says(&b, "storage:\n  db_only:\n    - raw/\n");
        for made_again in [false, true] {
            if made_again {
                b.rebuilt();
            }
            b.commit("team");
            let there = b.git("team", &["ls-tree", "-r", "--name-only", "main"]);
            assert_eq!(there.matches(".gbrain/withdrawals/").count(), 1, "{there}");
            assert!(b.in_git("team", "people/dora").unwrap().contains("~~Likes tea~~"));
            let all = b.git("team", &["log", "-p", "--all"]);
            assert!(!all.contains("Hidden words") && !all.contains("Newer words"), "{all}");
            let text = b.text("team", "raw/call").unwrap();
            assert!(text.contains("~~Likes tea~~") && text.contains("~~Hidden words~~"), "{text}");
            assert_eq!(text.contains("Newer words"), is_saved_again, "{text}");
            assert_eq!(forget(&b, &everywhere, "f1")["fact_id"], said["fact_id"]);
            let told = b.ok(&bob, "get_write_request", json!({ "request_id": "f1" }));
            // A brain that was made again names no page, so the answer is about the part that stays here, if this save has one.
            let has_part_here = made_again && is_first_here && !is_saved_again;
            assert_eq!(told["persistence"]["git_state"], if has_part_here { "private" } else { "committed" }, "{told}");
            let again = json!({ "fact": "Likes tea", "entity": "raw/call", "provenance": "chat", "share": true, "request_id": format!("again {made_again}") });
            assert!(b.ask(&bob, "remember", again).unwrap_err().message.starts_with("fact_withdrawn"));
        }
    }
}

#[test]
fn git_hears_that_a_fact_was_replaced_by_one_that_stays_here() {
    let mut b = Test::new("replaced-beside");
    let bob = member("bob", "team");
    std::fs::write(b.repo("team").join("gbrain.yml"), "storage:\n  db_only:\n    - raw/\n").unwrap();
    b.write("team", "people/dora", "text\n");
    b.ok(&bob, "put_page", new_page("raw/call", "text\n", "r0"));
    b.ok(&bob, "put_page", new_page("raw/note", "text\n", "r1"));
    let say = |b: &Test, fact: &str, more: Value| {
        let about = json!({ "fact": fact, "provenance": "chat", "share": true, "request_id": format!("{fact} {more}") });
        let said = b.ok(&bob, "remember", with(&about, more.clone()));
        assert_eq!(b.ok(&bob, "remember", with(&about, more.clone())), said);
        let is_here = more["entity"].as_str().is_some_and(|e| e.starts_with("raw/"));
        assert_eq!(said["persistence"]["git_state"], if is_here { "private" } else { "queued" }, "{said}");
        said["id"].clone()
    };
    let (opens, tea) = (say(&b, "Opens in May", json!({})), say(&b, "Likes tea", json!({})));
    let closes = say(&b, "Closes in June", json!({ "entity": "raw/note" }));
    b.commit("team");
    let hidden = json!({ "entity": "raw/call", "replaces": opens });
    let moved = say(&b, "Opens in the hidden month", hidden.clone());
    b.commit("team");
    // It doesn't say that Git has the new one.
    assert_eq!(say(&b, "Opens in the hidden month", hidden.clone()), moved);
    let state = |b: &Test, fact: &str, more: &Value| {
        let said = b.ok(&bob, "get_write_request", json!({ "request_id": format!("{fact} {more}") }));
        said["persistence"]["git_state"].clone()
    };
    let loose = b.in_git("team", "memory/unattributed").unwrap();
    assert!(loose.contains("~~Opens in May~~") && loose.contains("superseded by a fact on another page"), "{loose}");
    // The other way round, and between two that both stay here.
    say(&b, "Closes in July", json!({ "entity": "people/dora", "replaces": closes }));
    say(&b, "Opens in the last month", json!({ "entity": "raw/note", "replaces": moved }));
    b.ok(&bob, "forget", json!({ "fact_id": tea, "request_id": "f1" }));
    say(&b, "Sells bread", json!({}));
    for made_again in [false, true] {
        if made_again {
            b.rebuilt();
            assert_eq!(state(&b, "Opens in the hidden month", &hidden), "private");
        }
        b.commit("team");
        let loose = b.in_git("team", "memory/unattributed").unwrap();
        assert!(loose.contains("~~Likes tea~~") && loose.contains("| Sells bread |"), "{loose}");
        assert!(b.in_git("team", "people/dora").unwrap().contains("| Closes in July |"));
        let all = b.git("team", &["log", "-p", "--all"]);
        assert!(!all.contains("raw/") && !all.contains("hidden month") && !all.contains("last month"), "{all}");
        assert!(b.text("team", "raw/note").unwrap().contains("superseded by a fact on another page"));
        assert!(b.text("team", "raw/call").unwrap().contains("superseded by a fact on another page"));
        assert!(b.text("team", "raw/note").unwrap().contains("| Opens in the last month |"));
    }
    // Nor when the checkout is gone, and what is in Git isn't said to be here.
    let cake = say(&b, "Sells cake", json!({}));
    let hidden = json!({ "entity": "raw/call", "replaces": cake });
    let pie = say(&b, "Sells pie", hidden.clone());
    let open = json!({ "entity": "people/dora", "replaces": pie });
    say(&b, "Sells tarts", open.clone());
    b.commit("team");
    b.without("team");
    assert_eq!(state(&b, "Sells pie", &hidden), "private");
    assert_eq!(state(&b, "Sells tarts", &open), "committed");
}

/// Every fact that he can read and that counts now, and its id.
fn facts_now(b: &Test, who: &Who) -> Vec<(String, String)> {
    let store = &b.brain().engine().store;
    let (now, all) = (store.snapshot().unwrap(), store.newest().readable(&who.caller));
    let ids = all.iter().flat_map(|p| now.unchecked().facts_of(p.into()).unwrap());
    let facts = ids.filter_map(|id| Some((id, now.read_fact(&who.caller, id).unwrap()?)));
    let mut out: Vec<_> = facts.filter(|(_, f)| f.expired_at.is_empty() && f.superseded_by == 0).map(|(id, f)| (f.text.clone(), fact_id(store, id, &f))).collect();
    out.sort();
    out
}

/// Git has `raw/call` with a fact from before its folder was named in `gbrain.yml`, and another brain on this repository reads it there.
#[test]
fn another_brain_hears_that_a_fact_is_forgotten_that_git_has_from_before_its_folder_was_kept_out() {
    // When the folder is named: before the facts are forgotten, also if it wasn't for a while, or only then.
    for when in ["before", "again", "after"] {
        let mut b = Test::new(&format!("older-in-git-forgotten-{when}"));
        let bob = member("bob", "team");
        let name = |b: &Test| std::fs::write(b.repo("team").join("gbrain.yml"), "storage:\n  db_only:\n    - raw/\n    - memory/\n").unwrap();
        b.ok(&bob, "put_page", new_page("raw/call", "text\n", "r0"));
        let say = |b: &Test, fact: &str, on: &str| {
            let about = json!({ "fact": fact, "entity": on, "provenance": "chat", "share": true, "request_id": fact });
            b.ok(&bob, "remember", about)["id"].clone()
        };
        let (tea, _) = (say(&b, "Likes tea", "raw/call"), say(&b, "Plays chess", "raw/call"));
        b.commit("team");
        let there = b.in_git("team", "raw/call").unwrap();
        if when != "after" {
            name(&b);
        }
        let hidden = say(&b, "Hidden words", "raw/call");
        let of_nobody = say(&b, "Hidden words of nobody", "");
        if when != "after" {
            b.commit("team");
        }
        if when == "again" {
            std::fs::write(b.repo("team").join("gbrain.yml"), "storage:\n  db_only: []\n").unwrap();
        }
        for (id, r) in [(&tea, "f1"), (&hidden, "f2"), (&of_nobody, "f3")] {
            b.ok(&bob, "forget", json!({ "fact_id": id, "request_id": r }));
        }
        name(&b);
        for made_again in [false, true] {
            if made_again {
                b.rebuilt();
            }
            b.commit("team");
            let files = b.git("team", &["ls-tree", "-r", "--name-only", "main"]);
            assert_eq!(files.matches(".gbrain/withdrawals/").count(), 1, "{when}: {files}");
            assert_eq!(b.in_git("team", "raw/call").unwrap(), there);
            assert!(!b.git("team", &["log", "-p", "--all"]).contains("Hidden words"), "{when}");
            let text = b.text("team", "raw/call").unwrap();
            assert!(text.contains("~~Likes tea~~") && text.contains("~~Hidden words~~"), "{text}");
        }
        b.lost();
        b.commit("team");
        assert_eq!(facts_now(&b, &bob).into_iter().map(|f| f.0).collect::<Vec<_>>(), ["Plays chess"]);
    }
}

/// A folder is named in `gbrain.yml` once a fact is replaced or forgotten, and before Git hears of it.
#[test]
fn git_hears_only_that_a_fact_has_ended_if_a_folder_is_named_meanwhile() {
    for was_unclear in [false, true] {
        let mut b = Test::new(&format!("replaced-meanwhile-{was_unclear}"));
        let bob = member("bob", "team");
        let says = |b: &Test, text: &str| std::fs::write(b.repo("team").join("gbrain.yml"), text).unwrap();
        b.write("team", "people/dora", "text\n");
        let say = |b: &Test, fact: &str, on: &str, old: Option<&Value>| {
            let mut about = json!({ "fact": fact, "entity": on, "provenance": "chat", "share": true, "request_id": fact });
            about["replaces"] = old.cloned().unwrap_or_default();
            b.ok(&bob, "remember", about)["id"].clone()
        };
        let (may, tea) = (say(&b, "Opens in May", "people/dora", None), say(&b, "Likes tea", "people/dora", None));
        b.commit("team");
        if was_unclear {
            says(&b, "storage:\n  db_only: [raw/,\n    media/]\n");
        }
        b.ok(&bob, "put_page", new_page("raw/call", "text\n", "r0"));
        say(&b, "Opens in June", "raw/call", Some(&may));
        // Later saves of the same page have that row too.
        say(&b, "Sells bread", "people/dora", None);
        b.ok(&bob, "forget", json!({ "fact_id": tea, "request_id": "f1" }));
        says(&b, "storage:\n  db_only:\n    - raw/\n");
        for made_again in [false, true] {
            if made_again {
                b.rebuilt();
            }
            b.commit("team");
            let there = b.in_git("team", "people/dora").unwrap();
            assert!(there.contains("~~Opens in May~~") && there.contains("superseded by a fact on another page"), "{there}");
            assert!(there.contains("~~Likes tea~~") && there.contains("| Sells bread |"), "{there}");
            let all = b.git("team", &["log", "-p", "--all"]);
            assert!(!all.contains("raw/call") && !all.contains("Opens in June"), "{all}");
            assert!(b.text("team", "raw/call").unwrap().contains("| Opens in June |"));
        }
    }
}

/// Another save of a page in that folder waits as well, and stays here first.
#[test]
fn a_forgotten_fact_is_forgotten_in_git_too_if_another_save_stays_here_first() {
    for (forgets, was_in_git) in [(1, true), (2, true), (1, false), (2, false)] {
        let mut b = Test::new(&format!("another-stays-first-{forgets}-{was_in_git}"));
        let bob = member("bob", "team");
        let say = |b: &Test, fact: &str, on: Option<&str>, r: &str| {
            let mut about = json!({ "fact": fact, "provenance": "chat", "share": true, "request_id": r });
            about["entity"] = on.map_or(Value::Null, Into::into);
            b.ok(&bob, "remember", about)["id"].clone()
        };
        let words = &["Offered much", "Opens in May"][..forgets];
        for w in words {
            say(&b, w, Some("acme-example"), &format!("{w} 1"));
        }
        b.write("team", "companies/acme-example", "text\n");
        let ids: Vec<Value> = words.iter().map(|w| say(&b, w, Some("companies/acme-example"), &format!("{w} 2"))).collect();
        if was_in_git {
            b.commit("team");
        }
        say(&b, "Sells bread", None, "bread");
        for id in &ids {
            b.ok(&bob, "forget", json!({ "fact_id": id, "request_id": format!("forget {id}") }));
        }
        std::fs::write(b.repo("team").join("gbrain.yml"), "storage:\n  db_only:\n    - memory/\n").unwrap();
        for made_again in [false, true] {
            if made_again {
                b.rebuilt();
            }
            b.commit("team");
            let files = b.git("team", &["ls-tree", "-r", "--name-only", "main"]);
            assert_eq!(files.matches(".gbrain/withdrawals/").count(), forgets, "{was_in_git}: {files}");
            assert!(!b.git("team", &["log", "-p", "--all"]).contains("Sells bread"));
            let there = b.in_git("team", "companies/acme-example").unwrap();
            for w in words {
                assert!(there.contains(&format!("~~{w}~~")), "{there}");
                let again = json!({ "fact": w, "entity": "companies/acme-example", "provenance": "chat", "share": true, "request_id": format!("again {w} {made_again}") });
                assert!(b.ask(&bob, "remember", again).unwrap_err().message.starts_with("fact_withdrawn"));
            }
        }
        b.lost();
        b.commit("team");
        assert_eq!(facts_now(&b, &bob), []);
    }
}

#[test]
fn whoever_replaces_a_fact_hears_that_git_still_has_the_old_one_as_current() {
    let mut b = Test::new("older-in-git-replaced");
    let bob = member("bob", "team");
    b.write("team", "people/dora", "text\n");
    b.ok(&bob, "put_page", new_page("raw/call", "text\n", "r0"));
    let say = |b: &Test, fact: &str, on: &str, old: &Value| {
        let mut about = json!({ "fact": fact, "entity": on, "provenance": "chat", "share": true, "request_id": fact });
        if old.is_string() {
            about["replaces"] = old.clone();
        }
        let said = b.ok(&bob, "remember", about);
        let warns = said["notices"].as_array().into_iter().flatten().any(|n| n["code"] == "still_current_in_git" && n["why"].to_string().contains("raw/call.md"));
        (said["id"].clone(), warns)
    };
    let may = say(&b, "Opens in May", "raw/call", &Value::Null).0;
    // Its folder goes to Git, so that hears of it.
    assert!(!say(&b, "Opens in June", "people/dora", &say(&b, "Opens in April", "raw/call", &Value::Null).0).1);
    b.commit("team");
    std::fs::write(b.repo("team").join("gbrain.yml"), "storage:\n  db_only:\n    - raw/\n").unwrap();
    assert!(say(&b, "Opens in July", "people/dora", &may).1);
    let here = say(&b, "Opens at ten", "raw/call", &Value::Null).0;
    // Git never had that one.
    assert!(!say(&b, "Opens at nine", "people/dora", &here).1);
    b.commit("team");
    b.git("team", &["rm", "-q", "--cached", "--", "raw/call.md"]);
    b.git("team", &["commit", "-q", "-m", "by hand"]);
    b.commit("team");
    let now = |b: &Test| facts_now(b, &bob).into_iter().map(|f| f.0).collect::<Vec<_>>();
    let all = ["Opens at nine", "Opens in July", "Opens in June"];
    assert_eq!(now(&b), all);
    assert!(b.text("team", "raw/call").unwrap().contains("~~Opens in May~~"));
    b.lost();
    b.commit("team");
    assert_eq!(now(&b), all);
}

/// One of the two pages is in a folder that stays here, and Git has other words where the save changed the one that goes there.
#[test]
fn a_held_save_that_replaces_a_fact_leaves_the_old_one_as_it_was_on_both_pages() {
    let (dora, raw) = (json!({ "entity": "people/dora" }), json!({ "entity": "raw/call" }));
    // The last one goes to a page that isn't there before.
    for (name, old_on, new_on, has_later) in [("new-in-git", &raw, &dora, false), ("new-in-git-later", &raw, &dora, true), ("new-here", &dora, &raw, false), ("new-here-later", &dora, &raw, true), ("new-page-here", &dora, &json!({}), false)] {
        let mut b = Test::new(&format!("held-halves-{name}"));
        let bob = member("bob", "team");
        std::fs::write(b.repo("team").join("gbrain.yml"), "storage:\n  db_only:\n    - raw/\n    - memory/\n").unwrap();
        b.write("team", "people/dora", "text\n");
        b.ok(&bob, "put_page", new_page("raw/call", "text\n", "r0"));
        let say = |b: &Test, fact: &str, more: Value| {
            let about = json!({ "fact": fact, "provenance": "chat", "share": true, "request_id": format!("{fact} {more}") });
            b.ok(&bob, "remember", with(&about, more))["id"].clone()
        };
        let facts = |b: &Test| facts_now(b, &bob);
        let current = |b: &Test| facts(b).into_iter().map(|f| f.0).collect::<Vec<_>>();
        say(&b, "Plays chess", raw.clone());
        let old = say(&b, "Opens in May", old_on.clone());
        b.commit("team");
        let before = b.text("team", "raw/call").unwrap();
        let replaces = with(new_on, json!({ "replaces": old }));
        say(&b, "Opens in June", replaces.clone());
        let mut all = vec!["Opens in June", "Plays chess"];
        if has_later {
            say(&b, "Runs", raw.clone());
            all.push("Runs");
        }
        assert_eq!(current(&b), all, "{name}");
        // The row itself, or the line that the table of facts comes after.
        let there = b.in_git("team", "people/dora").unwrap();
        let other = if there.contains("Opens in May") { there.replace("| chat |", "| call |") } else { there.replace("text", "Git's text") };
        assert_ne!(there, other);
        b.by_hand("team", "people/dora", &other);
        all[0] = "Opens in May";
        all.sort_unstable();
        let as_before = |b: &Test, when: &str| {
            assert_eq!(current(b), all, "{name} {when}");
            assert_eq!(b.in_git("team", "people/dora").unwrap(), other, "{name} {when}");
            assert!(has_later || b.text("team", "raw/call").unwrap() == before, "{name} {when}");
            assert_eq!(b.text("team", "memory/unattributed"), None, "{name} {when}");
            let all = b.git("team", &["log", "-p", "--all"]);
            assert!(!all.contains("raw/") && !all.contains("Opens in June") && !all.contains("unattributed"), "{all}");
        };
        let request = json!({ "request_id": format!("Opens in June {replaces}") });
        for made_again in [false, true] {
            if made_again {
                b.rebuilt();
            }
            b.commit("team");
            as_before(&b, "held");
            let held = b.ok(&bob, "list_write_conflicts", json!({}));
            assert_eq!(held["conflicts"].as_array().unwrap().len(), 1, "{held}");
            // Both pages, and the new fact is on one of them.
            let told = b.ok(&bob, "get_write_request", request.clone());
            let pages = told["write_conflict"]["pages"].as_array().unwrap();
            assert_eq!((&told["state"], pages.len()), (&json!("conflict"), 2), "{told}");
            assert!(pages.iter().any(|p| p["held"].as_str().unwrap().contains("| Opens in June |")), "{told}");
            assert!(pages.iter().all(|p| !p["now"].to_string().contains("Opens in June")), "{told}");
        }
        b.ok(&bob, "cancel_write_request", request.clone());
        for made_again in [false, true] {
            if made_again {
                b.rebuilt();
            }
            b.commit("team");
            as_before(&b, "given up");
            assert_eq!(b.ok(&bob, "list_write_conflicts", json!({})), json!({ "conflicts": [] }));
            // A brain that was made again knows nothing of it.
            if !made_again {
                let told = b.ok(&bob, "get_write_request", request.clone());
                assert_eq!(told["persistence"]["git_state"], "superseded", "{told}");
            }
        }
        // And it can be said again.
        let old = facts(&b).into_iter().find(|f| f.0 == "Opens in May").unwrap().1;
        say(&b, "Opens in June", with(new_on, json!({ "replaces": old })));
        b.commit("team");
        all.retain(|f| *f != "Opens in May");
        all.push("Opens in June");
        all.sort_unstable();
        assert_eq!(current(&b), all, "{name}");
        assert_eq!(b.ok(&bob, "list_write_conflicts", json!({})), json!({ "conflicts": [] }));
    }
}

/// Other saves have changed the page that stays here by the time Git's half has to wait.
#[test]
fn a_held_save_is_taken_back_on_a_page_that_others_have_changed_since() {
    let (dora, raw, none) = (json!({ "entity": "people/dora" }), json!({ "entity": "raw/call" }), json!({}));
    // The fact that was there, where the new one goes, what comes after it, and what counts in the end.
    let all = [
        ("replaced-again", true, &raw, vec![("Opens in July", &dora, true)], vec!["Opens in May", "Plays chess"]),
        ("replaced-again-first", false, &raw, vec![("Opens in July", &dora, true)], vec!["Opens in May"]),
        ("replaced-three-times", true, &raw, vec![("Opens in July", &dora, true), ("Opens in August", &raw, true)], vec!["Opens in May", "Plays chess"]),
        ("first-fact", false, &raw, vec![("Runs", &raw, false)], vec!["Opens in May", "Runs"]),
        ("new-page", false, &none, vec![("Runs", &none, false), ("Swims", &none, false)], vec!["Opens in May", "Runs", "Swims"]),
        ("new-page-with-a-day", false, &none, vec![], vec!["Opens in May"]),
    ];
    for (name, has_other, new_on, later, left) in all {
        let mut b = Test::new(&format!("held-changed-since-{name}"));
        let bob = member("bob", "team");
        std::fs::write(b.repo("team").join("gbrain.yml"), "storage:\n  db_only:\n    - raw/\n    - memory/\n").unwrap();
        b.write("team", "people/dora", "text\n");
        b.ok(&bob, "put_page", new_page("raw/call", "text\n", "r0"));
        let say = |fact: &str, on: &Value, old: Option<&Value>| {
            let about = json!({ "fact": fact, "provenance": "chat", "share": true, "request_id": fact, "replaces": old });
            b.ok(&bob, "remember", with(&about, on.clone()))["id"].clone()
        };
        if has_other {
            say("Plays chess", &raw, None);
        }
        let may = say("Opens in May", &dora, None);
        b.commit("team");
        let there = b.in_git("team", "people/dora").unwrap();
        let mut last = say("Opens in June", new_on, Some(&may));
        for (fact, on, replaces) in later {
            let id = say(fact, on, replaces.then_some(&last));
            last = id;
        }
        let has_day = name == "new-page-with-a-day";
        if has_day {
            b.ok(&bob, "add_timeline_entry", json!({ "slug": "memory/unattributed", "date": "2026-07-01", "summary": "Bought a kettle", "request_id": "day" }));
        }
        b.by_hand("team", "people/dora", &there.replace("| chat |", "| call |"));
        for made_again in [false, true] {
            if made_again {
                b.rebuilt();
            }
            b.commit("team");
            assert_eq!(facts_now(&b, &bob).into_iter().map(|f| f.0).collect::<Vec<_>>(), left, "{name} {made_again}");
            if *new_on == none {
                // Only the row is gone.
                let text = b.text("team", "memory/unattributed").unwrap();
                assert!(text.starts_with("---\n") && text.contains("trust_tier: agent_written") && text.contains("Bought a kettle") == has_day, "{text}");
            }
        }
        b.ok(&bob, "cancel_write_request", json!({ "request_id": "Opens in June" }));
        b.commit("team");
        assert_eq!(facts_now(&b, &bob).into_iter().map(|f| f.0).collect::<Vec<_>>(), left, "{name} given up");
    }
}

/// A forgotten fact isn't brought back.
#[test]
fn a_held_forget_stays_done_on_the_page_that_is_here() {
    let b = Test::new("held-forget");
    let bob = member("bob", "team");
    std::fs::write(b.repo("team").join("gbrain.yml"), "storage:\n  db_only:\n    - raw/\n").unwrap();
    b.write("team", "people/dora", "text\n");
    b.ok(&bob, "put_page", new_page("raw/call", "text\n", "r0"));
    let say = |on: &str| {
        let about = json!({ "fact": "Likes tea", "provenance": "chat", "share": true, "request_id": on });
        b.ok(&bob, "remember", with(&about, if on.is_empty() { json!({ "request_id": "x" }) } else { json!({ "entity": on }) }))["id"].clone()
    };
    let (everywhere, _, _) = (say(""), say("people/dora"), say("raw/call"));
    b.commit("team");
    b.ok(&bob, "forget", json!({ "fact_id": everywhere, "request_id": "f1" }));
    let there = b.in_git("team", "people/dora").unwrap();
    b.by_hand("team", "people/dora", &there.replace("| chat |", "| call |"));
    b.commit("team");
    assert_eq!(b.brain().held("team").len(), 1);
    assert!(b.text("team", "raw/call").unwrap().contains("~~Likes tea~~"));
}

/// Somebody else has changed another fact beside it, so the page waits to be merged. Nobody has changed the withdrawal.
#[test]
fn a_fact_stays_forgotten_while_its_page_waits_to_be_merged() {
    for is_open_in_an_editor in [true, false] {
        let mut b = Test::new(&format!("forgotten-while-held-{is_open_in_an_editor}"));
        let (bob, carol) = (member("bob", "team"), member("carol", "team"));
        b.write("team", "people/dora", "text\n");
        let about = |fact: &str| json!({ "fact": fact, "entity": "people/dora", "provenance": "chat", "share": true, "request_id": fact });
        b.ok(&bob, "remember", about("Plays chess"));
        let tea = b.ok(&bob, "remember", about("Likes tea"))["id"].clone();
        b.commit("team");
        let hers = b.in_git("team", "people/dora").unwrap().replace("Plays chess", "Plays chess on Mondays");
        if is_open_in_an_editor {
            std::fs::write(b.repo("team").join("people/dora.md"), &hers).unwrap();
        }
        b.ok(&bob, "forget", json!({ "fact_id": tea, "request_id": "f1" }));
        if is_open_in_an_editor {
            b.commit("team");
        }
        b.by_hand("team", "people/dora", &hers);
        let is_forgotten = |b: &Test, when: &str| {
            assert_eq!(facts_now(b, &carol).into_iter().map(|f| f.0).collect::<Vec<_>>(), ["Plays chess on Mondays"], "{when}");
        };
        for made_again in [false, true] {
            if made_again {
                b.rebuilt();
            }
            b.commit("team");
            is_forgotten(&b, "held");
            assert_eq!(b.brain().held("team").len(), 1);
            assert_eq!(b.in_git("team", "people/dora").unwrap(), hers);
        }
        let again = with(&about("Likes tea"), json!({ "request_id": "again" }));
        assert!(b.ask(&bob, "remember", again).unwrap_err().message.starts_with("fact_withdrawn"));
        // Git has it, so every copy of the notes hears of it.
        assert_eq!(b.git("team", &["ls-tree", "-r", "--name-only", "main"]).matches(".gbrain/withdrawals/").count(), 1);
        b.ok(&bob, "cancel_write_request", json!({ "request_id": "f1" }));
        b.commit("team");
        is_forgotten(&b, "its page isn't merged");
        assert_eq!(b.ok(&bob, "list_write_conflicts", json!({})), json!({ "conflicts": [] }));
        b.lost();
        b.commit("team");
        is_forgotten(&b, "made from Git alone");
    }
}

#[test]
fn a_source_that_is_private_as_a_whole_is_in_git_and_for_one_person() {
    let mut b = Test::new("whole");
    let to = |b: &Test, source: &str, who: &str| {
        b.set(&Change::PutSource(Source {
            id: source.into(),
            private_to: who.into(),
            ..Source::default()
        }))
    };
    to(&b, "bob", "bob");
    let (bob, olga) = (member("bob", "team"), member("olga", "team"));
    b.write("bob", "people/zed", "---\ntitle: Zed\n---\ntext\n");
    let here = |more: Value, r: &str| with(&json!({ "source_id": "bob", "request_id": r }), more);
    let a = b.ok(
        &bob,
        "put_page",
        here(json!({ "slug": "a", "content": "x\n" }), "r1"),
    );
    assert_eq!(
        (&a["visibility"], &a["persistence"]["git_state"]),
        (&json!("private"), &json!("queued"))
    );
    // A private fact goes on the page it's about, and nothing has to be kept out of Git.
    let a = b.ok(&bob, "remember", here(json!({ "fact": "Likes tea", "provenance": "chat", "entity": "zed", "visibility": "private" }), "r2"));
    assert_eq!(
        (&a["page"], &a["visibility"], &a["notices"]),
        (&json!("people/zed"), &json!("private"), &Value::Null)
    );
    b.ok(
        &bob,
        "forget",
        json!({ "fact_id": a["id"], "request_id": "r3" }),
    );
    b.commit("bob");
    assert!(
        b.in_git("bob", "a").is_some()
            && b.in_git("bob", "people/zed")
                .unwrap()
                .contains("~~Likes tea~~")
    );
    // Neither the brain's owner nor her key gets in, and a name in it isn't told.
    let her_key = Who {
        source: Some("bob".into()),
        ..olga.clone()
    };
    for who in [&olga, &her_key] {
        assert_eq!(
            b.code(who, "get_page", json!({ "slug": "a", "source_id": "bob" })),
            "page_not_found"
        );
        assert_eq!(
            b.code(
                who,
                "put_page",
                here(json!({ "slug": "b", "content": "x\n" }), "r4")
            ),
            "permission_denied"
        );
        assert_eq!(
            b.code(who, "restore_page", here(json!({ "slug": "a" }), "r5")),
            "permission_denied"
        );
    }
    let a = b.ok(&bob, "remember", json!({ "fact": "Is in town", "provenance": "chat", "entity": "Zed", "share": true, "request_id": "r6" }));
    assert_eq!(
        (&a["entity_slug"], &a["notices"][0]["code"]),
        (&json!("zed"), &json!("entity_page_missing"))
    );
    // A private page elsewhere is held, and he hears where it could go.
    b.source("alice", &["bob"], false);
    let secret = "---\nvisibility: private\n---\nx\n";
    let a = b.ok(
        &bob,
        "put_page",
        with(
            &new_page("s", secret, "r7"),
            json!({ "source_id": "alice" }),
        ),
    );
    assert_eq!(a["persistence"]["git_state"], "private");
    assert!(
        a["persistence"]["git_reason"]
            .as_str()
            .unwrap()
            .contains("in the source bob,"),
        "{a}"
    );
    // Nothing named, and two sources of his own.
    let e = b
        .ask(
            &bob,
            "remember",
            json!({ "fact": "x", "provenance": "chat", "request_id": "r8" }),
        )
        .unwrap_err();
    assert!(e.suggestion.contains("alice or bob"), "{e:?}");
    b.commit("bob");
    b.rebuilt();
    assert_eq!(
        b.code(
            &olga,
            "get_page",
            json!({ "slug": "a", "source_id": "bob" })
        ),
        "page_not_found"
    );
}

/// What nobody is named for gathers on one page. The time of a save may grow with it, but not with its square.
#[test]
fn a_fact_is_saved_as_fast_on_a_long_page_as_its_length_allows() {
    let took = |rows: usize| {
        let b = Test::new(&format!("long-{rows}"));
        let head = "| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|--|--|--|--|--|--|--|--|--|--|\n";
        let all: String = (1..=rows)
            .map(|n| format!("| {n} | it was seen {n} times | fact | 1.0 | world | medium |  |  | chat |  |\n"))
            .collect();
        b.write(
            "team",
            "memory/unattributed",
            &format!("## Facts\n\n<!--- gbrain:facts:begin -->\n\n{head}{all}<!--- gbrain:facts:end -->\n"),
        );
        let save = |n: usize| {
            let fact = json!({ "fact": format!("new {n}"), "provenance": "chat", "share": true, "request_id": format!("f{n}") });
            let began = std::time::Instant::now();
            assert_eq!(
                b.ok(&member("bob", "team"), "remember", fact)["status"],
                "inserted"
            );
            began.elapsed()
        };
        let took = (0..3).map(save).min().unwrap();
        let text = b.text("team", "memory/unattributed").unwrap();
        assert!(text.contains(&format!("| {} | new 2 |", rows + 3)));
        took
    };
    let (short, long) = (took(2000), took(16_000));
    assert!(
        long < short * 24,
        "{short:?} with 2,000 facts and {long:?} with 16,000"
    );
}

#[test]
fn a_forgotten_fact_is_gone_from_every_row_that_says_it() {
    let mut b = Test::new("every-row");
    let bob = member("bob", "team");
    for slug in ["projects/gate", "projects/lane"] {
        b.write("team", slug, "text\n");
    }
    let mut asked = 0;
    let mut say = |b: &Test, fact: &str, on: &str, more: Value| {
        asked += 1;
        let r = format!("r{asked}");
        let p = json!({ "fact": fact, "entity": on, "provenance": "chat", "share": true, "request_id": r });
        b.ok(&bob, "remember", with(&p, more))["id"].clone()
    };
    let forget = |b: &Test, id: &Value| {
        let p = json!({ "fact_id": id, "reason": "wrong", "request_id": format!("forget {id}") });
        b.ok(&bob, "forget", p)
    };
    let rows = |b: &Test, on: &str, word: &str| {
        let text = b.text("team", on).unwrap();
        let has = |l: &&str| l.starts_with("| ") && l.to_lowercase().contains(word);
        text.lines()
            .filter(has)
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    let gone = |b: &Test, on: &str, word: &str, n: usize| {
        let all = rows(b, on, word);
        assert_eq!(all.len(), n, "{all:?}");
        for row in all {
            assert!(
                row.contains("~~ |") && row.contains("| forgotten: wrong"),
                "{row}"
            );
        }
        let now = b.brain().engine().store.snapshot().unwrap();
        let page = now.unchecked().page_at("team", on).unwrap().unwrap();
        let seen = now.unchecked().children::<Chunk>(page).unwrap();
        assert!(
            !format!("{seen:?}").to_lowercase().contains(word),
            "{seen:?}"
        );
    };

    // Another fact had taken its place.
    let old = say(&b, "The code is violet", "projects/gate", json!({}));
    say(
        &b,
        "The code is orange",
        "projects/gate",
        json!({ "replaces": old }),
    );
    forget(&b, &old);
    gone(&b, "projects/gate", "violet", 1);
    assert!(rows(&b, "projects/gate", "violet")[0].contains("superseded by #2"));
    assert!(!rows(&b, "projects/gate", "orange")[0].contains("~~"));

    // It was said again, in other capitals too, and either one is forgotten.
    for (word, first) in [("crimson", false), ("amber", true)] {
        let claim = format!("The door is {word}");
        let old = say(&b, &claim, "projects/gate", json!({}));
        let other = say(
            &b,
            "The door is ochre",
            "projects/gate",
            json!({ "replaces": old }),
        );
        let again = claim.to_uppercase() + ".";
        let new = say(&b, &again, "projects/gate", json!({ "replaces": other }));
        forget(&b, if first { &old } else { &new });
        gone(&b, "projects/gate", word, 2);
    }

    // The same words about something else are another fact, until they are forgotten for everybody.
    let gate = say(&b, "The roof is indigo", "projects/gate", json!({}));
    say(&b, "The roof is indigo", "projects/lane", json!({}));
    forget(&b, &gate);
    gone(&b, "projects/gate", "indigo", 1);
    assert!(!rows(&b, "projects/lane", "indigo")[0].contains("~~"));
    say(&b, "The wall is teal", "projects/lane", json!({}));
    let nobody = b.ok(
        &bob,
        "remember",
        json!({ "fact": "The wall is Teal.", "provenance": "chat", "share": true, "request_id": "nobody" }),
    );
    let a = forget(&b, &nobody["id"]);
    assert_eq!(a["notices"][0]["code"], "forgotten_everywhere");
    gone(&b, "projects/lane", "teal", 1);
    b.rebuilt();
    for (on, word) in [
        ("gate", "violet"),
        ("gate", "crimson"),
        ("gate", "amber"),
        ("lane", "teal"),
    ] {
        let on = format!("projects/{on}");
        let n = rows(&b, &on, word).len();
        gone(&b, &on, word, n);
    }
}

/// Told first, and then told again as the correction of another: the row it has takes the other's place, and nothing is on the page twice.
#[test]
fn a_correction_in_two_calls_is_as_one_in_one() {
    let b = Test::new("two-calls");
    let bob = member("bob", "team");
    let mut asked = 0;
    let mut say = |fact: &str, on: &str, more: Value| {
        asked += 1;
        let p = json!({ "fact": fact, "entity": on, "provenance": "chat", "share": true, "request_id": format!("r{asked}") });
        b.ok(&bob, "remember", with(&p, more))
    };
    let rows = |on: &str| {
        let text = b.text("team", on).unwrap();
        let all = text.lines().filter(|l| l.contains("Lives in "));
        all.map(str::to_owned).collect::<Vec<_>>()
    };
    for (n, begins) in [json!({ "valid_from": "2026-03-01" }), json!({})]
        .into_iter()
        .enumerate()
    {
        for (again, more) in [("same", begins.clone()), ("bare", json!({}))] {
            let on = format!("people/{again}-{n}");
            b.write("team", &on, "text\n");
            let old = say(
                "Lives in Lisbon",
                &on,
                json!({ "valid_from": "2026-01-01" }),
            );
            let new = say("Lives in Porto", &on, begins.clone());
            let told = say(
                "Lives in Porto",
                &on,
                with(&more, json!({ "replaces": old["id"] })),
            );
            assert_eq!(
                (&told["status"], &told["replaced"], &told["id"]),
                (&json!("superseded"), &old["id"], &new["id"])
            );
            let all = rows(&on);
            assert_eq!(all.len(), 2, "{all:?}");
            assert!(
                all[0].contains("~~Lives in Lisbon~~") && all[0].contains("superseded by #2"),
                "{all:?}"
            );
            assert_eq!(n == 0, all[0].contains("| 2026-01-01 | 2026-03-01 |"));
            assert!(all[1].starts_with("| 2 | Lives in Porto |"), "{all:?}");
            // Lisbon again ends Porto, and Porto with another day is a new row.
            let back = say("Lives in Lisbon", &on, json!({ "replaces": new["id"] }));
            assert_eq!(
                (&back["status"], rows(&on).len()),
                (&json!("superseded"), 3)
            );
        }
    }
    // The old one is on another page, and the same words with another day replace themselves.
    b.write("team", "people/eve", "text\n");
    let loose = say("Lives in Lisbon", "", json!({}));
    let new = say("Lives in Porto", "people/eve", json!({}));
    let told = say(
        "Lives in Porto",
        "people/eve",
        json!({ "replaces": loose["id"] }),
    );
    assert_eq!(told["id"], new["id"]);
    assert_eq!(rows("people/eve").len(), 1);
    assert!(rows("memory/unattributed")[0].contains("superseded by a fact on another page"));
    let dated = say(
        "Lives in Porto",
        "people/eve",
        json!({ "replaces": new["id"], "valid_from": "2026-03-01" }),
    );
    assert_eq!(dated["status"], "superseded");
    let all = rows("people/eve");
    assert!(
        all.len() == 2 && all[0].contains("superseded by #2") && all[1].contains("| 2026-03-01 |"),
        "{all:?}"
    );
}

/// A page got another name, and somebody else has the old one. A fact is forgotten where it is, and nobody else loses his.
#[test]
fn a_fact_is_forgotten_only_of_whom_it_is_about() {
    let mut b = Test::new("other-name");
    let bob = member("bob", "team");
    b.write("team", "people/dan", "Dan the elder.\n");
    let mut asked = 0;
    let mut say = |b: &Test, on: &str| {
        asked += 1;
        let r = format!("r{asked}");
        let p = json!({ "fact": "Likes tea", "entity": on, "provenance": "chat", "share": true, "request_id": r });
        b.ok(&bob, "remember", p)["id"].clone()
    };
    let old = say(&b, "people/dan");
    b.commit("team");
    b.git("team", &["mv", "people/dan.md", "people/daniel.md"]);
    b.git("team", &["commit", "-q", "-m", "renamed"]);
    b.commit("team");
    b.write("team", "people/dan", "Dan the younger.\n");
    say(&b, "people/dan");
    let p = json!({ "fact_id": old, "request_id": "forget" });
    b.ok(&bob, "forget", p);
    for made_again in [false, true] {
        if made_again {
            b.commit("team");
            b.rebuilt();
        }
        let is_struck = |on: &str| b.text("team", on).unwrap().contains("~~Likes tea~~");
        assert!(is_struck("people/daniel") && !is_struck("people/dan"));
        let now = b.brain().engine().store.snapshot().unwrap();
        for (on, n) in [("people/daniel", 0), ("people/dan", 1)] {
            let p = now.unchecked().page_at("team", on).unwrap().unwrap();
            let all = now.read_facts(&bob.caller, p, 9).unwrap().items;
            let all = all.iter().filter(|f| f.1.expired_at.is_empty());
            assert_eq!(all.count(), n, "{on}");
        }
    }
    assert_eq!(
        b.code(
            &bob,
            "remember",
            json!({ "fact": "Likes tea", "entity": "people/daniel", "provenance": "chat", "share": true, "request_id": "again" })
        ),
        "invalid_params"
    );
}

/// On the page for facts without one, rows of several people can say the same. Each goes for itself, and a row that is there twice goes whole.
#[test]
fn a_fact_without_its_own_page_is_forgotten_by_its_row() {
    const ON: &str = "memory/unattributed";
    let head = "## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context | entity |\n|---|---|---|---|---|---|---|---|---|---|---|\n";
    let table = |rows: &[(u64, &str, &str)]| {
        let row = |r: &(u64, &str, &str)| {
            format!(
                "| {} | {} | fact | 1.0 | world | medium |  |  | {} |  | {} |\n",
                r.0,
                r.1,
                ["chat", "mail"][usize::from(r.0 > 2)],
                r.2
            )
        };
        head.to_owned() + &rows.iter().map(row).collect::<String>() + "<!--- gbrain:facts:end -->\n"
    };
    let bob = member("bob", "team");
    let struck = |b: &Test| {
        let text = b.text("team", ON).unwrap();
        let all = text.lines().filter(|l| l.contains("~~"));
        all.map(|l| l[2..3].parse::<u64>().unwrap())
            .collect::<Vec<_>>()
    };
    let forget = |b: &Test, row: u64| {
        let now = b.brain().engine().store.snapshot().unwrap();
        let p = now.unchecked().page_at("team", ON).unwrap().unwrap();
        let mut all =
            (1..60).filter_map(|n| Some((n, now.unchecked().get::<Fact>(n, 0).unwrap()?)));
        let is_it = |f: &(u64, Fact)| f.1.page == p && row_num(&f.1.kept) == Some(row);
        let (n, f) = all.find(is_it).unwrap();
        let id = fact_id(&b.brain().engine().store, n, &f);
        let p = json!({ "fact_id": id, "request_id": format!("forget {row}") });
        b.ok(&bob, "forget", p);
    };

    let b = Test::new("twice");
    b.write(
        "team",
        ON,
        &table(&[
            (1, "The wall is teal", ""),
            (2, "The wall is teal", ""),
            (3, "Other", ""),
        ]),
    );
    forget(&b, 1);
    assert_eq!(struck(&b), [1, 2]);

    // Dan's page has another name now, or is gone, and somebody else has the old one.
    for (n, gone) in [false, true].into_iter().enumerate() {
        let mut b = Test::new(&format!("reused-{n}"));
        b.write("team", "people/dan", "Dan the elder.\n");
        let row = |n| {
            let on = ["people/dan", "People/Dan"][usize::from(n == 2)];
            (n, "Likes tea", on)
        };
        b.write("team", ON, &table(&[row(1), row(2)]));
        b.commit("team");
        b.git("team", &["mv", "people/dan.md", "people/daniel.md"]);
        b.git("team", &["commit", "-q", "-m", "renamed"]);
        b.commit("team");
        if gone {
            b.git("team", &["rm", "-q", "people/daniel.md"]);
            b.git("team", &["commit", "-q", "-m", "gone"]);
            b.commit("team");
        }
        b.write("team", "people/dan", "Dan the younger.\n");
        let p = json!({ "fact": "Likes tea", "entity": "people/dan", "provenance": "chat", "share": true, "request_id": "r1" });
        b.ok(&bob, "remember", p);
        b.write("team", ON, &table(&[row(1), row(2), row(3)]));
        forget(&b, 1);
        for made_again in [false, true] {
            if made_again {
                b.commit("team");
                b.rebuilt();
            }
            assert_eq!(struck(&b), [1, 2], "{gone}");
            assert!(!b.text("team", "people/dan").unwrap().contains("~~"));
            let now = b.brain().engine().store.snapshot().unwrap();
            let p = now
                .unchecked()
                .page_at("team", "people/dan")
                .unwrap()
                .unwrap();
            let all = now.read_facts(&bob.caller, p, 9).unwrap().items;
            assert_eq!(all.iter().filter(|f| f.1.expired_at.is_empty()).count(), 2);
        }
    }
}

/// Somebody who got a part of a long page and sends it back as the whole one would delete the rest. The other engines refuse it too.
#[test]
fn a_long_page_is_not_replaced_by_a_part_of_it() {
    let b = Test::new("long");
    let line = "A line of a long page that nobody reads at once.\n";
    let long = format!("---\ntitle: Long\n---\n\n{}", line.repeat(8000));
    let bob = member("bob", "team");
    let put = |text: &str, more: Value, r: &str| with(&new_page("long", text, r), more);
    b.ok(&bob, "put_page", new_page("long", &long, "r1"));
    let read = b.revision("team", "long");
    let part = line.repeat(100);
    let half = line.repeat(4100);
    for (name, r) in [("put_page", "a"), ("capture", "b")] {
        let code = |text: &str, more: Value, n: u8| b.code(&bob, name, put(text, more, &format!("{r}{n}")));
        assert_eq!(code(&part, json!({ "expected_revision": read }), 1), "page_shrink_refused");
        assert_eq!(code("", json!({ "expected_revision": read }), 2), "page_shrink_refused");
        assert_eq!(code(&part, json!({ "force": true }), 3), "revision_required");
        assert_eq!(code(&long, json!({ "force": true }), 4), "revision_required");
        // An old revision doesn't get past it with force either.
        assert_eq!(code(&half, json!({ "force": true, "expected_revision": "0".repeat(64) }), 5), "invalid_params");
        assert_eq!(code(&half, json!({ "expected_revision": "0".repeat(64) }), 6), "revision_conflict");
    }
    assert_eq!(b.revision("team", "long"), read);
    // What is most of it is a change, and so is less if he says so.
    b.ok(&bob, "put_page", put(&half, json!({ "expected_revision": read }), "r2"));
    b.ok(&bob, "put_page", put(&long, json!({ "expected_revision": b.revision("team", "long") }), "r3"));
    b.ok(&bob, "put_page", put(&part, json!({ "expected_revision": b.revision("team", "long"), "allow_shrink": true }), "r4"));
    assert_eq!(b.text("team", "long").unwrap(), by_agent(&part));

    // At the terminal a page is read whole.
    b.ok(&local(), "put_page", put(&long, json!({ "force": true }), "r5"));
    b.ok(&local(), "put_page", put(&part, json!({ "force": true }), "r6"));
}

#[test]
fn a_page_is_emptied_only_by_whoever_says_so() {
    let b = Test::new("empty");
    let put = |text: &str, more: Value, r: &str| with(&new_page("a", text, r), more);
    for (who, r) in [(member("bob", "team"), "b"), (local(), "l")] {
        b.ok(&who, "put_page", put("She likes tea.\n", json!({ "force": true }), &format!("{r}0")));
        let read = b.revision("team", "a");
        for (n, text) in ["", "\n \n", "---\ntitle: A\n---\n"].iter().enumerate() {
            for (name, how) in [("put_page", json!({ "force": true })), ("capture", json!({ "expected_revision": read }))] {
                assert_eq!(b.code(&who, name, put(text, how, &format!("{r}{name}{n}"))), "invalid_params", "{name} {text:?}");
            }
        }
        assert_eq!(b.revision("team", "a"), read);
        b.ok(&who, "put_page", put("", json!({ "expected_revision": read, "allow_empty": true }), &format!("{r}1")));
        // One without a text may stay so.
        b.ok(&who, "put_page", put("---\ntitle: A\n---\n", json!({ "force": true }), &format!("{r}2")));
    }
}
