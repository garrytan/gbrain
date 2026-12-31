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

/// What carol gets if she asks for a page of the team that isn't there any more, and then wants it back.
fn hears(b: &Test, slug: &str) -> [String; 2] {
    let carol = member("carol", "team");
    let ask = json!({ "slug": slug, "source_id": "team" });
    let deleted = with(&ask, json!({ "include_deleted": true }));
    let back = with(&ask, json!({ "request_id": format!("back-{slug}") }));
    [
        b.code(&carol, "get_page", deleted),
        b.code(&carol, "restore_page", back),
    ]
}
const NOTHING: [&str; 2] = ["page_not_found", "page_not_found"];
fn is_back([read, back]: [String; 2], what: &str) {
    assert!(read.contains(what), "{read}");
    assert!(back.contains("restored"), "{back}");
}
fn delete(b: &Test, source: &str, slug: &str, purge: bool, request: &str) {
    let page = json!({ "slug": slug, "source_id": source, "force": true });
    let how = json!({ "purge": purge, "request_id": request });
    b.ok(&local(), "delete_page", with(&page, how));
}

#[test]
fn a_page_that_went_to_another_source_is_no_deleted_one_in_the_old() {
    let mut b = Test::new("moving-went");
    all_bobs(&b);
    // Somebody called it otherwise before, by hand.
    b.write("team", "notes/idea", PLAN);
    b.git("team", &["mv", "notes/idea.md", "notes/plan.md"]);
    b.git("team", &["commit", "-q", "-m", "a better name"]);
    b.commit("team");
    moved(&b, "team", "bob", false, "r1");
    for step in ["it waits", "in Git", "made again"] {
        match step {
            "in Git" => {
                b.commit("bob");
                b.commit("team");
                assert_eq!(b.in_git("team", "notes/plan"), None);
            }
            "made again" => {
                b.rebuilt();
                all_bobs(&b);
            }
            _ => {}
        }
        for slug in ["notes/plan", "notes/idea"] {
            assert_eq!(hears(&b, slug), NOTHING, "{step}: {slug}");
        }
        assert_eq!(b.text("bob", "notes/plan").as_deref(), Some(PLAN));
    }

    // Once it's back and deleted here, it's a deleted page like any other.
    moved(&b, "bob", "team", true, "r2");
    delete(&b, "team", "notes/plan", false, "r3");
    b.commit("team");
    b.commit("bob");
    is_back(hears(&b, "notes/plan"), "first");
}

/// It stays out of the new source's commits, so without a newer backup only the old one's history still has it.
#[test]
fn a_moved_page_that_no_source_has_any_more_can_be_restored_where_it_was() {
    let mut b = Test::new("moving-lost");
    all_bobs(&b);
    b.write("bob", "notes/plan", PLAN);
    moved(&b, "bob", "team", false, "r1");
    b.commit("team");
    b.commit("bob");
    let ask = json!({ "slug": "notes/plan", "source_id": "bob", "request_id": "back" });
    assert_eq!(b.code(&local(), "restore_page", ask.clone()), NOTHING[1]);
    b.lost();
    all_bobs(&b);
    assert_eq!(b.text("team", "notes/plan"), None);
    assert_eq!(
        b.code(&member("carol", "bob"), "restore_page", ask.clone()),
        "permission_denied"
    );
    b.ok(&local(), "restore_page", ask);
    assert_eq!(b.text("bob", "notes/plan").as_deref(), Some(PLAN));
}

#[test]
fn a_page_that_moved_and_was_purged_is_nowhere_and_a_new_one_of_its_name_stays() {
    let b = Test::new("moving-purged");
    b.write("team", "notes/plan", PLAN);
    moved(&b, "team", "alice", false, "r1");
    b.commit("alice");
    b.commit("team");
    delete(&b, "alice", "notes/plan", true, "r2");
    assert_eq!(hears(&b, "notes/plan"), NOTHING);

    b.write("team", "notes/plan", "Soup on Monday.\n");
    let ask = json!({ "slug": "notes/plan", "include_deleted": true });
    let carol = member("carol", "team");
    assert_eq!(
        b.ok(&carol, "get_page", ask)["compiled_truth"],
        "Soup on Monday.\n"
    );
    delete(&b, "team", "notes/plan", false, "r3");
    b.commit("team");
    is_back(hears(&b, "notes/plan"), "Soup");
}

#[test]
fn whoever_moved_a_page_can_still_purge_what_its_old_source_has_of_it() {
    let b = Test::new("moving-left");
    b.write("team", "notes/plan", PLAN);
    moved(&b, "team", "alice", false, "r1");
    b.commit("alice");
    b.commit("team");
    delete(&b, "team", "notes/plan", true, "r2");
    assert_eq!(b.text("alice", "notes/plan").as_deref(), Some(PLAN));
    // Then nobody brings it back by hand either.
    b.write("team", "notes/plan", PLAN);
    assert_eq!(number(&b, "team"), None);
}

#[test]
fn a_page_that_was_deleted_in_the_commit_of_a_move_can_be_restored() {
    let b = Test::new("moving-together");
    b.write("team", "notes/plan", PLAN);
    b.write("team", "notes/soup", "Soup on Monday.\n");
    delete(&b, "team", "notes/soup", false, "r1");
    moved(&b, "team", "alice", false, "r2");
    b.commit("alice");
    b.commit("team");
    let commit = b.git("team", &["show", "--format=%B", "--name-status", "main"]);
    for part in [":out ", "D\tnotes/plan.md", "D\tnotes/soup.md"] {
        assert!(commit.contains(part), "{commit}");
    }
    assert_eq!(hears(&b, "notes/plan"), NOTHING);
    is_back(hears(&b, "notes/soup"), "Soup");
}

#[test]
fn a_source_that_is_all_the_owners_gives_no_page_and_takes_none() {
    let b = Test::new("moving-owners");
    b.write("bob", "notes/plan", PLAN);
    b.set(&Change::PutSource(Source {
        id: "bob".into(),
        owner_only: true,
        all_private: true,
        ..Source::default()
    }));
    let now = json!({ "expected_revision": b.revision("bob", "notes/plan"), "request_id": "r1" });
    for more in [json!({ "preview": true }), now] {
        for (from, to) in [("bob", "team"), ("alice", "bob")] {
            let code = b.code(&local(), "move_page", go(from, to, more.clone()));
            assert_eq!(code, "invalid_params", "{from} {to} {more}");
        }
    }
    assert_eq!(b.text("bob", "notes/plan").as_deref(), Some(PLAN));
    assert_eq!(b.text("team", "notes/plan"), None);
}

/// Nobody else reads a source that is private or only the brain owner's, so nothing in it has to say that it's private.
#[test]
fn what_only_one_person_read_is_marked_private_when_it_goes_where_others_read() {
    for private_to in ["", "owner"] {
        let b = Test::new("moving-closed");
        b.write("bob", "notes/plan", PLAN);
        b.set(&Change::PutSource(Source {
            id: "bob".into(),
            owner_only: true,
            private_to: private_to.into(),
            ..Source::default()
        }));
        b.set(&Change::PutSource(Source {
            id: "alice".into(),
            owner_only: true,
            ..Source::default()
        }));
        // The same person reads both.
        assert_eq!(
            moved(&b, "bob", "alice", false, "r1")["marks_private"],
            false
        );
        assert_eq!(b.text("alice", "notes/plan").as_deref(), Some(PLAN));
        assert_eq!(
            moved(&b, "alice", "team", false, "r2")["marks_private"],
            true
        );
        assert_eq!(b.text("team", "notes/plan").as_deref(), Some(PRIVATE));
        let carol = member("carol", "team");
        assert_eq!(
            b.code(&carol, "get_page", json!({ "slug": "notes/plan" })),
            "page_not_found"
        );
    }
}

/// What it was made from isn't there, so nothing else would close it.
#[test]
fn a_page_that_is_closed_with_another_is_marked_private_when_it_goes_without_it() {
    for open in [false, true] {
        let mut b = Test::new("moving-made-from");
        b.write("team", "notes/talk", "---\nvisibility: private\n---\nA secret.\n");
        b.write("team", "notes/plan", "---\nderived_from: notes/talk\n---\nMade from it.\n");
        let carol = member("carol", "team");
        let ask = json!({ "slug": "notes/plan", "source_id": "alice" });
        let done = moved(&b, "team", "alice", open, "r1");
        assert_eq!((&done["visibility"], &done["marks_private"]), (&json!("private"), &json!(true)));
        assert!(b.text("alice", "notes/plan").unwrap().contains("visibility: private"));
        moved(&b, "alice", "team", open, "r2");
        // Only the page's own mark closes it now.
        b.write("team", "notes/talk", "---\nvisibility: world\n---\nTold.\n");
        let ask = with(&ask, json!({ "source_id": "team" }));
        assert_eq!(b.code(&carol, "get_page", ask.clone()), "page_not_found");
        b.commit("alice");
        b.commit("team");
        b.rebuilt();
        assert_eq!(b.code(&carol, "get_page", ask), "page_not_found");
    }
}

/// Git has its file without a mark, and nothing there says that it was closed.
#[test]
fn what_was_made_from_a_page_that_is_purged_or_moved_stays_closed_when_the_store_is_made_again() {
    for purge in [true, false] {
        let mut b = Test::new("moving-origin");
        b.write("team", "notes/plan", "---\nvisibility: private\n---\nA secret.\n");
        b.write("team", "notes/digest", "---\nderived_from: notes/plan\n---\nMade from it.\n");
        b.commit("team");
        assert!(b.in_git("team", "notes/digest").is_some());
        if purge {
            delete(&b, "team", "notes/plan", true, "r1");
        } else {
            moved(&b, "team", "alice", false, "r1");
        }
        let carol = member("carol", "team");
        let ask = json!({ "slug": "notes/digest", "source_id": "team" });
        assert_eq!(b.code(&carol, "get_page", ask.clone()), "page_not_found");
        b.commit("team");
        b.rebuilt();
        assert_eq!(b.code(&carol, "get_page", ask), "page_not_found", "{purge}");
    }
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
    let b = Test::new("moving-marked");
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
