//! What two readers found in the layers below the commands, seen from the commands.

mod common;

use common::{NOW, Test, by_agent, local, member, new_page, with};
use gbrain_save::page::revision;
use serde_json::{Value, json};

const HERS: &str = "---\nvisibility: private\n---\nher only copy\n";

fn waits(b: &Test, words: &str) -> bool {
    b.brain()
        .engine()
        .look(|all| format!("{all:?}"))
        .contains(words)
}

#[test]
fn a_page_that_was_deleted_before_it_was_purged_does_not_come_back() {
    let mut b = Test::new("purged");
    b.write("team", "secret", "# Top secret\n");
    b.ok(
        &local(),
        "delete_page",
        json!({ "slug": "secret", "force": true, "request_id": "d1" }),
    );
    b.commit("team");
    assert_eq!(
        b.ok(
            &local(),
            "delete_page",
            json!({ "slug": "secret", "purge": true, "force": true, "request_id": "p1" })
        )["status"],
        "purged"
    );
    b.commit("team");
    b.rebuilt();
    assert_eq!(
        b.code(
            &local(),
            "restore_page",
            json!({ "slug": "secret", "request_id": "r1" })
        ),
        "page_not_found"
    );
}

#[test]
fn a_purge_of_a_page_that_changed_meanwhile_is_refused() {
    let b = Test::new("purge-stale");
    b.write("team", "doc", "v1\n");
    let base = b.brain().file("team", "doc.md").unwrap().base;
    b.write("team", "doc", "v2\n");
    let save = gbrain_git::Save {
        id: "stale".into(),
        files: vec![gbrain_git::File {
            path: "doc.md".into(),
            bytes: None,
            base,
            from: None,
        }],
        who: gbrain_sources::itself(),
        with: String::new(),
        why: "purge v1".into(),
        at: NOW,
        settles: Vec::new(),
        asked: String::new(),
    };
    let why = b
        .brain()
        .purge("team", save, json!({}), &|_| Ok(()))
        .unwrap_err()
        .to_string();
    assert!(why.starts_with("changed_meanwhile"), "{why}");
}

#[test]
fn a_deleted_private_page_can_be_restored_after_somebody_wanted_its_name() {
    let mut b = Test::new("name");
    let (olga, bob) = (member("olga", "team"), member("bob", "team"));
    b.ok(&olga, "put_page", new_page("diary", HERS, "r1"));
    b.ok(
        &olga,
        "delete_page",
        json!({ "slug": "diary", "force": true, "request_id": "r2" }),
    );
    assert_eq!(
        b.code(&bob, "put_page", new_page("diary", "his\n", "r3")),
        "page_not_found"
    );
    b.commit("team");
    b.rebuilt();
    assert_eq!(
        b.ok(
            &olga,
            "get_page",
            json!({ "slug": "diary", "include_deleted": true })
        )["content"],
        by_agent(HERS)
    );
    assert_eq!(
        b.ok(
            &olga,
            "restore_page",
            json!({ "slug": "diary", "request_id": "r4" })
        )["visibility"],
        "private"
    );
}

#[test]
fn a_page_with_capitals_in_its_files_name_can_be_restored() {
    let b = Test::new("capitals");
    let bob = member("bob", "team");
    b.by_hand("team", "People/Alice", "# Alice\n");
    b.commit("team");
    b.ok(
        &bob,
        "delete_page",
        json!({ "slug": "people/alice", "force": true, "request_id": "d1" }),
    );
    b.commit("team");
    b.ok(
        &bob,
        "restore_page",
        json!({ "slug": "people/alice", "request_id": "r1" }),
    );
    assert_eq!(b.text("team", "People/Alice").unwrap(), "# Alice\n");
}

#[test]
fn a_persons_commit_while_the_page_was_private_is_not_lost() {
    let b = Test::new("opened");
    let olga = member("olga", "team");
    b.write("team", "p", "one\n");
    b.ok(
        &olga,
        "put_page",
        with(
            &new_page("p", "---\nvisibility: private\n---\none\nmine\n", "r1"),
            json!({ "force": true }),
        ),
    );
    b.commit("team");
    b.by_hand("team", "p", "one\na person's NEW line\n");
    b.commit("team");
    let open = with(
        &new_page("p", "---\nvisibility: world\n---\none\nmine\n", "r2"),
        json!({ "expected_revision": b.revision("team", "p") }),
    );
    b.ok(&olga, "put_page", open);
    b.commit("team");
    assert!(
        b.in_git("team", "p").unwrap().contains("NEW line") || !b.brain().held("team").is_empty()
    );
}

#[test]
fn a_commit_that_names_somebody_elses_save_does_not_end_it() {
    use sha2::{Digest, Sha256};
    let b = Test::new("named");
    b.write("team", "x", "x\n");
    b.write("alice", "x", "x\n");
    b.ok(
        &member("alice", "alice"),
        "put_page",
        new_page("diary", HERS, "save-1"),
    );
    let mut number = Sha256::new();
    for p in ["alice", "save-1"] {
        number.update((p.len() as u64).to_le_bytes());
        number.update(p);
    }
    let number: String = number
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    for source in ["team", "alice"] {
        b.git(
            source,
            &[
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                &format!("hello\n\nGbrain-Save: {} 00", &number[..32]),
            ],
        );
        b.commit(source);
        assert!(waits(&b, "her only copy"), "{source}");
    }
}

/// The file is in the checkout before the branch has it, and a person adds a line and commits both.
#[test]
fn a_save_that_a_person_committed_with_a_line_of_his_own_is_there_once() {
    let bob = member("bob", "team");
    for (n, start) in [
        "## A\n\na\n\n## B\n\nb\n",
        "## A\nx\n\na\n\n## B\n\nb\n",
        "## A\n\nx\n\ny\n\na\n\n## B\n",
    ]
    .into_iter()
    .enumerate()
    {
        for (m, by_hand) in ["## A\n", "## B\n", "NEW\n", "a\n"].into_iter().enumerate() {
            for mode in ["append", "prepend"] {
                let b = Test::new(&format!("once-{n}-{m}-{mode}"));
                b.write("team", "p", start);
                b.ok(&bob, "edit_page", json!({ "slug": "p", "expected_revision": revision(start), "section": { "heading": "A", "mode": mode, "content": "NEW" }, "request_id": "r1" }));
                b.by_hand(
                    "team",
                    "p",
                    &b.text("team", "p")
                        .unwrap()
                        .replacen(by_hand, &format!("{by_hand}HAND\n"), 1),
                );
                b.commit("team");
                let now = b.in_git("team", "p").unwrap();
                assert_eq!(
                    (now.matches("NEW").count(), now.matches("HAND").count()),
                    (1, 1),
                    "{mode} {by_hand:?}: {now}"
                );
            }
        }
    }
}

/// A forget whose page Git changed, and that is given up then.
#[test]
fn a_forget_that_was_given_up_says_the_same_after_a_rebuild() {
    let mut b = Test::new("given-up");
    let bob = member("bob", "team");
    let believed = |b: &Test| -> Vec<String> {
        let s = b.brain().engine().store.snapshot().unwrap();
        let page = s
            .unchecked()
            .page_at("team", "people/dora")
            .unwrap()
            .unwrap();
        let facts = s.unchecked().facts_of(page).unwrap();
        facts
            .into_iter()
            .filter_map(|f| s.read_fact(&local().caller, f).unwrap())
            .filter(|f| f.expired_at.is_empty())
            .map(|f| format!("{}: {}", f.subject, f.text))
            .collect()
    };
    b.write("team", "people/dora", "text\n");
    let tea: Value = json!({ "fact": "likes tea", "provenance": "chat", "entity": "people/dora", "source_id": "team", "request_id": "r1" });
    let id = b.ok(&bob, "remember", tea)["id"].clone();
    b.commit("team");
    let git = b.in_git("team", "people/dora").unwrap();
    b.ok(&bob, "forget", json!({ "fact_id": id, "request_id": "r2" }));
    b.by_hand(
        "team",
        "people/dora",
        &git.replace("| chat |", "| chat, May |"),
    );
    b.commit("team");
    let held = b.brain().held("team")[0].id.clone();
    b.ok(&bob, "cancel_write_request", json!({ "request_id": held }));
    b.commit("team");
    let before = believed(&b);
    b.rebuilt();
    assert_eq!(before, believed(&b));
}
