//! Who saves is checked before anything is written: after a refusal, every file on the disk is as it was.

mod common;

use common::{Test, local, member, new_page, with};
use gbrain_save::commands::Who;
use serde_json::{Value, json};

#[test]
fn whoever_may_not_save_changes_no_file() {
    let b = Test::new("nobody");
    let alice = member("alice", "alice");
    b.write("alice", "p", "a page\n");
    b.write("alice", "gone", "text\n");
    b.ok(
        &alice,
        "delete_page",
        json!({ "slug": "gone", "source_id": "alice", "force": true, "request_id": "a1" }),
    );
    let tea = json!({ "fact": "likes tea", "provenance": "chat", "entity": "p", "source_id": "alice", "request_id": "a2" });
    let id = b.ok(&alice, "remember", tea.clone())["id"].clone();
    // Git has another version, and somebody has to merge the two.
    b.commit("alice");
    let edit = json!({ "slug": "p", "source_id": "alice", "expected_revision": b.revision("alice", "p"), "edits": [{ "old_text": "a page", "new_text": "hers" }], "request_id": "a3" });
    b.ok(&alice, "edit_page", edit);
    let git = b.in_git("alice", "p").unwrap();
    b.by_hand("alice", "p", &git.replace("a page", "by hand"));
    b.commit("alice");
    let held = b.brain().held("alice")[0].id.clone();

    b.disable("carol");
    let read_only = Who {
        read_only: true,
        ..alice.clone()
    };
    let others = [
        ("another member", member("bob", "team")),
        ("a member with her key's source", member("bob", "alice")),
        ("one who was disabled", member("carol", "alice")),
        ("a stranger", member("mallory", "alice")),
        ("a key that only reads", read_only),
        ("nobody", Who::default()),
    ];
    let asks: [(&str, Value); 9] = [
        (
            "put_page",
            with(
                &new_page("new", "x\n", "r"),
                json!({ "source_id": "alice" }),
            ),
        ),
        (
            "put_page",
            with(
                &new_page("p", "x\n", "r"),
                json!({ "source_id": "alice", "force": true }),
            ),
        ),
        (
            "edit_page",
            json!({ "slug": "p", "source_id": "alice", "expected_revision": b.revision("alice", "p"), "edits": [{ "old_text": "by hand", "new_text": "x" }], "request_id": "r" }),
        ),
        (
            "delete_page",
            json!({ "slug": "p", "source_id": "alice", "force": true, "request_id": "r" }),
        ),
        (
            "delete_page",
            json!({ "slug": "p", "source_id": "alice", "force": true, "purge": true, "request_id": "r" }),
        ),
        (
            "restore_page",
            json!({ "slug": "gone", "source_id": "alice", "request_id": "r" }),
        ),
        (
            "remember",
            with(&tea, json!({ "fact": "x", "request_id": "r" })),
        ),
        ("forget", json!({ "fact_id": id, "request_id": "r" })),
        ("cancel_write_request", json!({ "request_id": held })),
    ];
    let before = b.on_disk();
    for (name, who) in &others {
        for (what, params) in &asks {
            let said = b.code(who, what, params.clone());
            assert!(!said.starts_with("saved"), "{name} {what}: {said}");
            assert!(b.on_disk() == before, "{name} {what} wrote something");
        }
    }
    // Hers do it.
    for n in [2, 5, 6, 7, 8, 0, 3] {
        let (what, params) = &asks[n];
        let mut params = with(params, json!({ "request_id": format!("hers {n}") }));
        if *what == "cancel_write_request" {
            params["request_id"] = held.clone().into();
        }
        b.ok(&alice, what, params);
    }
}

/// He may save when the command looks, and no longer when it writes.
#[test]
fn whoever_loses_his_access_while_he_saves_changes_no_file() {
    let b = Test::new("lost");
    b.write("team", "people/dora", "# Dora\n");
    let after = std::rc::Rc::new(std::cell::RefCell::new(None));
    let seen = after.clone();
    b.first.replace(Some(Box::new(move |b: &Test| {
        b.disable("bob");
        seen.replace(Some(b.on_disk()));
    })));
    let say = json!({ "fact": "likes tea", "provenance": "chat", "entity": "Dora", "source_id": "team", "request_id": "r" });
    assert_eq!(
        b.code(&member("bob", "team"), "remember", say.clone()),
        "permission_denied"
    );
    assert!(after.take().is_some_and(|files| files == b.on_disk()));
    b.ok(&local(), "remember", say);
}

/// Its host has listed the sources that are open to all, and one of them is given to somebody before the save is written.
#[test]
fn an_agent_without_a_name_saves_in_no_source_that_got_an_owner_meanwhile() {
    let b = Test::new("given");
    b.write("team", "people/dora", "# Dora\n");
    let agent = Who {
        caller: gbrain_records::access::Caller {
            sources: Some(["team".into()].into()),
            ..Default::default()
        },
        source: Some("team".into()),
        now: common::NOW,
        ..Who::default()
    };
    let say = |request: &str| json!({ "fact": request, "provenance": "chat", "entity": "Dora", "request_id": request });
    b.ok(&agent, "remember", say("r0"));
    let after = std::rc::Rc::new(std::cell::RefCell::new(None));
    let seen = after.clone();
    b.first.replace(Some(Box::new(move |b: &Test| {
        b.source("team", &["alice"], false);
        seen.replace(Some(b.on_disk()));
    })));
    assert_eq!(b.code(&agent, "remember", say("r1")), "permission_denied");
    assert!(after.take().is_some_and(|files| files == b.on_disk()));
    assert_eq!(b.code(&agent, "remember", say("r2")), "permission_denied");
}
