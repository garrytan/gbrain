//! What a page's owner alone may read or change, and the ways around that which a command could open. Each of these was open once.

mod common;

use common::{Test, by_agent, local, member, new_page, with};
use gbrain_records::rows::{Change, Member};
use gbrain_save::commands::Who;
use gbrain_save::memory::fact_id;
use serde_json::{Value, json};

const SECRET: &str = "---\nvisibility: private\n---\nsecret\n";
/// An open page with a facts table of these rows: number, claim and visibility.
fn table(rows: &[(u64, &str, &str)]) -> String {
    let rows: String = rows
        .iter()
        .map(|(n, claim, who)| {
            format!("| {n} | {claim} | fact | 1.0 | {who} | medium |  |  | chat |  |\n")
        })
        .collect();
    let head = "| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|--|--|--|--|--|--|--|--|--|--|\n";
    format!(
        "---\ntitle: P\n---\nintro\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n\n{head}{rows}<!--- gbrain:facts:end -->\n"
    )
}
fn fact(claim: &str, r: &str, more: Value) -> Value {
    with(
        &json!({ "fact": claim, "provenance": "chat", "source_id": "team", "request_id": r }),
        more,
    )
}

#[test]
fn a_private_fact_goes_only_where_it_stays_out_of_git_and_is_read_again() {
    let b = Test::new("skipped");
    let bob = member("bob", "bob");
    b.write("bob", "a", "x\n");
    for (n, entity) in [
        "build/project-x",
        "vendor/acme-example",
        "notes.raw/x",
        ".hidden/x",
    ]
    .into_iter()
    .enumerate()
    {
        let a = b.ok(&bob, "remember", json!({ "fact": format!("secret {n}"), "provenance": "me", "entity": entity, "visibility": "private", "request_id": entity }));
        assert_eq!(a["page"], "memory/private", "{entity}");
        b.ok(
            &bob,
            "forget",
            json!({ "fact_id": a["id"], "request_id": format!("forget {n}") }),
        );
    }
    b.commit("bob");
    assert_eq!(
        b.git("bob", &["ls-tree", "-r", "--name-only", "main"]),
        "a.md\n"
    );
}

#[test]
fn forgetting_an_open_fact_leaves_the_private_one_with_the_same_words() {
    let b = Test::new("same-words");
    let (olga, bob) = (member("olga", "team"), member("bob", "team"));
    b.write(
        "team",
        "p",
        &table(&[
            (1, "likes tea", "world"),
            (2, "likes tea", "private"),
            (3, "likes tea", "world"),
        ]),
    );
    let id = b.ok(
        &bob,
        "remember",
        fact("likes tea", "r1", json!({ "entity": "p" })),
    )["id"]
        .clone();
    b.ok(&bob, "forget", json!({ "fact_id": id, "request_id": "r2" }));
    let page = b.text("team", "p").unwrap();
    assert!(
        page.contains("| 1 | ~~likes tea~~ |")
            && page.contains("| 2 | likes tea |")
            && page.contains("| 3 | ~~likes tea~~ |"),
        "{page}"
    );
    let store = b.brain().engine().store.snapshot().unwrap();
    let on = store.unchecked().page_at("team", "p").unwrap().unwrap();
    let left = |who: &Who| {
        store
            .unchecked()
            .facts_of(on)
            .unwrap()
            .into_iter()
            .filter(|f| {
                store
                    .read_fact(&who.caller, *f)
                    .unwrap()
                    .is_some_and(|f| f.expired_at.is_empty())
            })
            .count()
    };
    assert_eq!((left(&olga), left(&bob)), (1, 0));
}

#[test]
fn a_fact_that_takes_the_place_of_another_with_the_same_words_stays() {
    let b = Test::new("newer");
    let bob = member("bob", "team");
    b.write("team", "people/dora", "text\n");
    let old = b.ok(
        &bob,
        "remember",
        fact(
            "Dora lives in Paris",
            "r1",
            json!({ "entity": "people/dora", "valid_from": "2020-01-01" }),
        ),
    );
    let new = b.ok(
        &bob,
        "remember",
        fact(
            "Dora lives in Paris",
            "r2",
            json!({ "entity": "people/dora", "valid_from": "2026-01-01", "replaces": old["id"] }),
        ),
    );
    let page = b.text("team", "people/dora").unwrap();
    assert!(
        page.contains("| 1 | ~~Dora lives in Paris~~ |")
            && page.contains("| 2 | Dora lives in Paris |")
            && new["id"].is_string(),
        "{page}"
    );
}

#[test]
fn an_open_and_a_private_fact_do_not_take_each_others_place() {
    let b = Test::new("across");
    let olga = member("olga", "team");
    b.write("team", "people/zed", "text\n");
    let new = |fact_id: &Value, visibility: &str, r: &str| {
        fact(
            &format!("new {r}"),
            r,
            json!({ "entity": "people/zed", "visibility": visibility, "replaces": fact_id }),
        )
    };
    let open = b.ok(
        &olga,
        "remember",
        fact("is in town", "r1", json!({ "entity": "people/zed" })),
    )["id"]
        .clone();
    let private = b.ok(
        &olga,
        "remember",
        fact(
            "is ill",
            "r2",
            json!({ "entity": "people/zed", "visibility": "private" }),
        ),
    )["id"]
        .clone();
    for (id, visibility) in [(&open, "private"), (&private, "world")] {
        let e = b
            .ask(&olga, "remember", new(id, visibility, "r3"))
            .unwrap_err();
        assert!(
            e.suggestion.contains("without replaces, then forget"),
            "{e:?}"
        );
    }
    b.ok(&olga, "remember", new(&private, "private", "r4"));
    b.ok(
        &olga,
        "forget",
        json!({ "fact_id": open, "request_id": "r5" }),
    );
    b.commit("team");
    assert!(
        b.in_git("team", "people/zed")
            .unwrap()
            .contains("~~is in town~~")
    );
}

#[test]
fn a_private_row_is_not_put_on_an_open_page_and_an_odd_one_is_not_shown() {
    let b = Test::new("rows");
    let (olga, bob) = (member("olga", "team"), member("bob", "team"));
    b.write(
        "team",
        "p",
        &table(&[(1, "open", "world"), (2, "payroll", "secret")]),
    );
    let read = b.ok(
        &bob,
        "get_page",
        json!({ "slug": "p", "include_content": true }),
    );
    assert!(!read.to_string().contains("payroll"), "{read}");
    for who in [&olga, &bob] {
        for (n, rows) in [
            &[(1, "x", "private")][..],
            &[(1, "x", "priv")],
            &[(1, "x", "")],
        ]
        .into_iter()
        .enumerate()
        {
            assert_eq!(
                b.code(
                    who,
                    "put_page",
                    new_page("new", &table(rows), &format!("r{n}"))
                ),
                "visibility_not_applied"
            );
        }
    }
    // A table that nobody closed.
    let open_end = table(&[(1, "payroll", "private")]).replace("<!--- gbrain:facts:end -->\n", "");
    b.write("team", "r", &(table(&[(1, "open", "world")]) + &open_end));
    assert!(
        !b.ok(
            &bob,
            "get_page",
            json!({ "slug": "r", "include_content": true })
        )
        .to_string()
        .contains("payroll")
    );
    // The ones that are there stay, and so does what else is on the page.
    b.write(
        "team",
        "q",
        &table(&[(1, "open", "world"), (2, "hers", "private")]),
    );
    let edit = json!({ "slug": "q", "expected_revision": b.revision("team", "q"), "edits": [{ "old_text": "intro", "new_text": "more" }], "request_id": "r9" });
    b.ok(&olga, "edit_page", edit);
    assert!(
        b.text("team", "q")
            .unwrap()
            .contains("| 2 | hers | fact | 1.0 | private |")
    );
    // A private page that is opened takes none into Git.
    let open = |rows: &[(u64, &str, &str)]| table(rows).replace("title: P", "visibility: world");
    b.ok(
        &olga,
        "put_page",
        new_page(
            "s",
            &table(&[(1, "hers", "private")]).replace("title: P", "visibility: private"),
            "s1",
        ),
    );
    let put = |text: &str, r: &str| with(&new_page("s", text, r), json!({ "force": true }));
    assert_eq!(
        b.code(
            &olga,
            "put_page",
            put(&open(&[(1, "hers", "private")]), "s2")
        ),
        "visibility_not_applied"
    );
    b.ok(&olga, "put_page", put(&open(&[(1, "hers", "world")]), "s3"));
}

#[test]
fn a_slip_in_the_mark_opens_nothing() {
    let b = Test::new("slip");
    let (olga, bob) = (member("olga", "team"), member("bob", "team"));
    for (n, text) in [
        "---\nvisibility: Private\n---\nsecret\n",
        "---\nVisibility: private\n---\nsecret\n",
        "---\ntitle: \"x\nvisibility: private\n---\nsecret\n",
        "---\nvisibility: private\nsecret\n",
    ]
    .into_iter()
    .enumerate()
    {
        let slug = format!("p{n}");
        b.write("team", &slug, "open\n");
        b.write("team", &slug, text);
        assert_eq!(
            b.code(&bob, "get_page", json!({ "slug": slug })),
            "page_not_found",
            "{text}"
        );
        assert_eq!(
            b.code(
                &bob,
                "put_page",
                with(&new_page(&slug, "x\n", &slug), json!({ "force": true }))
            ),
            "page_not_found",
            "{text}"
        );
        let read = b.ok(
            &olga,
            "get_page",
            json!({ "slug": slug, "include_content": true }),
        );
        assert_eq!(
            (&read["content"], &read["visibility"]),
            (&json!(text), &json!("private"))
        );
        b.ok(
            &olga,
            "put_page",
            with(&new_page(&slug, "new\n", &slug), json!({ "force": true })),
        );
        assert!(
            b.text("team", &slug)
                .unwrap()
                .contains("visibility: private\n")
        );
    }
    // Any other slip hides nothing.
    b.write("team", "q", "open\n");
    b.write("team", "q", "---\ntitle: [\n---\nstill open\n");
    assert!(
        b.ok(
            &bob,
            "get_page",
            json!({ "slug": "q", "include_content": true })
        )["content"]
            .as_str()
            .unwrap()
            .contains("still open")
    );
}

/// It has no mark, so only what it was made from says that it was closed.
#[test]
fn a_deleted_page_that_was_closed_with_another_is_told_and_given_back_to_its_owner_alone() {
    let mut b = Test::new("deleted-made-from");
    let (olga, bob) = (member("olga", "team"), member("bob", "team"));
    b.write("team", "call", SECRET);
    b.write("team", "digest", "---\nderived_from: call\n---\nMade from it.\n");
    b.write("team", "atom", "---\ntype: atom\n---\nMade from something.\n");
    b.commit("team");
    for slug in ["digest", "atom"] {
        b.ok(&olga, "delete_page", json!({ "slug": slug, "force": true, "request_id": format!("d-{slug}") }));
    }
    b.commit("team");
    for again in [false, true] {
        for (slug, name) in [("digest", "get_page"), ("digest", "restore_page"), ("atom", "get_page"), ("atom", "restore_page")] {
            let more = if name == "get_page" { json!({ "include_deleted": true }) } else { json!({ "request_id": format!("r-{slug}-{again}") }) };
            assert_eq!(b.code(&bob, name, with(&json!({ "slug": slug, "source_id": "team" }), more)), "page_not_found", "{slug} {name} {again}");
        }
        if !again {
            b.rebuilt();
        }
    }
    // Its owner gets it back as it was, without a mark.
    b.ok(&olga, "restore_page", json!({ "slug": "digest", "source_id": "team", "request_id": "back" }));
    assert!(!b.text("team", "digest").unwrap().contains("visibility"));
    assert_eq!(b.code(&bob, "get_page", json!({ "slug": "digest", "source_id": "team" })), "page_not_found");
}

#[test]
fn a_page_whose_mark_somebody_took_out_by_hand_stays_its_owners() {
    let b = Test::new("taken-out");
    let (olga, bob) = (member("olga", "team"), member("bob", "team"));
    b.write("team", "p", SECRET);
    b.write("team", "p", "secret\n");
    assert_eq!(
        b.code(
            &olga,
            "remember",
            fact(
                "likes tea",
                "r1",
                json!({ "entity": "p", "visibility": "private" })
            )
        ),
        "invalid_frontmatter"
    );
    let a = b.ok(
        &olga,
        "put_page",
        with(
            &new_page("p", "secret and more\n", "r2"),
            json!({ "force": true }),
        ),
    );
    assert_eq!(
        (&a["visibility"], &a["notices"][0]["code"]),
        (&json!("private"), &json!("visibility_kept"))
    );
    let a = b.ok(
        &olga,
        "delete_page",
        json!({ "slug": "p", "force": true, "request_id": "r3" }),
    );
    assert!(
        a["recoverable_until"]
            .as_str()
            .unwrap()
            .contains("in no commit")
    );
    for (name, params) in [
        ("get_page", json!({ "slug": "p", "include_deleted": true })),
        ("restore_page", json!({ "slug": "p", "request_id": "r4" })),
    ] {
        assert_eq!(b.code(&bob, name, params), "page_not_found");
    }
    b.ok(
        &olga,
        "restore_page",
        json!({ "slug": "p", "request_id": "r4" }),
    );
}

#[test]
fn a_deleted_private_page_is_not_lost_when_somebody_wants_its_name() {
    let mut b = Test::new("name-taken");
    let (olga, carol) = (member("olga", "team"), member("carol", "team"));
    b.ok(&olga, "put_page", new_page("p", SECRET, "r1"));
    b.ok(
        &olga,
        "delete_page",
        json!({ "slug": "p", "force": true, "request_id": "r2" }),
    );
    let e = b
        .ask(&carol, "put_page", new_page("p", "hers\n", "r3"))
        .unwrap_err();
    assert_eq!(
        (&*e.code, &*e.message),
        (
            "page_not_found",
            "That name can't be used in this source. Nothing was saved."
        )
    );
    b.rebuilt();
    assert_eq!(
        b.ok(
            &olga,
            "restore_page",
            json!({ "slug": "p", "request_id": "r4" })
        )["visibility"],
        "private"
    );
    assert_eq!(b.text("team", "p").unwrap(), by_agent(SECRET));
}

#[test]
fn a_save_whose_commit_somebody_took_out_says_so() {
    let b = Test::new("taken-out-of-git");
    let bob = member("bob", "team");
    b.write("team", "a", "text\n");
    b.ok(&bob, "put_page", new_page("p", "new\n", "r1"));
    b.commit("team");
    b.git("team", &["reset", "-q", "--hard", "HEAD~1"]);
    b.commit("team");
    let a = b.ok(&bob, "get_write_request", json!({ "request_id": "r1" }));
    assert_eq!(
        (&a["state"], &a["persistence"]["git_state"]),
        (&json!("undone"), &json!("undone")),
        "{a}"
    );
}

#[test]
fn a_private_page_that_somebody_committed_is_said_to_be_in_git() {
    let b = Test::new("committed");
    b.write("team", "p", SECRET);
    let a = b.ok(
        &member("olga", "team"),
        "delete_page",
        json!({ "slug": "p", "force": true, "request_id": "r1" }),
    );
    assert!(
        a["recoverable_until"]
            .as_str()
            .unwrap()
            .contains("stays in Git")
    );
}

#[test]
fn an_owner_can_mend_a_table_with_her_private_rows() {
    let b = Test::new("mended");
    let good = table(&[(1, "open", "world"), (2, "hers", "private")]);
    b.write(
        "team",
        "p",
        &good.replace("<!--- gbrain:facts:end -->\n", ""),
    );
    let put = |text: &str, r: &str| {
        b.ask(
            &member("olga", "team"),
            "put_page",
            with(&new_page("p", text, r), json!({ "force": true })),
        )
    };
    assert_eq!(
        put(&good.replace("hers", "new"), "r1").unwrap_err().code,
        "visibility_not_applied"
    );
    put(&good, "r2").unwrap();
}

#[test]
fn an_open_page_that_is_made_private_says_what_stays_in_git() {
    let b = Test::new("still-there");
    let olga = member("olga", "team");
    b.write("team", "p", "open\n");
    let a = b.ok(
        &olga,
        "put_page",
        with(&new_page("p", SECRET, "r1"), json!({ "force": true })),
    );
    assert_eq!(a["notices"][0]["code"], "still_in_git");
    b.commit("team");
    assert_eq!(b.in_git("team", "p").unwrap(), "open\n");
}

#[test]
fn a_private_page_is_not_there_for_whoever_tries_to_change_it() {
    let b = Test::new("not-there");
    let (olga, bob) = (member("olga", "team"), member("bob", "team"));
    b.ok(&olga, "put_page", new_page("deal", SECRET, "r1"));
    for (name, more) in [
        (
            "edit_page",
            json!({ "expected_revision": "0", "edits": [{ "old_text": "a", "new_text": "b" }] }),
        ),
        ("delete_page", json!({ "force": true })),
        ("restore_page", json!({})),
    ] {
        let said = |slug: &str| {
            let e = b
                .ask(
                    &bob,
                    name,
                    with(&json!({ "slug": slug, "request_id": "r2" }), more.clone()),
                )
                .unwrap_err();
            format!("{e:?}").replace(slug, "X")
        };
        assert_eq!(said("deal"), said("none"), "{name}");
    }
}

#[test]
fn a_change_never_hits_a_page_that_was_called_so_before() {
    let b = Test::new("renamed");
    let (olga, bob) = (member("olga", "team"), member("bob", "team"));
    b.write("team", "old", "# Shared\nimportant\n");
    b.git("team", &["mv", "old.md", "new.md"]);
    b.git("team", &["commit", "-q", "-m", "rename"]);
    b.commit("team");
    let revision = b.ok(&bob, "get_page", json!({ "slug": "old" }))["revision"].clone();
    for (name, more) in [
        (
            "put_page",
            json!({ "content": "x\n", "expected_revision": revision }),
        ),
        (
            "edit_page",
            json!({ "expected_revision": revision, "edits": [{ "old_text": "important", "new_text": "x" }] }),
        ),
        ("delete_page", json!({ "force": true })),
        ("delete_page", json!({ "force": true, "purge": true })),
    ] {
        let who = if more["purge"] == true {
            &local()
        } else {
            &bob
        };
        let e = b
            .ask(
                who,
                name,
                with(&json!({ "slug": "old", "request_id": "r1" }), more),
            )
            .unwrap_err();
        assert!(
            e.code == "page_not_found" && e.suggestion == "Pass slug: new.",
            "{name} {e:?}"
        );
    }
    assert_eq!(
        b.code(
            &bob,
            "restore_page",
            json!({ "slug": "old", "request_id": "r2" })
        ),
        "invalid_params"
    );
    assert_eq!(
        b.ok(
            &bob,
            "remember",
            fact("is shared", "r3", json!({ "entity": "old" }))
        )["page"],
        "new"
    );
    // A page of its own that is deleted has the name now.
    assert_eq!(
        b.ok(&bob, "put_page", new_page("old", "another\n", "d0"))["notices"][0]["code"],
        "name_used_before"
    );
    b.commit("team");
    b.ok(
        &bob,
        "delete_page",
        json!({ "slug": "old", "force": true, "request_id": "d1" }),
    );
    assert_eq!(
        b.code(
            &bob,
            "delete_page",
            json!({ "slug": "old", "force": true, "request_id": "d2" })
        ),
        "page_not_found"
    );
    assert_eq!(
        b.code(&bob, "get_page", json!({ "slug": "old" })),
        "page_not_found"
    );
    b.ok(
        &bob,
        "restore_page",
        json!({ "slug": "old", "request_id": "d3" }),
    );
    b.commit("team");
    b.ok(
        &local(),
        "delete_page",
        json!({ "slug": "old", "force": true, "purge": true, "request_id": "d4" }),
    );
    assert!(
        b.text("team", "old").is_none() && b.text("team", "new").unwrap().contains("important")
    );
    b.commit("team");
    // With a private page under the old name, that one is meant, and he may not read it.
    b.ok(&olga, "put_page", new_page("old", SECRET, "r4"));
    for (name, params) in [
        ("get_page", json!({ "slug": "old" })),
        (
            "delete_page",
            json!({ "slug": "old", "force": true, "request_id": "r5" }),
        ),
    ] {
        assert_eq!(b.code(&bob, name, params), "page_not_found");
    }
    assert!(b.text("team", "new").unwrap().contains("important"));
}

#[test]
fn a_held_save_is_seen_and_given_up_only_by_whoever_may_read_its_page() {
    let b = Test::new("held-private");
    let (olga, alice, bob) = (
        member("olga", "team"),
        member("alice", "alice"),
        member("bob", "team"),
    );
    // From a source he can't read, by its number.
    b.write("alice", "plan", "v1\n");
    b.ok(
        &alice,
        "put_page",
        with(&new_page("plan", "v2\n", "r1"), json!({ "force": true })),
    );
    b.git("alice", &["rm", "-q", "plan.md"]);
    b.git("alice", &["commit", "-q", "-m", "rm"]);
    b.commit("alice");
    let held = b.brain().held("alice")[0].id.clone();
    for name in ["get_write_request", "cancel_write_request"] {
        assert_eq!(
            b.code(&bob, name, json!({ "request_id": held })),
            "not_found"
        );
    }
    assert_eq!(
        b.ok(
            &bob,
            "list_write_conflicts",
            json!({ "source_id": "alice" })
        ),
        json!({ "conflicts": [] })
    );
    assert_eq!(
        b.ok(&alice, "get_write_request", json!({ "request_id": "r1" }))["write_conflict"]["pages"]
            [0]["held"],
        by_agent("v2\n")
    );
    // His own, of a page that is somebody's private one by now.
    b.ok(&bob, "put_page", new_page("a", "bob's\n", "r2"));
    b.by_hand("team", "a", "Git's\n");
    b.commit("team");
    b.ok(
        &olga,
        "put_page",
        with(&new_page("a", SECRET, "r3"), json!({ "force": true })),
    );
    for name in ["get_write_request", "cancel_write_request"] {
        assert_eq!(
            b.code(&bob, name, json!({ "request_id": "r2" })),
            "not_found"
        );
    }
    // Nobody but whoever made it, or the source's owner, gives up a text that is nowhere else.
    let carol = member("carol", "team");
    b.ok(&bob, "put_page", new_page("c", "bob's\n", "r4"));
    b.by_hand("team", "c", "Git's\n");
    b.commit("team");
    let number = b
        .brain()
        .held("team")
        .iter()
        .find(|k| k.save.as_ref().unwrap().files[0].path == "c.md")
        .unwrap()
        .id
        .clone();
    assert_eq!(
        b.code(
            &carol,
            "cancel_write_request",
            json!({ "request_id": number })
        ),
        "permission_denied"
    );
    b.ok(
        &bob,
        "cancel_write_request",
        json!({ "request_id": number }),
    );
    let before = b.brain().file("team", "a.md").unwrap();
    b.ok(
        &olga,
        "cancel_write_request",
        json!({ "request_id": b.brain().held("team")[0].id }),
    );
    assert_eq!(
        (
            b.brain().held("team").len(),
            b.brain().file("team", "a.md").unwrap()
        ),
        (0, before)
    );
}

#[test]
fn a_member_who_lost_a_source_gets_no_more_receipts_from_it() {
    let b = Test::new("revoked");
    let bob = member("bob", "team");
    let put = new_page("a", "text\n", "r1");
    b.ok(&bob, "put_page", put.clone());
    // A key that only reads is refused also if there is nothing to change.
    let same = with(
        &put,
        json!({ "content": by_agent("text\n"), "force": true, "request_id": "r2" }),
    );
    assert_eq!(
        b.code(
            &Who {
                read_only: true,
                ..bob.clone()
            },
            "put_page",
            same
        ),
        "permission_denied"
    );
    b.set(&Change::PutMember(Member {
        id: "bob".into(),
        email: "bob@example.com".into(),
        sources: Some(["bob".into()].into()),
        ..Member::default()
    }));
    assert_eq!(b.code(&bob, "put_page", put), "permission_denied");
    assert_eq!(
        b.code(&bob, "get_write_request", json!({ "request_id": "r1" })),
        "not_found"
    );
    // A key for a source that nobody has opened yet isn't told to use it.
    let why = b
        .ask(
            &member("carol", "nowhere"),
            "put_page",
            new_page("q", "x\n", "c1"),
        )
        .unwrap_err();
    assert_eq!(
        (&*why.code, &*why.suggestion),
        (
            "permission_denied",
            "Ask the brain's owner for a source to write to."
        )
    );
}

#[test]
fn a_request_that_changed_nothing_does_nothing_later_either() {
    let b = Test::new("noop");
    let (bob, carol) = (member("bob", "team"), member("carol", "team"));
    let first = b.ok(&bob, "put_page", new_page("a", "one\n", "r1"));
    let again = with(
        &new_page("a", &by_agent("one\n"), "r2"),
        json!({ "force": true }),
    );
    let same = b.ok(&bob, "put_page", again.clone());
    assert_eq!(
        (&same["noop"], &same["revision"], same.get("persistence")),
        (&json!(true), &first["revision"], None)
    );
    b.ok(
        &carol,
        "put_page",
        with(&new_page("a", "hers\n", "r3"), json!({ "force": true })),
    );
    assert_eq!(b.ok(&bob, "put_page", again), same);
    assert_eq!(b.text("team", "a").unwrap(), by_agent("hers\n"));
}

#[test]
fn a_mark_is_added_to_the_fields_however_they_begin() {
    let b = Test::new("fields");
    let alice = member("alice", "alice");
    b.ok(&alice, "put_page", new_page("s", SECRET, "r1"));
    for (r, new) in [
        ("r2", "---yaml\ntags: [one]\n---\nnew\n"),
        ("r3", "\n\n---\ntags: [one]\n---\nnew\n"),
        ("r4", "\u{feff}---\ntags: [one]\n---\nnew\n"),
    ] {
        b.ok(
            &alice,
            "put_page",
            with(&new_page("s", new, r), json!({ "force": true })),
        );
        let read = b.ok(&alice, "get_page", json!({ "slug": "s" }));
        assert_eq!(
            (&read["visibility"], &read["tags"], &read["compiled_truth"]),
            (&json!("private"), &json!(["one"]), &json!("new\n")),
            "{new:?}"
        );
    }
    let new = with(
        &new_page("s", "---json\n{ \"tags\": [\"one\"] }\n---\nnew\n", "r5"),
        json!({ "force": true }),
    );
    assert_eq!(b.code(&alice, "put_page", new), "invalid_frontmatter");
}

#[test]
fn a_fact_that_would_be_read_as_struck_out_is_refused() {
    let b = Test::new("struck");
    let bob = member("bob", "team");
    assert_eq!(
        b.code(&bob, "remember", fact("~~likes tea~~", "r1", json!({}))),
        "invalid_params"
    );
    let say = |r: &str| {
        b.ok(
            &bob,
            "remember",
            fact("two\r\nlines<br>and a third", r, json!({})),
        )
    };
    let first = say("r2");
    assert!(first["id"].is_string());
    assert_eq!(
        (&say("r3")["status"], &say("r3")["id"]),
        (&json!("duplicate"), &first["id"])
    );
}

#[test]
fn a_private_page_without_its_mark_is_restored_with_it() {
    let mut b = Test::new("restored");
    let (olga, bob) = (member("olga", "team"), member("bob", "team"));
    b.write("team", "p", SECRET);
    b.write("team", "p", "secret\n");
    b.ok(
        &olga,
        "delete_page",
        json!({ "slug": "p", "force": true, "request_id": "r1" }),
    );
    assert_eq!(
        b.ok(
            &olga,
            "restore_page",
            json!({ "slug": "p", "request_id": "r2" })
        )["visibility"],
        "private"
    );
    b.commit("team");
    for _ in 0..2 {
        assert_eq!(
            b.code(&bob, "get_page", json!({ "slug": "p" })),
            "page_not_found"
        );
        assert_eq!(
            b.text("team", "p").unwrap(),
            "---\nvisibility: private\n---\n\nsecret\n"
        );
        b.rebuilt();
    }
}

#[test]
fn nobody_else_learns_what_was_forgotten_on_a_private_page() {
    let b = Test::new("forgotten");
    let (olga, bob) = (member("olga", "team"), member("bob", "team"));
    b.write("team", "people/alice", "# Alice\n");
    b.ok(&olga, "put_page", new_page("deals/x", SECRET, "r1"));
    // A fact about an open page, on a private one, which is then purged.
    let a = b.ok(
        &olga,
        "remember",
        fact(
            "is ill",
            "r2",
            json!({ "entity": "people/alice", "visibility": "private" }),
        ),
    );
    b.ok(
        &olga,
        "forget",
        json!({ "fact_id": a["id"], "request_id": "r3" }),
    );
    b.ok(&local(), "delete_page", json!({ "slug": a["page"], "source_id": "team", "force": true, "purge": true, "request_id": "r4" }));
    b.commit("team");
    let withdrawals = || {
        b.git("team", &["ls-tree", "-r", "--name-only", "main"])
            .matches("withdrawals")
            .count()
    };
    assert_eq!(withdrawals(), 0);
    // An open fact about somebody who has a private page too, on an open one: that says nothing of the private page.
    let id = b.ok(
        &bob,
        "remember",
        fact("is in town", "b0", json!({ "entity": "deals/x" })),
    )["id"]
        .clone();
    let a = b.ok(&bob, "forget", json!({ "fact_id": id, "request_id": "b1" }));
    assert_eq!(a["persistence"]["git_state"], "queued");
    b.commit("team");
    assert!(
        withdrawals() == 0
            && b.in_git("team", "memory/unattributed")
                .unwrap()
                .contains("~~is in town~~")
    );
    // And one whose row says that everybody may read it.
    let a = b.ok(
        &olga,
        "remember",
        fact(
            "it's sold",
            "r5",
            json!({ "entity": "deals/x", "share": true }),
        ),
    );
    b.ok(
        &olga,
        "forget",
        json!({ "fact_id": a["id"], "request_id": "r6" }),
    );
    assert_eq!(
        b.code(
            &olga,
            "remember",
            fact("it's sold", "r7", json!({ "entity": "deals/x" }))
        ),
        "invalid_params"
    );
    for (n, more) in [json!({}), json!({ "entity": "deals/x" })]
        .into_iter()
        .enumerate()
    {
        b.ok(&bob, "remember", fact("it's sold", &format!("c{n}"), more));
    }
}

#[test]
fn a_wrong_revision_says_the_same_of_a_private_page_and_of_none() {
    let b = Test::new("revision");
    b.ok(
        &member("olga", "team"),
        "put_page",
        new_page("p", SECRET, "r1"),
    );
    let put = |slug: &str| {
        b.ask(
            &member("bob", "team"),
            "put_page",
            with(
                &new_page(slug, "x\n", slug),
                json!({ "expected_revision": "0" }),
            ),
        )
        .unwrap_err()
    };
    assert_eq!(
        (put("p").code, put("p").message),
        (put("q").code, put("q").message)
    );
}

/// Git names the owner for a save by a connection that names nobody. That doesn't make the owner's saves its own.
#[test]
fn a_connection_that_names_nobody_gives_up_only_its_own_save() {
    let b = Test::new("nobodys");
    let olga = member("olga", "team");
    let nobody = Who {
        caller: gbrain_records::access::Caller {
            sources: Some(["team".to_owned()].into()),
            ..Default::default()
        },
        ..olga.clone()
    };
    for (who, slug, request) in [(&olga, "hers", "r1"), (&nobody, "its", "r2")] {
        b.ok(who, "put_page", new_page(slug, "held\n", request));
        b.by_hand("team", slug, "Git's\n");
        b.commit("team");
    }
    let held = b.brain().held("team");
    let hers = held
        .iter()
        .find(|k| k.save.as_ref().unwrap().files[0].path == "hers.md")
        .unwrap();
    assert_eq!(
        b.code(
            &nobody,
            "cancel_write_request",
            json!({ "request_id": hers.id })
        ),
        "permission_denied"
    );
    assert_eq!(b.brain().held("team").len(), 2);
    b.ok(
        &nobody,
        "cancel_write_request",
        json!({ "request_id": "r2" }),
    );
    b.ok(
        &olga,
        "cancel_write_request",
        json!({ "request_id": hers.id }),
    );
    assert_eq!(b.brain().held("team").len(), 0);
}

/// Two people say the same, one for everybody and one for himself. Neither loses his, and nobody finds out about the other's.
#[test]
fn the_same_words_in_private_are_another_fact() {
    let mut b = Test::new("two-say-it");
    b.write("team", "people/dan", "Works on the lift.\n");
    let (olga, bob) = (member("olga", "team"), member("bob", "team"));
    let mut asked = 0;
    let mut say = |b: &Test, who: &Who, fact: &str, readers: Value| {
        asked += 1;
        let r = format!("r{asked}");
        let p = json!({ "fact": fact, "entity": "people/dan", "provenance": "a talk", "source_id": "team", "request_id": r });
        b.ok(who, "remember", with(&p, readers))
    };
    let (open, private) = (json!({ "share": true }), json!({ "visibility": "private" }));
    let reads = |b: &Test, who: &Who| {
        let now = b.brain().engine().store.snapshot().unwrap();
        let mut all: Vec<_> = (1..60)
            .filter_map(|n| now.read_fact(&who.caller, n).unwrap())
            .filter(|f| f.expired_at.is_empty())
            .map(|f| (f.visibility, f.text))
            .collect();
        all.sort();
        all
    };
    let is = |all: &[(&str, &str)]| -> Vec<(String, String)> {
        all.iter().map(|f| (f.0.into(), f.1.into())).collect()
    };

    let first = say(&b, &bob, "Dan is ill", open.clone());
    say(&b, &olga, "Dan is ill", private.clone());
    say(&b, &olga, "Dan leaves in May", private.clone());
    // Any other save reads the page again.
    let mut answers = vec![first.clone()];
    for fact in ["Dan leaves in April", "dan leaves in MAY!"] {
        answers.push(say(&b, &bob, fact, open.clone()));
    }
    for a in &mut answers {
        assert!(a["id"].is_string(), "{a}");
        for own in ["id", "page_revision", "request_id", "status_text"] {
            a[own] = Value::Null;
        }
    }
    assert!(answers.windows(2).all(|w| w[0] == w[1]), "{answers:?}");
    let his = [
        ("world", "Dan is ill"),
        ("world", "Dan leaves in April"),
        ("world", "dan leaves in MAY!"),
    ];
    let hers = [("private", "Dan is ill"), ("private", "Dan leaves in May")];
    for made_again in [false, true] {
        if made_again {
            b.commit("team");
            b.rebuilt();
        }
        assert_eq!(reads(&b, &bob), is(&his));
        assert_eq!(reads(&b, &olga), is(&[&hers[..], &his[..]].concat()));
    }

    // Each is forgotten for itself.
    let id = |b: &Test, word: &str, readers: &str| {
        let now = b.brain().engine().store.snapshot().unwrap();
        let found = (1..60).find_map(|n| {
            let f = now.read_fact(&olga.caller, n).unwrap()?;
            (f.text == word && f.visibility == readers)
                .then(|| fact_id(&b.brain().engine().store, n, &f))
        });
        found.unwrap()
    };
    let gone = id(&b, "Dan is ill", "world");
    b.ok(
        &olga,
        "forget",
        json!({ "fact_id": gone, "request_id": "f1" }),
    );
    assert_eq!(reads(&b, &bob), is(&his[1..]));
    assert_eq!(reads(&b, &olga), is(&[&hers[..], &his[1..]].concat()));
    let gone = id(&b, "Dan leaves in May", "private");
    b.ok(
        &olga,
        "forget",
        json!({ "fact_id": gone, "request_id": "f2" }),
    );
    assert_eq!(reads(&b, &bob), is(&his[1..]));
    assert_eq!(reads(&b, &olga), is(&[&hers[..1], &his[1..]].concat()));
}

/// An open page can have a private row that somebody typed. Whoever else says the same there has his own row, and is told nothing.
#[test]
fn a_private_row_on_the_page_takes_no_fact_from_others() {
    let mut b = Test::new("typed-row");
    let (olga, bob) = (member("olga", "team"), member("bob", "team"));
    b.write(
        "team",
        "p",
        &table(&[
            (1, "Dan leaves in May", "private"),
            (2, "likes tea", "world"),
        ]),
    );
    let page = |b: &Test, who: &Who| {
        let now = b.brain().engine().store.snapshot().unwrap();
        let p = now.unchecked().page_at("team", "p").unwrap().unwrap();
        let facts = now.read_facts(&who.caller, p, 9).unwrap().items;
        let text = now.read_body(&who.caller, p).unwrap().unwrap().truth;
        (
            facts.len(),
            text.matches("Dan leaves in May").count(),
            text.matches("| private |").count(),
        )
    };
    assert_eq!([&olga, &bob].map(|w| page(&b, w)), [(2, 1, 1), (1, 0, 0)]);
    let p = json!({ "entity": "p", "share": true });
    let a = b.ok(&bob, "remember", fact("Dan leaves in May", "r1", p));
    assert!(a["id"].is_string(), "{a}");
    for made_again in [false, true] {
        if made_again {
            b.commit("team");
            b.rebuilt();
        }
        assert_eq!([&olga, &bob].map(|w| page(&b, w)), [(3, 2, 1), (2, 1, 0)]);
    }
}

/// In a source of somebody else private means private for him. Whoever keeps the brain can put something there, and is told who reads it.
#[test]
fn the_terminal_says_whom_a_private_save_is_for() {
    let b = Test::new("for-others");
    b.write(
        "team",
        "vault",
        "---\nvisibility: private\n---\nThe code is 4711.\n",
    );
    let told = |a: &Value| -> Option<String> {
        let all = a["notices"].as_array()?;
        let one = all.iter().find(|n| n["code"] == "private_for_others")?;
        Some(one["why"].as_str()?.into())
    };
    let page = "---\nvisibility: private\n---\nHello.\n";
    let mut asked = 0;
    let mut save = |who: &Who, name: &str, to: &str, p: Value| {
        asked += 1;
        let more = json!({ "source_id": to, "request_id": format!("r{asked}") });
        told(&b.ok(who, name, with(&p, more)))
    };
    let own = json!({ "fact": "Is ill", "entity": "people/dan", "provenance": "a talk", "visibility": "private" });
    for (to, is_for) in [("team", None), ("alice", Some("alice"))] {
        let page = json!({ "slug": "safe", "content": page });
        for (name, p) in [("put_page", page), ("remember", own.clone())] {
            let said = save(&local(), name, to, p);
            assert_eq!(said.is_some(), is_for.is_some(), "{name} {to}");
            assert!(said.is_none_or(|s| s.contains("is for alice,")));
        }
    }
    let open = json!({ "slug": "open", "content": "Hello.\n" });
    assert_eq!(save(&local(), "put_page", "alice", open), None);
    assert_eq!(
        save(&member("alice", "alice"), "remember", "alice", own),
        None
    );

    let go = json!({ "slug": "vault", "source_id": "team", "to": "alice" });
    let seen = b.ok(&local(), "move_page", with(&go, json!({ "preview": true })));
    let how = json!({ "expected_revision": seen["was"]["revision"], "request_id": "m1" });
    let done = b.ok(&local(), "move_page", with(&go, how));
    assert!(
        told(&seen).is_some() && told(&seen) == told(&done),
        "{seen}"
    );
}

/// A private row is opened by hand, and another one with the same words is still there, as history or about somebody else. It stays private.
#[test]
fn a_private_row_that_is_opened_by_hand_stays_private_next_to_others_of_its_words() {
    for (n, other) in ["~~Dan is ill~~", "Dan is ill"].into_iter().enumerate() {
        let mut b = Test::new(&format!("opened-{n}"));
        let whom = if n == 0 { "people/dan" } else { "people/eve" };
        let page = |readers: &str| {
            let rows = table(&[(1, other, "private"), (2, "Dan is ill", readers)]);
            let with = |l: &str, whom: &str| format!("{l} {whom} |");
            let lines = rows.lines().map(|l| match l {
                l if l.starts_with("| # ") => with(l, "entity"),
                l if l.starts_with("|--") => format!("{l}---|"),
                l if l.starts_with("| 1 ") => with(l, whom),
                l if l.starts_with("| 2 ") => with(l, "people/dan"),
                l => l.into(),
            });
            lines.collect::<Vec<_>>().join("\n") + "\n"
        };
        b.write("team", "memory/unattributed", &page("private"));
        b.write("team", "memory/unattributed", &page("world"));
        for made_again in [false, true] {
            if made_again {
                b.rebuilt();
            }
            let now = b.brain().engine().store.snapshot().unwrap();
            let p = now.unchecked().page_at("team", "memory/unattributed");
            let p = p.unwrap().unwrap();
            let bob = member("bob", "team").caller;
            let seen = now.read_body(&bob, p).unwrap().unwrap().truth;
            assert!(!seen.contains("Dan is ill"), "{seen}");
            assert_eq!(now.read_facts(&bob, p, 9).unwrap().items.len(), 0);
        }
    }
}

/// A private row is taken out by hand, or is marked private next to a new open one. The rows that stay are who they were, by their numbers.
#[test]
fn a_row_keeps_its_fact_when_another_one_with_its_words_goes() {
    const SAID: &str = "Dan leaves in May";
    let mut b = Test::new("one-goes");
    let bob = member("bob", "team").caller;
    let page = |b: &Test| {
        let now = b.brain().engine().store.snapshot().unwrap();
        let p = now.unchecked().page_at("team", "p").unwrap().unwrap();
        let facts = now.read_facts(&bob, p, 9).unwrap().items;
        let text = now.read_body(&bob, p).unwrap().unwrap().truth;
        let all: Vec<_> = facts.iter().map(|f| f.0).collect();
        (all, text.matches(SAID).count())
    };
    let old = format!("~~{SAID}~~");
    let (first, other) = ((1, &*old, "private"), (2, SAID, "private"));
    let his = (3, SAID, "world");
    b.write("team", "p", &table(&[first, other, his]));
    let had = page(&b);
    assert_eq!((had.0.len(), had.1), (1, 1));
    for rows in [&[other, his][..], &[his]] {
        b.write("team", "p", &table(rows));
        assert_eq!(page(&b), had);
    }
    // Her number is used again, for something that is there twice.
    let (tea, again) = ((1, "Likes tea", "world"), (2, "Likes tea", "world"));
    for hers in [other, again] {
        b.write("team", "p", &table(&[tea, hers, his]));
        assert_eq!((page(&b).0.len(), page(&b).1), (2, 1));
    }
    b.rebuilt();
    assert_eq!(page(&b).1, 1);

    // The one that was open is private now, and older texts don't show it either.
    b.write(
        "team",
        "p",
        &table(&[(3, SAID, "private"), (4, SAID, "world")]),
    );
    let now = b.brain().engine().store.snapshot().unwrap();
    let p = now.unchecked().page_at("team", "p").unwrap().unwrap();
    assert_eq!(now.read_facts(&bob, p, 9).unwrap().items.len(), 1);
    let before = now.read_versions(&bob, p).unwrap();
    assert!(
        !before.is_empty() && !format!("{before:?}").contains(SAID),
        "{before:?}"
    );
}

/// A private row is opened by hand where somebody says the same for everybody, or where the same private one is there twice. What else is in it stays hidden.
#[test]
fn a_private_row_opened_by_hand_shows_nothing_next_to_an_open_one() {
    const HIDDEN: &str = "fired for cause";
    let bob = member("bob", "team").caller;
    let all = [
        ("world", "hr", 2),
        ("world", "chat", 2),
        ("private", "chat", 2),
        ("world", "chat", 3),
        // It had other marks, too.
        ("world", "chat", 4),
        // Another one says it before both, still or until then.
        ("world", "hr", 5),
        ("world", "chat", 5),
        ("world", "chat", 6),
    ];
    for (n, (other, from, number)) in all.into_iter().enumerate() {
        let mut b = Test::new(&format!("opened-next-{n}"));
        let page = |number: u64, readers: &str, more: &str| {
            let said = "Dan leaves in May";
            let had = readers == "private";
            let hers = [said, "Dan leaves, in May!"][usize::from(number >= 4 && had)];
            let rows = [(7, said, "world"), (1, said, other), (2, hers, readers)];
            let has_first = number == 5 || number == 6 && had;
            let rows = table(&rows[usize::from(!has_first)..]);
            let rows = rows.replacen(
                "| chat |",
                if has_first { "| mail |" } else { "| chat |" },
                1,
            );
            let (first, second) = rows.split_once("| 2 |").unwrap();
            let hers = second.replacen("| chat |  |", &format!("| {from} | {HIDDEN} |"), 1);
            format!("{first}| {number} |{hers}{more}\n")
        };
        b.write(
            "team",
            "p",
            &page(number, "private", "").replace(&format!("| {number} |"), "| 2 |"),
        );
        for more in ["", "Another line.", "made again"] {
            if more == "made again" {
                b.rebuilt();
            } else {
                b.write("team", "p", &page(number, "world", more));
            }
            let now = b.brain().engine().store.snapshot().unwrap();
            let p = now.unchecked().page_at("team", "p").unwrap().unwrap();
            let text = now.read_body(&bob, p).unwrap().unwrap().truth;
            let before = now.read_versions(&bob, p).unwrap();
            let seen = format!("{text}{before:?}");
            assert!(!seen.contains(HIDDEN), "{other} {from} {more}: {seen}");
        }
    }
}

/// The same words about somebody else, twice, have nothing to do with a private row that goes.
#[test]
fn a_private_row_that_goes_closes_nobody_elses() {
    let b = Test::new("goes-alone");
    let page = |hers: bool| {
        let rows = [
            (1, "Likes tea", "world"),
            (2, "Likes tea", "world"),
            (3, "Likes tea", "private"),
            (5, "Likes tea", "world"),
        ];
        let rows = table(&rows[..]);
        let lines = rows.lines().filter(|l| hers || !l.starts_with("| 3 "));
        let lines = lines.map(|l| match l.get(..4) {
            Some("| # ") => format!("{l} entity |"),
            Some("|--|") => format!("{l}--|"),
            Some("| 1 " | "| 2 ") => format!("{l} people/alice |"),
            Some("| 3 ") => format!("{l} people/bob |"),
            Some("| 5 ") => l.replace("| chat |", "| mail |") + " people/bob |",
            _ => l.into(),
        });
        lines.collect::<Vec<_>>().join("\n") + "\n"
    };
    let bob = member("bob", "team").caller;
    for hers in [true, false] {
        b.write("team", "memory/unattributed", &page(hers));
        let now = b.brain().engine().store.snapshot().unwrap();
        let p = now.unchecked().page_at("team", "memory/unattributed");
        let text = now
            .read_body(&bob, p.unwrap().unwrap())
            .unwrap()
            .unwrap()
            .truth;
        assert_eq!(text.matches("Likes tea").count(), 3, "{text}");
        let all = (1..60).filter(|n| now.read_fact(&bob, *n).unwrap().is_some());
        assert_eq!(all.count(), 2);
    }
}
