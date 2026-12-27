//! Ways around who reads and saves what, that a reader of this crate found. Each was open once.

mod common;

use common::{Test, member, new_page, with};
use gbrain_records::engine::Check;
use gbrain_records::rows::{Change, Source};
use gbrain_save::commands::Who;
use serde_json::{Value, json};

const OPEN: &str = "| 1 | likes tea | fact | 1.0 | world | medium |  |  | chat |  |\n";
const HIDDEN: &str = "| 2 | is ill | fact | 1.0 | private | medium |  |  | chat |  |\n";

fn table(rows: &str) -> String {
    let head = "| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|--|--|--|--|--|--|--|--|--|--|\n";
    format!("<!--- gbrain:facts:begin -->\n\n{head}{rows}<!--- gbrain:facts:end -->\n")
}
fn page(rows: &str) -> String {
    format!("---\ntitle: P\n---\nintro\n\n## Facts\n\n{}", table(rows))
}
fn over(b: &Test, slug: &str, content: &str, r: &str) -> Value {
    with(
        &new_page(slug, content, r),
        json!({ "source_id": "team", "expected_revision": b.ok(&member("bob", "team"), "get_page", json!({ "slug": slug }))["revision"] }),
    )
}

#[test]
fn a_hidden_row_never_gets_among_the_fields() {
    let b = Test::new("fields");
    let bob = member("bob", "team");
    b.write("team", "p", &page(&format!("{OPEN}{HIDDEN}")));
    b.write("team", "twin", &page(OPEN));
    let seen = table(OPEN);
    let texts = [
        format!("---\n{{ title: P, trust_tier: agent_written, leak: '\n{seen}' }}\n---\nintro\n"),
        format!("---\n{{ title: P, leak: \"\n{seen}\" }}\n---\nintro\n"),
        format!("---\ntitle: P\nleak: |\n  x\n{seen}---\nintro\n"),
        format!("-\0--\n{{ title: P, trust_tier: agent_written, leak: '\n{seen}' }}\n---\nintro\n"),
        format!("---\n{{ title: P, trust_tier: agent_written, leak: '\n{seen}' }}\n-\0--\nintro\n"),
        format!("---\n{seen}---\nintro\n"),
        format!("\u{feff}---\n{{ title: P, leak: '\n{seen}' }}\n---\nintro\n"),
        format!("---\n{{ title: P, leak: '\n{seen}' }}\n---\nintro\n\n{seen}"),
    ];
    for (n, text) in texts.iter().enumerate() {
        let said = ["p", "twin"].map(|slug| {
            let said = b.ask(
                &bob,
                "put_page",
                over(&b, slug, text, &format!("{slug} {n}")),
            );
            said.map_or_else(|e| e.to_json().to_string(), |_| "saved".into())
        });
        assert_eq!(said[0], said[1], "{text}");
        let whole = b.text("team", "p").unwrap();
        assert_eq!(whole.matches("is ill").count(), 1, "{whole}");
        let read = b.ok(
            &bob,
            "get_page",
            json!({ "slug": "p", "include_content": true }),
        );
        assert!(!read.to_string().contains("is ill"), "{text}\n=> {read}");
        let hers = b.ok(
            &member("olga", "team"),
            "get_page",
            json!({ "slug": "p", "include_content": true }),
        );
        assert!(
            hers["compiled_truth"].to_string().contains("is ill"),
            "{hers}"
        );
        let store = b.brain().engine().store.snapshot().unwrap();
        let on = store.unchecked().page_at("team", "p").unwrap().unwrap();
        assert_eq!(store.unchecked().facts_of(on).unwrap().len(), 2, "{text}");
    }
}

#[test]
fn a_connection_that_speaks_for_others_gets_nothing_of_its_owners() {
    let b = Test::new("others");
    let olga = member("olga", "team");
    b.write("team", "p", &page(&format!("{OPEN}{HIDDEN}")));
    b.ok(
        &olga,
        "put_page",
        new_page("diary", "---\nvisibility: private\n---\nsecret\n", "r1"),
    );
    b.ok(
        &olga,
        "delete_page",
        json!({ "slug": "diary", "force": true, "request_id": "r2" }),
    );
    let before = b.on_disk();
    for others in [
        vec!["guest"],
        vec!["member:bob"],
        vec!["group:x", "member:olga"],
        vec![],
    ] {
        let mut who = olga.clone();
        who.caller.acting_for = Some(others.iter().map(|o| (*o).into()).collect());
        for (name, params) in [
            ("get_page", json!({ "slug": "p", "include_content": true })),
            (
                "get_page",
                json!({ "slug": "diary", "include_deleted": true }),
            ),
            ("get_write_request", json!({ "request_id": "r1" })),
            ("list_write_conflicts", json!({})),
            ("put_page", new_page("new", "x\n", "r3")),
            (
                "restore_page",
                json!({ "slug": "diary", "request_id": "r4" }),
            ),
        ] {
            assert_eq!(
                b.code(&who, name, params),
                "permission_denied",
                "{others:?} {name}"
            );
        }
    }
    assert!(b.on_disk() == before);
}

#[test]
fn a_deleted_private_page_without_its_mark_stays_private_in_a_brain_made_again() {
    let mut b = Test::new("again");
    let (olga, bob) = (member("olga", "team"), member("bob", "team"));
    for slug in ["p", "q"] {
        b.write("team", slug, "---\nvisibility: private\n---\nsecret\n");
        b.commit("team");
        b.write("team", slug, "secret\n");
    }
    b.write("team", "open", "for all\n");
    for slug in ["p", "open"] {
        let delete =
            json!({ "slug": slug, "source_id": "team", "force": true, "request_id": slug });
        b.ok(&olga, "delete_page", delete);
    }
    // Somebody takes this one out of Git by hand.
    b.git("team", &["rm", "-q", "q.md"]);
    b.git("team", &["commit", "-q", "-m", "gone"]);
    b.commit("team");
    for _ in 0..2 {
        let read = |who: &Who, slug: &str| {
            let ask = json!({ "slug": slug, "source_id": "team", "include_deleted": true });
            b.code(who, "get_page", ask)
        };
        for slug in ["p", "q"] {
            assert_eq!(read(&bob, slug), "page_not_found", "{slug}");
            assert!(read(&olga, slug).contains("secret"), "{slug}");
            let back = json!({ "slug": slug, "source_id": "team", "request_id": "r" });
            assert_eq!(b.code(&bob, "restore_page", back), "page_not_found");
        }
        assert!(read(&bob, "open").contains("for all"));
        b.rebuilt();
    }
    for slug in ["p", "q"] {
        let back =
            json!({ "slug": slug, "source_id": "team", "request_id": format!("{slug} back") });
        assert_eq!(b.ok(&olga, "restore_page", back)["visibility"], "private");
    }
}

type Params = fn(&Test) -> Value;
/// She owns the source when the command looks, and no longer when it writes.
#[test]
fn whoever_loses_a_source_while_she_saves_changes_nothing_private_in_it() {
    const DIARY: &str = "---\nvisibility: private\ntitle: Diary\n---\nsecret\n";
    let asks: [(&str, Params); 5] = [
        ("delete_page", |_| json!({ "slug": "diary", "force": true })),
        (
            "remember",
            |_| json!({ "fact": "x", "provenance": "chat", "entity": "diary", "visibility": "world" }),
        ),
        (
            "edit_page",
            |b| json!({ "slug": "p", "expected_revision": b.revision("team", "p"), "edits": [{ "old_text": HIDDEN, "new_text": "" }] }),
        ),
        (
            "put_page",
            // From its owner, this takes the hidden row away.
            |_| json!({ "slug": "p", "content": page(OPEN), "force": true }),
        ),
        (
            "put_page",
            |_| json!({ "slug": "diary", "content": "x\n", "force": true }),
        ),
    ];
    for (n, (name, params)) in asks.into_iter().enumerate() {
        let b = Test::new(&format!("loses-{n}"));
        let olga = member("olga", "team");
        b.write("team", "p", &page(&format!("{OPEN}{HIDDEN}")));
        b.write("team", "diary", DIARY);
        let params = with(
            &params(&b),
            json!({ "source_id": "team", "request_id": "r" }),
        );
        // The source gets its new owner in a write that takes a while. Until it's done, she is its owner, and her own save waits behind it.
        let (begun, wait) = std::sync::mpsc::channel();
        let hers = Change::PutSource(Source {
            id: "team".into(),
            owners: ["alice".into()].into(),
            ..Source::default()
        });
        let slow: Check = Box::new(move |_| {
            begun.send(()).unwrap();
            std::thread::sleep(std::time::Duration::from_secs(1));
            Ok(())
        });
        let engine = b.brain().engine();
        let said = std::thread::scope(|all| {
            all.spawn(|| engine.commit_if(&hers, None, Some(slow)).unwrap());
            wait.recv().unwrap();
            assert_eq!(engine.store.newest().access.owners_of("team"), ["olga"]);
            b.code(&olga, name, params)
        });
        assert_eq!(engine.store.newest().access.owners_of("team"), ["alice"]);
        assert_eq!(
            b.text("team", "diary").as_deref(),
            Some(DIARY),
            "{name}: {said}"
        );
        assert_eq!(
            b.text("team", "p").unwrap(),
            page(&format!("{OPEN}{HIDDEN}")),
            "{name}: {said}"
        );
    }
}

#[test]
fn a_table_whose_numbers_are_used_up_takes_no_other_row() {
    let b = Test::new("last");
    let bob = member("bob", "team");
    let text = page(&OPEN.replace("| 1 |", &format!("| {} |", u64::MAX)));
    b.ok(&bob, "put_page", new_page("p", &text, "r1"));
    let before = b.text("team", "p");
    let say = json!({ "fact": "x", "provenance": "chat", "entity": "p", "source_id": "team", "request_id": "r2" });
    assert_eq!(b.code(&bob, "remember", say), "invalid_fence");
    assert_eq!(b.text("team", "p"), before);
}

#[test]
fn an_open_fact_that_git_does_not_have_yet_is_not_made_private_on_an_open_page() {
    let b = Test::new("yet");
    let olga = member("olga", "team");
    b.ok(&olga, "put_page", new_page("p", &page(OPEN), "r1"));
    let text = b
        .text("team", "p")
        .unwrap()
        .replace("| world |", "| private |");
    let again = with(&new_page("p", &text, "r2"), json!({ "force": true }));
    assert_eq!(
        b.code(&olga, "put_page", again.clone()),
        "visibility_not_applied"
    );
    b.commit("team");
    assert!(b.in_git("team", "p").unwrap().contains("| world |"));
    // Git has the words now, and she says who may read them from here on.
    b.ok(
        &olga,
        "put_page",
        with(&again, json!({ "request_id": "r3" })),
    );
}

#[test]
fn a_file_that_begins_with_a_mark_hides_the_same_rows() {
    let b = Test::new("mark");
    let bob = member("bob", "team");
    for (slug, mark) in [("bom", "\u{feff}"), ("both", "\u{feff}\0")] {
        let text = format!("{mark}```\n```rust\n{}```\nintro\n", table(HIDDEN));
        b.write("team", slug, &text);
        let read = b.ok(
            &bob,
            "get_page",
            json!({ "slug": slug, "include_content": true }),
        );
        assert!(!read.to_string().contains("is ill"), "{slug}: {read}");
        b.code(&bob, "put_page", over(&b, slug, "wiped\n", slug));
        assert!(b.text("team", slug).unwrap().contains("is ill"), "{slug}");
    }
}

#[test]
fn the_columns_of_a_table_can_be_in_any_order() {
    let b = Test::new("order");
    let bob = member("bob", "team");
    let table = "<!--- gbrain:facts:begin -->\n| claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context | # |\n|--|--|--|--|--|--|--|--|--|--|\n| x | fact | 1.0 | world | medium |  |  | ü | superseded by #999 | 2 |\n<!--- gbrain:facts:end -->\n";
    b.ok(&bob, "put_page", new_page("p", table, "r1"));
    let read = b.ok(
        &bob,
        "get_page",
        json!({ "slug": "p", "include_content": true }),
    );
    let text = read["content"].as_str().unwrap();
    assert!(
        text.contains("| x | fact | 1.0 | world | medium |  |  | ü | superseded | 1 |\n"),
        "{text}"
    );
}

/// Git has the deletion already, and the row only in its history.
#[test]
fn an_open_page_with_a_hidden_row_comes_back_like_any_other() {
    for rebuilds in [false, true] {
        let mut b = Test::new(&format!("back-{rebuilds}"));
        let bob = member("bob", "team");
        b.write("team", "p", &page(&format!("{OPEN}{HIDDEN}")));
        b.write("team", "twin", &page(OPEN));
        for slug in ["p", "twin"] {
            let delete = json!({ "slug": slug, "force": true, "request_id": format!("{slug} 1") });
            b.ok(&bob, "delete_page", delete);
        }
        b.commit("team");
        assert_eq!(b.in_git("team", "p"), None);
        if rebuilds {
            b.rebuilt();
        }
        let [one, two] = ["p", "twin"].map(|slug| {
            let back = json!({ "slug": slug, "request_id": format!("{slug} 2") });
            let said = b.ok(&bob, "restore_page", back).to_string();
            said.replace("twin", "p")
        });
        assert_eq!(one, two);
        b.commit("team");
        assert_eq!(
            b.in_git("team", "p").unwrap(),
            page(&format!("{OPEN}{HIDDEN}"))
        );
        // A new page still can't say what is private.
        let new = new_page("other", &page(&format!("{OPEN}{HIDDEN}")), "new");
        assert_eq!(
            b.code(&member("olga", "team"), "put_page", new),
            "visibility_not_applied"
        );
    }
}

/// The store takes a NUL out of a file. The commands read what is left, and save that.
#[test]
fn a_fact_on_a_page_with_a_nul_is_found_and_forgotten() {
    let b = Test::new("nul");
    let bob = member("bob", "team");
    let say = |slug: &str| json!({ "fact": "open note", "provenance": "chat", "entity": slug, "source_id": "team", "request_id": slug });
    for (slug, rows) in [
        ("p", HIDDEN.to_owned()),
        ("both", format!("{OPEN}{HIDDEN}")),
    ] {
        let text = format!("\0```\n```rust\n{}```\nintro\n", table(&rows));
        b.write("team", slug, &text);
        let id = b.ok(&bob, "remember", say(slug))["id"].clone();
        assert!(id.is_string(), "{slug}");
        let read = b.ok(
            &bob,
            "get_page",
            json!({ "slug": slug, "include_content": true }),
        );
        let read = read["content"].as_str().unwrap();
        assert!(
            read.contains("open note") && read.contains("intro") && !read.contains("is ill"),
            "{read}"
        );
        b.ok(
            &bob,
            "forget",
            json!({ "fact_id": id, "request_id": format!("{slug} gone") }),
        );
        let text = b.text("team", slug).unwrap();
        assert!(
            text.contains("~~open note~~") && text.contains("| is ill |"),
            "{text}"
        );
    }
}

#[test]
fn a_last_cell_that_ends_with_a_bar_is_struck_out_as_a_whole() {
    let b = Test::new("bar");
    let bob = member("bob", "team");
    b.write("team", "p", "<!--- gbrain:facts:begin -->\n| # | kind | confidence | visibility | notability | valid_from | valid_until | source | context | claim |\n|--|--|--|--|--|--|--|--|--|--|\n| 1 | fact | 1.0 | private | medium |  |  | chat |  | hers |\n| 2 | fact | 1.0 | world | medium |  |  | chat | superseded by #1 | a\\|\n<!--- gbrain:facts:end -->\n");
    let same = json!({ "fact": "a|", "provenance": "chat", "entity": "p", "source_id": "team", "request_id": "r1" });
    let id = b.ok(&bob, "remember", same)["id"].clone();
    b.ok(&bob, "forget", json!({ "fact_id": id, "request_id": "r2" }));
    let text = b.text("team", "p").unwrap();
    assert!(text.contains("| ~~a\\|~~  |\n"), "{text}");
    let read = b.ok(
        &bob,
        "get_page",
        json!({ "slug": "p", "include_content": true }),
    );
    assert!(
        !read.to_string().contains("#1") && !read.to_string().contains("hers"),
        "{read}"
    );
}

/// Bob does the same to a page with a hidden row and to one without, hears the same, and finds his fact.
fn same_for_both(b: &Test, pages: [&str; 2], ask: &dyn Fn(&str) -> (&'static str, Value)) {
    let bob = member("bob", "team");
    let [one, two] = pages.map(|slug| {
        let (what, params) = ask(slug);
        let said = match b.ask(&bob, what, params) {
            Ok(v) => format!("saved {}", v["id"].is_string()),
            Err(e) => format!("{e:?}").replace(slug, "PAGE"),
        };
        let read = b.ok(
            &bob,
            "get_page",
            json!({ "slug": slug, "include_content": true }),
        );
        (said, read["content"].as_str().unwrap().to_owned())
    });
    assert_eq!(one, two);
    assert!(one.0 == "saved true", "{one:?}");
}

#[test]
fn a_nul_in_what_somebody_writes_makes_no_marker() {
    let b = Test::new("nul-marker");
    let mark = "<!--- gbrain\0:facts:end -->";
    b.write("team", "p", &table(&format!("{OPEN}{HIDDEN}")));
    b.write("team", "t", &table(OPEN));
    same_for_both(&b, ["p", "t"], &|slug| {
        (
            "remember",
            json!({ "fact": "x", "provenance": mark, "entity": slug, "source_id": "team", "request_id": slug }),
        )
    });
    let bob = member("bob", "team");
    for slug in ["p", "t"] {
        let say = json!({ "fact": "likes tea", "provenance": "chat", "entity": slug, "source_id": "team", "request_id": format!("{slug} 2") });
        let id = b.ok(&bob, "remember", say)["id"].clone();
        b.ok(
            &bob,
            "forget",
            json!({ "fact_id": id, "reason": mark, "request_id": format!("{slug} 3") }),
        );
        let say = json!({ "fact": "still works", "provenance": "chat", "entity": slug, "source_id": "team", "request_id": format!("{slug} 4") });
        assert!(b.ok(&bob, "remember", say)["id"].is_string());
    }
    assert!(b.text("team", "p").unwrap().contains(HIDDEN));
}

#[test]
fn a_row_goes_below_one_that_has_the_marker_in_its_line() {
    let b = Test::new("glued");
    let glued =
        |rows: &str| table(rows).replace("|\n<!--- gbrain:facts:end", "|<!--- gbrain:facts:end");
    b.write("team", "p", &glued(&format!("{OPEN}{HIDDEN}")));
    b.write("team", "t", &table(OPEN));
    b.write("team", "o", &glued(OPEN));
    for other in ["t", "o"] {
        same_for_both(&b, ["p", other], &|slug| {
            (
                "remember",
                json!({ "fact": format!("note {other}"), "provenance": "chat", "entity": slug, "source_id": "team", "request_id": format!("{slug} {other}") }),
            )
        });
        if other == "t" {
            b.ok(&member("bob", "team"), "remember", json!({ "fact": "note t", "provenance": "chat", "entity": "o", "source_id": "team", "request_id": "o first" }));
        }
    }
    assert!(b.text("team", "p").unwrap().contains(HIDDEN));
}

#[test]
fn an_example_of_a_table_and_what_is_below_it_stay_beside_a_hidden_one() {
    let b = Test::new("example");
    let above = "```\n<!--- gbrain:facts:begin -->\n| example |\n<!--- gbrain:facts:end -->\n```\nimportant prose\n";
    b.write("team", "p", &format!("{above}{}", table(HIDDEN)));
    b.write("team", "t", above);
    let bob = member("bob", "team");
    let read = |slug: &str| {
        let read = b.ok(
            &bob,
            "get_page",
            json!({ "slug": slug, "include_content": true }),
        );
        read["content"].as_str().unwrap().trim_end().to_owned()
    };
    assert_eq!(read("p"), read("t"));
    assert!(read("p").contains("| example |") && read("p").contains("important prose"));
    for slug in ["p", "t"] {
        let read = b.ok(
            &bob,
            "get_page",
            json!({ "slug": slug, "include_content": true }),
        );
        b.ok(&bob, "put_page", json!({ "slug": slug, "source_id": "team", "content": "---\ntitle: P\n---\nnew\n", "expected_revision": read["revision"], "request_id": slug }));
    }
    assert_eq!(read("p"), read("t"));
    assert!(b.text("team", "p").unwrap().contains(HIDDEN));
}

#[test]
fn what_is_no_page_is_refused_beside_a_hidden_row_too_and_what_he_was_given_never() {
    let b = Test::new("given");
    let bob = member("bob", "team");
    b.write("team", "p", &format!("{}---\n", table(HIDDEN)));
    b.write("team", "t", "---\n");
    let [one, two] = ["p", "t"].map(|slug| {
        let asked = over(&b, slug, "---\nvisibility: world\n", slug);
        format!("{:?}", b.ask(&bob, "put_page", asked).unwrap_err())
    });
    assert_eq!(one, two);
    b.write(
        "team",
        "q",
        &format!("\u{feff}{}\"\n## Facts\n", table(HIDDEN)),
    );
    let read = b.ok(
        &bob,
        "get_page",
        json!({ "slug": "q", "include_content": true }),
    );
    b.ok(
        &bob,
        "put_page",
        over(&b, "q", read["content"].as_str().unwrap(), "same"),
    );
    assert!(b.text("team", "q").unwrap().contains(HIDDEN));
}

#[test]
fn a_backtick_makes_no_code_of_a_marker_in_the_line_of_a_row() {
    let b = Test::new("tick");
    let bob = member("bob", "team");
    let tea = "| 1 | likes tea | fact | 1.0 | world | medium |  |  | chat |  |\n";
    let rome = "| 3 | lives in Rome | fact | 1.0 | world | medium |  |  | chat |  |";
    let ill = "| 4 | uses `emacs | fact | 1.0 | private | medium |  |  | chat |  |";
    let glued = |rows: &str| table(rows).trim_end().to_owned() + "\n\nend\n";
    b.write("team", "p", &glued(&format!("{tea}{HIDDEN}{rome}")));
    b.write("team", "t", &glued(&format!("{tea}{rome}")));
    b.write("team", "q", &glued(&format!("{tea}{ill}")));
    b.write("team", "u", &glued(tea));
    for slug in ["p", "t", "q", "u"] {
        let read = b.ok(
            &bob,
            "get_page",
            json!({ "slug": slug, "include_content": true }),
        );
        let new = read["content"]
            .as_str()
            .unwrap()
            .replace("end -->", "end --> `note");
        b.ok(&bob, "put_page", over(&b, slug, &new, slug));
    }
    for slug in ["p", "t"] {
        let same = json!({ "fact": "lives in Rome", "provenance": "chat", "entity": slug, "source_id": "team", "request_id": format!("{slug} 2") });
        let id = b.ok(&bob, "remember", same)["id"].clone();
        b.ok(
            &bob,
            "forget",
            json!({ "fact_id": id, "reason": "`", "request_id": format!("{slug} 3") }),
        );
    }
    for slug in ["p", "t", "q", "u"] {
        let same = json!({ "fact": "likes tea", "provenance": "chat", "entity": slug, "source_id": "team", "request_id": format!("{slug} 4") });
        let said = b.ok(&bob, "remember", same);
        assert!(
            said["status"] == "duplicate" && said["id"].is_string(),
            "{slug}: {said}"
        );
    }
    assert!(
        b.text("team", "p").unwrap().contains(HIDDEN) && b.text("team", "q").unwrap().contains(ill)
    );
}

#[test]
fn a_nul_in_a_text_is_refused_the_same_beside_a_hidden_row() {
    let b = Test::new("nul-text");
    b.write("team", "p", &table(HIDDEN));
    b.write("team", "t", "");
    let [one, two] = ["p", "t"].map(|slug| {
        let asked = over(&b, slug, "---\n{title: X}\n---\n\0", slug);
        format!(
            "{:?}",
            b.ask(&member("bob", "team"), "put_page", asked)
                .unwrap_err()
        )
    });
    assert_eq!(one, two);
}

/// The store takes a byte order mark for a space, and Rust doesn't.
#[test]
fn a_fact_that_the_store_would_read_as_none_or_as_struck_out_is_refused() {
    let b = Test::new("blank");
    let bob = member("bob", "team");
    for (n, fact) in ["\u{feff}", "~~likes tea~~\u{feff}", "<br>"]
        .into_iter()
        .enumerate()
    {
        let say = json!({ "fact": fact, "provenance": "chat", "source_id": "team", "request_id": format!("r{n}") });
        assert_eq!(
            b.ask(&bob, "remember", say).unwrap_err().code,
            "invalid_params"
        );
    }
    let say = json!({ "fact": "\u{85}likes tea", "provenance": "chat", "source_id": "team", "request_id": "r" });
    let id = b.ok(&bob, "remember", say)["id"].clone();
    b.ok(
        &bob,
        "forget",
        json!({ "fact_id": id, "request_id": "gone" }),
    );
}

#[test]
fn a_page_sent_back_as_it_was_given_stays_the_same_file() {
    let b = Test::new("same");
    let bob = member("bob", "team");
    let head = "---\ntitle: P\n---\n";
    let glued = table(&format!("{OPEN}{HIDDEN}"))
        .replace("|\n<!--- gbrain:facts:end", "|<!--- gbrain:facts:end");
    for (slug, file) in [
        ("p", format!("{head}{glued}")),
        ("t", format!("{head}{}", table(OPEN))),
        ("q", format!("{head}intro{}", table(HIDDEN))),
        ("u", format!("{head}intro\n")),
    ] {
        b.write("team", slug, &file);
        let read = b.ok(
            &bob,
            "get_page",
            json!({ "slug": slug, "include_content": true }),
        );
        let said = b.ok(
            &bob,
            "put_page",
            over(&b, slug, read["content"].as_str().unwrap(), slug),
        );
        assert_eq!(
            (&said["noop"], &said["revision"]),
            (&json!(true), &read["revision"]),
            "{slug}"
        );
        assert_eq!(b.text("team", slug).unwrap(), file);
    }
}

#[test]
fn a_heading_of_his_own_is_not_taken_for_that_of_a_hidden_table() {
    let b = Test::new("heading");
    let bob = member("bob", "team");
    let whole = table(HIDDEN);
    let broken = whole.replace("<!--- gbrain:facts:end -->\n", "");
    for (slug, file) in [
        ("p", format!("intro\n\n{broken}")),
        ("q", format!("intro\n\n{whole}")),
        ("t", "intro\n\n".into()),
    ] {
        b.write("team", slug, &file);
        b.ok(
            &bob,
            "put_page",
            over(&b, slug, "hello\n\n## Facts\n", slug),
        );
        let read = b.ok(
            &bob,
            "get_page",
            json!({ "slug": slug, "include_content": true }),
        );
        let read = read["content"].as_str().unwrap();
        assert!(
            read.trim_end().ends_with("hello\n\n## Facts"),
            "{slug}: {read:?}"
        );
        assert_eq!(b.text("team", slug).unwrap().contains(HIDDEN), slug != "t");
    }
}

/// Whatever Bob sends, he sees the same on both pages afterwards, and both say the same about it.
#[test]
fn a_text_without_its_last_line_break_or_with_other_ones_is_saved_the_same() {
    let b = Test::new("breaks");
    let bob = member("bob", "team");
    let head = "---\ntitle: P\n---\n";
    let hidden = format!("## Facts\n\n{}", table(HIDDEN));
    let glued = table(&format!("{OPEN}{HIDDEN}"))
        .replace("|\n<!--- gbrain:facts:end", "|<!--- gbrain:facts:end");
    let marked = "---\ntitle: P\ntrust_tier: agent_written\n---\n";
    let cases = [
        (
            format!("{marked}{glued}"),
            format!("{marked}{}", table(OPEN)),
            format!("{head}{}", table(OPEN)),
        ),
        (
            format!("{head}intro\n{hidden}"),
            format!("{head}intro\n"),
            format!("{head}intro"),
        ),
        (
            format!("{head}intro\n{hidden}"),
            format!("{head}intro\n"),
            format!("{head}new"),
        ),
        (
            format!("{head}{hidden}"),
            head.into(),
            "---\ntitle: P\n---".into(),
        ),
        (
            format!("intro\n{}", hidden.replace('\n', "\r\n")),
            "intro\n".into(),
            "new\n".into(),
        ),
        (
            format!("---\n{{title: P}}\n---\nintro\n{hidden}"),
            "---\n{title: P}\n---\nintro\n".into(),
            "---\n{title: P}\n---\nintro".into(),
        ),
    ];
    for (n, (hers, his, new)) in cases.into_iter().enumerate() {
        let [one, two] = [("p", hers), ("t", his)].map(|(name, file)| {
            let slug = format!("{name}{n}");
            b.write("team", &slug, &file);
            let said = b.ok(&bob, "put_page", over(&b, &slug, &new, &slug));
            let read = b.ok(
                &bob,
                "get_page",
                json!({ "slug": slug, "include_content": true }),
            );
            assert_eq!(said["revision"], read["revision"]);
            (
                said["noop"].clone(),
                read["revision"].clone(),
                read["content"].clone(),
            )
        });
        assert_eq!(one, two, "{n}");
        assert!(
            b.text("team", &format!("p{n}"))
                .unwrap()
                .contains(HIDDEN.trim_end())
        );
    }
}
