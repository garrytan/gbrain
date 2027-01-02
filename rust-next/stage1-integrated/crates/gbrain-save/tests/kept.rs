//! A page that is saved again without its facts or takes table keeps them, whoever saves it (issue 14668).

mod common;

use common::{Test, local, member, new_page, with};
use gbrain_records::access::Caller;
use gbrain_records::files::Pages;
use gbrain_records::rows::{Change, Source};
use gbrain_save::commands::Who;
use serde_json::{Value, json};

const TAKES: &str = "## Takes\n\n<!--- gbrain:takes:begin -->\n| # | claim | kind | who | weight | since |\n|--|--|--|--|--|--|\n| 1 | the harbor grows | take | me | 0.5 | 2026-01-01 |\n<!--- gbrain:takes:end -->\n";
const HARBOR: &str = "---\ntitle: Alice\n---\nAlice runs the harbor.\n";
const SHED: &str = "---\ntitle: Alice\n---\nAlice runs the shed.\n";

fn remember(b: &Test, who: &Who, source: &str, claim: &str, more: Value) {
    let p = json!({ "fact": claim, "entity": "people/alice", "provenance": "chat", "source_id": source, "request_id": claim });
    b.ok(who, "remember", with(&p, more));
}
fn save(source: &str, text: &str, r: &str) -> Value {
    with(
        &new_page("people/alice", text, r),
        json!({ "source_id": source, "force": true }),
    )
}
/// The active facts and the takes that the store has on the page.
fn known(b: &Test, source: &str) -> (Vec<String>, usize) {
    let store = b.brain().engine().store.snapshot().unwrap();
    let all = store.unchecked();
    let page = all.page_at(source, "people/alice").unwrap().unwrap();
    let mut facts: Vec<String> = all
        .facts_of(page)
        .unwrap()
        .into_iter()
        .filter_map(|f| store.read_fact(&Caller::local(), f).unwrap())
        .filter(|f| f.expired_at.is_empty())
        .map(|f| f.text)
        .collect();
    facts.sort();
    let text = b.text(source, "people/alice").unwrap();
    let read = gbrain_pages::Files
        .read("", "page.md", text.as_bytes())
        .unwrap()
        .unwrap();
    (facts, read.content.takes.map_or(0, |t| t.len()))
}
fn marked(text: &str, who: &str) -> String {
    text.replacen("---\n", &format!("---\nvisibility: {who}\n"), 1)
}
fn codes(answer: &Value) -> Vec<&str> {
    let all = answer["notices"].as_array().into_iter().flatten();
    all.map(|n| n["code"].as_str().unwrap()).collect()
}

#[test]
fn a_page_keeps_its_facts_and_takes_whoever_saves_it_without_them() {
    let olga = member("olga", "team");
    let nobody = Who {
        caller: Caller {
            sources: Some(["team".to_owned()].into()),
            ..Caller::default()
        },
        source: Some("team".into()),
        now: local().now,
        ..Who::default()
    };
    for (name, who, source, private) in [
        ("line", local(), "team", false),
        ("line-private", local(), "team", true),
        ("owner", olga.clone(), "team", false),
        ("owner-private", olga, "team", true),
        ("member", member("bob", "team"), "team", false),
        ("own", member("bob", "bob"), "bob", false),
        ("own-private", member("bob", "bob"), "bob", true),
        ("nobody", nobody, "team", false),
    ] {
        let mut b = Test::new(&format!("kept-{name}"));
        let first = format!("{HARBOR}\n{TAKES}");
        let first = if private {
            first.replacen("---\n", "---\nvisibility: private\n", 1)
        } else {
            first
        };
        b.write(source, "people/alice", &first);
        remember(&b, &who, source, "allergic to nuts", json!({}));
        remember(&b, &who, source, "likes tea", json!({}));
        let had = known(&b, source);
        assert_eq!((had.0.len(), had.1), (2, 1), "{name}");

        let answer = b.ok(&who, "put_page", save(source, SHED, "again"));
        let mut told = vec!["facts_kept", "takes_kept"];
        told.extend(private.then_some("visibility_kept"));
        assert_eq!(codes(&answer), told, "{name}");
        assert_eq!(known(&b, source), had, "{name}");
        let text = b.text(source, "people/alice").unwrap();
        assert!(
            text.contains("the shed") && !text.contains("the harbor."),
            "{text}"
        );
        assert_eq!(
            b.ok(&who, "put_page", save(source, SHED, "third"))["noop"],
            true,
            "{name}"
        );
        // What get_page gives may be sent back, and is the revision of the answer.
        let read = b.ok(
            &who,
            "get_page",
            json!({ "slug": "people/alice", "source_id": source, "include_content": true }),
        );
        assert_eq!(read["revision"], answer["revision"], "{name}");

        b.rebuilt();
        assert_eq!(known(&b, source), had, "{name}");
        remember(&b, &who, source, "sails", json!({}));
        assert_eq!(known(&b, source).0.len(), 3, "{name}");
    }
}

#[test]
fn a_private_page_never_opens_with_rows_that_the_new_text_leaves_out() {
    let b = Test::new("kept-opened");
    let olga = member("olga", "team");
    let first = marked(&format!("{HARBOR}\n{TAKES}"), "private");
    b.write("team", "people/alice", &first);
    remember(&b, &olga, "team", "owes 40,000", json!({}));
    let (had, open) = (known(&b, "team"), marked(SHED, "world"));
    let empty = |kind: &str| {
        format!("\n<!--- gbrain:{kind}:begin -->\n<!--- gbrain:{kind}:end -->\n")
    };
    for (n, text) in [
        open.clone(),
        format!("{open}\n{TAKES}"),
        open.clone() + &empty("facts"),
    ]
    .into_iter()
    .enumerate()
    {
        for who in [&olga, &local()] {
            let code = b.code(who, "put_page", save("team", &text, &format!("r{n}")));
            assert_eq!(code, "visibility_not_applied", "{text}");
        }
    }
    assert_eq!(known(&b, "team"), had);
    b.commit("team");
    let history = b.git("team", &["log", "-p", "--all"]);
    assert!(!history.contains("40,000"), "{history}");

    // Without the mark it stays private, and keeps them as before.
    let told = b.ok(&olga, "put_page", save("team", SHED, "kept"));
    assert_eq!(
        codes(&told),
        ["facts_kept", "takes_kept", "visibility_kept"]
    );
    // The tables that he sends count: here the takes, and no fact.
    let sent = format!("{open}\n{TAKES}{}", empty("facts"));
    let told = b.ok(&olga, "put_page", save("team", &sent, "sent"));
    assert_eq!((codes(&told).len(), &told["visibility"]), (0, &json!("world")));
    assert_eq!(known(&b, "team"), (vec![], 1));
    // From now on it's open, and keeps its tables like any other.
    let boats = SHED.replace("shed", "boats");
    let told = b.ok(&olga, "put_page", save("team", &boats, "open"));
    assert_eq!(codes(&told), ["takes_kept"]);
}

#[test]
fn in_a_source_that_is_all_private_a_page_keeps_its_rows_also_with_the_mark_of_an_open_one() {
    let b = Test::new("kept-his");
    b.set(&Change::PutSource(Source {
        id: "bob".into(),
        private_to: "bob".into(),
        ..Source::default()
    }));
    let first = format!("{HARBOR}\n{TAKES}").replacen("---\n", "---\nvisibility: private\n", 1);
    b.write("bob", "people/alice", &first);
    let open = SHED.replacen("---\n", "---\nvisibility: world\n", 1);
    let told = b.ok(&member("bob", "bob"), "put_page", save("bob", &open, "r"));
    assert_eq!(
        (codes(&told), &told["visibility"]),
        (vec!["takes_kept"], &json!("private"))
    );
}

#[test]
fn only_a_table_takes_facts_away() {
    let b = Test::new("kept-less");
    let olga = member("olga", "team");
    b.write("team", "people/alice", HARBOR);
    for claim in ["one", "two", "three"] {
        remember(&b, &olga, "team", claim, json!({}));
    }
    let text = b.text("team", "people/alice").unwrap();
    let less: String = text
        .split_inclusive('\n')
        .filter(|l| !l.contains("| two |"))
        .collect();
    assert_eq!(
        codes(&b.ok(&olga, "put_page", save("team", &less, "less"))),
        [""; 0]
    );
    assert_eq!(known(&b, "team").0, ["one", "three"]);

    let half = less.replace("| one | fact | 1.0", "| one");
    assert_eq!(
        b.code(&olga, "put_page", save("team", &half, "half")),
        "invalid_fence"
    );
    let open = less.replace("<!--- gbrain:facts:end -->\n", "");
    assert_eq!(
        b.code(&olga, "put_page", save("team", &open, "open")),
        "invalid_fence"
    );
    assert_eq!(known(&b, "team").0, ["one", "three"]);

    let bare = format!("{SHED}\n<!--- gbrain:facts:begin -->\n<!--- gbrain:facts:end -->\n");
    assert_eq!(
        codes(&b.ok(&olga, "put_page", save("team", &bare, "bare"))),
        [""; 0]
    );
    assert_eq!(known(&b, "team").0, [""; 0]);
    remember(&b, &olga, "team", "four", json!({}));
    assert_eq!(known(&b, "team").0, ["four"]);
}

const LINKS: &str = "## Links\n\n<!--- gbrain:links:begin -->\n| to | type | source | valid_from | valid_until | context |\n|---|---|---|---|---|---|\n| companies/acme-example | works_at | manual |  |  |  |\n<!--- gbrain:links:end -->\n";

#[test]
fn a_page_keeps_its_links_when_a_new_text_says_nothing_about_them() {
    for (name, source, who, below) in [
        ("marked", "team", member("olga", "team"), "\n<!-- timeline -->\n\n## Timeline\n\n- **2026-02-02** | desk — Signed\n"),
        ("headed", "team", local(), "\n## Timeline\n\n- **2026-02-02** | desk — Signed\n"),
        ("own", "bob", member("bob", "bob"), ""),
    ] {
        for end in ["\n", "\r\n"] {
            let b = Test::new(&format!("kept-links-{name}-{}", end.len()));
            b.write(source, "people/alice", &format!("{HARBOR}\n{LINKS}{below}").replace('\n', end));
            let told = b.ok(&who, "put_page", save(source, SHED, "again"));
            assert!(codes(&told).contains(&"links_kept"), "{name}: {told}");
            let text = b.text(source, "people/alice").unwrap();
            assert!(text.contains("the shed") && text.contains("Signed") == !below.is_empty(), "{text}");
            assert_eq!(text.matches("| companies/acme-example | works_at |").count(), 1, "{text}");
            // The links stay above the timeline, where they were.
            assert!(text.find("gbrain:links:end") < text.find("<!-- timeline -->").or(Some(text.len())), "{text}");
            assert_eq!(b.ok(&who, "put_page", save(source, SHED, "third"))["noop"], true, "{text}");
            // What the new text says about them counts.
            let none = format!("{SHED}\n<!--- gbrain:links:begin -->\n<!--- gbrain:links:end -->\n");
            assert!(!codes(&b.ok(&who, "put_page", save(source, &none, "none"))).contains(&"links_kept"), "{name}");
            assert!(!b.text(source, "people/alice").unwrap().contains("acme"), "{name}");
        }
    }
    let b = Test::new("kept-links-opened");
    let olga = member("olga", "team");
    b.write("team", "people/alice", &marked(&format!("{HARBOR}\n{LINKS}"), "private"));
    let was = b.text("team", "people/alice");
    assert_eq!(b.code(&olga, "put_page", save("team", &marked(SHED, "world"), "open")), "visibility_not_applied");
    assert_eq!(b.text("team", "people/alice"), was);
}

#[test]
fn a_page_keeps_its_type_and_tags_when_a_new_text_says_nothing_about_them() {
    for (name, fields, kept) in [
        ("plain", "type: meeting\ntags: [harbor, team]\n", "type: meeting\ntags: [harbor, team]\n"),
        ("lines", "tags:\n- harbor\n- \"a, b\"\n- '2026'\ntype: 'yes'\n", "type: yes\ntags: [\"harbor\",\"a, b\",\"2026\"]\n"),
    ] {
        for new in [SHED, "# Alice\n\nAlice runs the shed.\n"] {
            let b = Test::new(&format!("kept-labels-{name}-{}", new.len()));
            let olga = member("olga", "team");
            b.write("team", "people/alice", &HARBOR.replacen("---\n", &format!("---\n{fields}"), 1));
            let told = b.ok(&olga, "put_page", save("team", new, "again"));
            assert_eq!(codes(&told), ["type_kept", "tags_kept"], "{told}");
            let text = b.text("team", "people/alice").unwrap();
            assert!(text.contains(kept) && text.contains("the shed"), "{text}");
            assert_eq!(b.ok(&olga, "put_page", save("team", new, "third"))["noop"], true, "{text}");
            // What the new text says about them counts.
            let other = "---\ntitle: Alice\ntype: person\ntags: []\n---\nAlice runs the shed.\n";
            assert_eq!(codes(&b.ok(&olga, "put_page", save("team", other, "none"))), [""; 0]);
            let text = b.text("team", "people/alice").unwrap();
            assert!(text.contains("type: person\ntags: []\n") && !text.contains("harbor"), "{text}");
        }
    }
    let b = Test::new("kept-labels-opened");
    let olga = member("olga", "team");
    b.write("team", "people/alice", &marked(&HARBOR.replacen("---\n", "---\ntags: [secret]\n", 1), "private"));
    let was = b.text("team", "people/alice");
    assert_eq!(b.code(&olga, "put_page", save("team", &marked(SHED, "world"), "open")), "visibility_not_applied");
    assert_eq!(b.text("team", "people/alice"), was);
    let open = marked(SHED, "world").replacen("---\n", "---\ntags: []\n", 1);
    b.ok(&olga, "put_page", save("team", &open, "open-2"));
    assert!(!b.text("team", "people/alice").unwrap().contains("secret"));
}

#[test]
fn nobody_learns_of_a_hidden_row_from_what_is_kept() {
    let bob = member("bob", "team");
    let row = |n: u64, claim: &str, who: &str| {
        format!("| {n} | {claim} | fact | 1.0 | {who} | medium |  |  | chat |\n")
    };
    let page = |rows: &str| {
        format!(
            "{HARBOR}\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source |\n|--|--|--|--|--|--|--|--|--|\n{rows}<!--- gbrain:facts:end -->\n"
        )
    };
    let hidden = row(1, "a secret", "private");
    for (name, rows, told) in [
        (
            "some",
            hidden.clone() + &row(2, "likes tea", "world"),
            vec!["facts_kept"],
        ),
        ("all", hidden, vec![]),
    ] {
        let b = Test::new(&format!("kept-hidden-{name}"));
        b.write("team", "people/alice", &page(&rows));
        let had = known(&b, "team");
        let answer = b.ok(&bob, "put_page", save("team", SHED, "again"));
        assert_eq!(codes(&answer), told, "{name}");
        assert_eq!(known(&b, "team"), had, "{name}");
        let seen = b.ok(
            &bob,
            "get_page",
            json!({ "slug": "people/alice", "source_id": "team", "include_content": true }),
        );
        for said in [&answer, &seen] {
            assert!(!said.to_string().contains("secret"), "{said}");
        }
        assert_eq!(
            seen["content"].as_str().unwrap().contains("gbrain:facts"),
            name == "some"
        );
        assert_eq!(seen["revision"], answer["revision"]);
    }
}

#[test]
fn a_page_keeps_its_dated_entries_whoever_saves_it_without_them() {
    let days = "<!-- timeline -->\n\n## Timeline\n\n- **2026-02-01** | desk — Owes 40,000\n- **2026-01-01** | desk — Met\n";
    for (name, who, mark) in [
        ("line", local(), "world"),
        ("line-private", local(), "private"),
        ("owner-private", member("olga", "team"), "private"),
        ("member", member("bob", "team"), "world"),
    ] {
        let b = Test::new(&format!("days-{name}"));
        b.write("team", "people/alice", &marked(&format!("{HARBOR}\n{days}"), mark));
        let told = b.ok(&who, "put_page", save("team", SHED, "r1"));
        assert!(codes(&told).contains(&"timeline_kept"), "{told}");
        let text = b.text("team", "people/alice").unwrap();
        assert!(text.contains("the shed") && text.ends_with(days), "{text}");
        // The same again changes nothing.
        let again = b.ok(&who, "put_page", save("team", SHED, "r2"));
        assert_eq!((&again["noop"], b.text("team", "people/alice").unwrap()), (&json!(true), text.clone()));
        if mark == "private" {
            let open = marked(SHED, "world");
            assert_eq!(b.code(&who, "put_page", save("team", &open, "r3")), "visibility_not_applied");
            assert_eq!(b.text("team", "people/alice").unwrap(), text);
        }
        // Without the last one, and then without any.
        let one = format!("{SHED}\n## Timeline\n\n- **2026-01-01** | desk — Met\n");
        for (r, new) in [("r4", one), ("r5", format!("{SHED}\n## Timeline\n"))] {
            let told = b.ok(&who, "put_page", save("team", &new, r));
            let text = b.text("team", "people/alice").unwrap();
            assert!(!codes(&told).contains(&"timeline_kept") && !text.contains("40,000"), "{text}");
            assert_eq!(text.contains("Met"), r == "r4");
        }
    }
}

#[test]
fn a_new_text_below_the_title_keeps_a_timeline_that_has_only_a_heading() {
    let days = "## Timeline\n\n- **2026-02-01** | desk — Signed the lease\n- **2026-01-01** | desk — Met\n";
    let b = Test::new("days-section");
    b.write("team", "people/alice", &marked(&format!("# Alice\n\nOld.\n\n## Work\n\nAcme\n\n{days}"), "world"));
    let edit = |heading: &str, content: &str, r: &str| {
        let section = json!({ "heading": heading, "mode": "replace", "content": content });
        b.ok(&local(), "edit_page", json!({ "slug": "people/alice", "source_id": "team", "section": section, "expected_revision": b.revision("team", "people/alice"), "request_id": r }))
    };
    let told = edit("Alice", "New.", "r1");
    let text = b.text("team", "people/alice").unwrap();
    assert!(codes(&told).contains(&"timeline_kept"), "{told}");
    assert!(text.ends_with(&format!("# Alice\n\nNew.\n\n<!-- timeline -->\n\n{days}")), "{text}");
    // The one right above the timeline, on a page with only a heading again.
    b.write("team", "people/alice", &marked(&format!("# Alice\n\nNew.\n\n# Contract\n\nOld.\n\n{days}"), "world"));
    let told = edit("Contract", "Newer.", "r3");
    let text = b.text("team", "people/alice").unwrap();
    assert!(codes(&told).contains(&"timeline_kept") && text.ends_with(&format!("# Contract\n\nNewer.\n\n<!-- timeline -->\n\n{days}")), "{text}");
    // He takes them away under their own heading.
    let told = edit("Timeline", "", "r2");
    let text = b.text("team", "people/alice").unwrap();
    assert!(!codes(&told).contains(&"timeline_kept") && !text.contains("2026-02-01"), "{text}");
}

#[test]
fn a_page_that_another_one_closes_opens_with_nothing_that_was_left_out() {
    let days = "<!-- timeline -->\n\n- **2026-02-01** | desk — Owes 40,000\n";
    let from = |fields: &str, rest: &str| format!("---\ntitle: Sum\n{fields}---\nThe sum.\n{rest}");
    let table = "\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source |\n|--|--|--|--|--|--|--|--|--|\n| 1 | Owes 50,000 | fact | 1.0 | world | medium | | | desk |\n<!--- gbrain:facts:end -->\n\n";
    for (n, rest) in [days, table].into_iter().enumerate() {
        for (m, (had, open)) in [("derived_from: notes/secret\n", ""), ("derived_from: notes/secret\n", "visibility: world\n"), ("type: atom\n", "type: atom\nvisibility: world\n")].into_iter().enumerate() {
            let b = Test::new(&format!("closed-{n}{m}"));
            b.write("team", "notes/secret", "---\nvisibility: private\n---\n# Secret\n");
            b.write("team", "notes/sum", &from(had, rest));
            let save = |text: &str, r: &str| json!({ "slug": "notes/sum", "source_id": "team", "content": text, "force": true, "request_id": r });
            assert_eq!(b.ok(&local(), "get_page", json!({ "slug": "notes/sum", "source_id": "team" }))["visibility"], "private");
            assert_eq!(b.code(&local(), "put_page", save(&from(open, ""), "r1")), "visibility_not_applied", "{n}{m}");
            // It stays closed, so it keeps them.
            b.ok(&local(), "put_page", save(&from(had, "More.\n"), "r2"));
            assert!(b.text("team", "notes/sum").unwrap().contains("0,000"));
            b.ok(&local(), "put_page", save(&from(open, if n == 0 { "## Timeline\n" } else { "<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source |\n|--|--|--|--|--|--|--|--|--|\n<!--- gbrain:facts:end -->\n" }), "r3"));
            assert!(!b.text("team", "notes/sum").unwrap().contains("0,000"));
        }
    }
}
