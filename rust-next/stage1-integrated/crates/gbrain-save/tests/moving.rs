//! A page goes to another source with everything that belongs to it, only from the brain's own machine, and never opens by going.

mod common;

use common::{Test, local, member, with};
use gbrain_records::rows::{Change, Source};
use gbrain_save::commands::Who;
use serde_json::{Value, json};

const PLAN: &str = "---\ntitle: The plan\n---\nAsk [[people/zed]] first.\n";
const PRIVATE: &str = "---\nvisibility: private\ntitle: The plan\n---\nAsk [[people/zed]] first.\n";

fn go(from: &str, to: &str, more: Value) -> Value {
    with(
        &json!({ "slug": "notes/plan", "source_id": from, "to": to }),
        more,
    )
}
/// Looks first, and moves what it saw.
fn moved(b: &Test, from: &str, to: &str, open: bool, request: &str) -> Value {
    let seen = b.ok(
        &local(),
        "move_page",
        go(from, to, json!({ "open": open, "preview": true })),
    );
    let revision = &seen["was"]["revision"];
    let done = b.ok(
        &local(),
        "move_page",
        go(
            from,
            to,
            json!({ "open": open, "expected_revision": revision, "request_id": request }),
        ),
    );
    for same in ["path", "revision", "visibility", "marks_private", "was"] {
        assert_eq!(seen[same], done[same], "{same}");
    }
    done
}
fn number(b: &Test, source: &str) -> Option<u64> {
    let now = b.brain().engine().store.snapshot().unwrap();
    now.unchecked().page_at(source, "notes/plan").unwrap()
}
fn all_bobs(b: &Test) {
    b.set(&Change::PutSource(Source {
        id: "bob".into(),
        private_to: "bob".into(),
        ..Source::default()
    }));
}

#[test]
fn a_preview_changes_nothing_and_the_move_does_what_it_said() {
    let mut b = Test::new("moving");
    all_bobs(&b);
    b.write("team", "people/zed", "Zed has [[notes/plan]].\n");
    b.write("team", "notes/plan", PLAN);
    let id = number(&b, "team").unwrap();
    let before = b.on_disk();
    let seen = b.ok(
        &local(),
        "move_page",
        go("team", "bob", json!({ "preview": true })),
    );
    assert!(before == b.on_disk());
    assert_eq!(
        (&seen["status"], &seen["marks_private"], &seen["path"]),
        (&json!("preview"), &json!(false), &json!("notes/plan.md"))
    );
    let done = moved(&b, "team", "bob", false, "r1");
    assert_eq!(
        (&done["status"], &done["state"], &done["visibility"]),
        (&json!("moved"), &json!("committed"), &json!("private"))
    );
    b.commit("bob");
    b.commit("team");
    assert_eq!(b.in_git("bob", "notes/plan").as_deref(), Some(PLAN));
    assert_eq!(b.in_git("team", "notes/plan"), None);
    assert_eq!((number(&b, "bob"), number(&b, "team")), (Some(id), None));

    // The same request again tells the same, and moves nothing back or twice.
    let again =
        json!({ "open": false, "expected_revision": done["was"]["revision"], "request_id": "r1" });
    let again = b.ok(&local(), "move_page", go("team", "bob", again));
    assert_eq!(again["status"], "moved");

    // Bob alone reads it now. Whoever could before hears that there is none.
    let ask = json!({ "slug": "notes/plan" });
    assert_eq!(
        b.ok(&member("bob", "team"), "get_page", ask.clone())["source_id"],
        "bob"
    );
    assert_eq!(
        b.code(&member("carol", "team"), "get_page", ask.clone()),
        "page_not_found"
    );
    // What it said is in the new source also after a restart from Git.
    b.rebuilt();
    all_bobs(&b);
    assert_eq!(b.text("bob", "notes/plan").as_deref(), Some(PLAN));
    assert_eq!(number(&b, "team"), None);

    // The way back opens it only if he says so.
    let back = moved(&b, "bob", "team", true, "r2");
    assert_eq!(
        (&back["visibility"], &back["marks_private"]),
        (&json!("world"), &json!(false))
    );
    assert_eq!(b.text("team", "notes/plan").as_deref(), Some(PLAN));
    moved(&b, "team", "bob", false, "r3");
    let back = moved(&b, "bob", "team", false, "r4");
    assert_eq!(
        (&back["visibility"], &back["marks_private"]),
        (&json!("private"), &json!(true))
    );
    assert_eq!(
        b.code(&member("carol", "team"), "get_page", ask),
        "page_not_found"
    );
}

#[test]
fn a_private_page_stays_private_also_with_open() {
    let b = Test::new("moving-private");
    all_bobs(&b);
    b.write("team", "notes/plan", PRIVATE);
    let carol = member("carol", "team");
    let ask = json!({ "slug": "notes/plan" });
    for (n, (from, to)) in [("team", "bob"), ("bob", "alice"), ("alice", "team")]
        .into_iter()
        .enumerate()
    {
        let done = moved(&b, from, to, true, &format!("r{n}"));
        assert_eq!(
            (&done["visibility"], &done["marks_private"]),
            (&json!("private"), &json!(false))
        );
        assert_eq!(b.text(to, "notes/plan").as_deref(), Some(PRIVATE));
        assert_eq!(b.code(&carol, "get_page", ask.clone()), "page_not_found");
        b.commit(to);
        b.commit(from);
    }
    assert_eq!(b.in_git("team", "notes/plan"), None);
}

#[test]
fn a_page_whose_mark_was_taken_out_by_hand_gets_it_back_as_it_goes() {
    let b = Test::new("moving-lost");
    all_bobs(&b);
    b.write("team", "notes/plan", PRIVATE);
    b.write("team", "notes/plan", PLAN);
    let seen = b.ok(
        &local(),
        "get_page",
        json!({ "slug": "notes/plan", "source_id": "team" }),
    );
    assert_eq!(seen["visibility"], "private");
    let done = moved(&b, "team", "bob", true, "r1");
    assert_eq!(done["marks_private"], true);
    assert_eq!(b.text("bob", "notes/plan").as_deref(), Some(PRIVATE));
    // Otherwise the way back would open it.
    moved(&b, "bob", "team", true, "r2");
    let ask = json!({ "slug": "notes/plan" });
    assert_eq!(
        b.code(&member("carol", "team"), "get_page", ask),
        "page_not_found"
    );
}

#[test]
fn what_cannot_move_stays_where_it_is() {
    let b = Test::new("moving-no");
    b.write("team", "notes/plan", PLAN);
    b.write("alice", "notes/plan", "another\n");
    let revision = b.revision("team", "notes/plan");
    let now = json!({ "expected_revision": revision, "request_id": "r1" });
    let code = |who: &Who, p: Value| b.code(who, "move_page", p);
    for who in [&member("bob", "team"), &member("olga", "team")] {
        assert_eq!(
            code(who, go("team", "bob", now.clone())),
            "permission_denied"
        );
        assert_eq!(
            code(who, go("team", "bob", json!({ "preview": true }))),
            "permission_denied"
        );
    }
    for (p, why) in [
        (go("team", "alice", now.clone()), "page_identity_changed"),
        (go("team", "team", now.clone()), "invalid_params"),
        (go("team", "nowhere", now.clone()), "unknown_source"),
        (go("nowhere", "team", now.clone()), "unknown_source"),
        (go("bob", "alice", now.clone()), "already_moved"),
        (
            with(&go("team", "bob", now), json!({ "slug": "notes/none" })),
            "page_not_found",
        ),
        (
            go("team", "bob", json!({ "request_id": "r1" })),
            "invalid_params",
        ),
        (
            go(
                "team",
                "bob",
                json!({ "request_id": "r1", "expected_revision": "0".repeat(64) }),
            ),
            "revision_conflict",
        ),
    ] {
        assert_eq!(code(&local(), p.clone()), why, "{p}");
    }
    assert_eq!(b.text("team", "notes/plan").as_deref(), Some(PLAN));
    assert_eq!(b.text("bob", "notes/plan"), None);
}

#[test]
fn a_move_that_git_did_not_take_shows_a_private_page_to_nobody_else() {
    for unmarked in [false, true] {
        let b = Test::new(&format!("moving-held-{unmarked}"));
        all_bobs(&b);
        b.write("team", "notes/plan", PRIVATE);
        if unmarked {
            b.write("team", "notes/plan", PLAN);
        }
        b.by_hand("bob", "notes/plan", "another\n");
        moved(&b, "team", "bob", false, "r1");
        b.commit("bob");
        assert!(!b.brain().held("bob").is_empty());
        b.commit("team");
        let carol = member("carol", "team");
        let hears = || {
            let all = b.ok(&carol, "list_write_conflicts", json!({}));
            assert_eq!(all["conflicts"], json!([]), "{unmarked}");
        };
        hears();
        b.git("team", &["rm", "-q", "--ignore-unmatch", "notes/plan.md"]);
        b.git("team", &["commit", "-q", "--allow-empty", "-m", "gone"]);
        b.commit("team");
        hears();
        // Another page has its name now, and everybody reads that one.
        b.by_hand("team", "notes/plan", "the canteen's plan\n");
        b.commit("team");
        let all = b.ok(&carol, "list_write_conflicts", json!({})).to_string();
        assert!(!all.contains("zed"), "{all}");
    }
}
