//! Folder rules and lists of readers, as a brain has them that moved here from shipped GBrain. Whatever they cover is the owner's alone.

mod common;

use common::{Test, local, member, new_page};
use gbrain_records::access::Caller;
use gbrain_records::rows::{Change, Source};
use gbrain_save::commands::Who;
use serde_json::{Value, json};

const PLAN: &str = "---\ntitle: The Plan\n---\nWe buy the harbor.\n";

fn ruled(name: &str, prefixes: &[&str]) -> Test {
    let b = Test::new(name);
    let rule = |p: &&str| {
        json!({ "source_id": "team", "rule_id": p, "prefix": p, "readable_by": ["carol"] })
            .to_string()
    };
    let rules: Vec<String> = prefixes.iter().map(rule).collect();
    b.set(&Change::PutSource(Source {
        id: "team".into(),
        kept: json!({ "postgres": "{}", "rows": { "access_rules": rules } }),
        ..Source::default()
    }));
    b
}
fn olga() -> Who {
    member("olga", "team")
}
/// The names of the pages that somebody's searches may use.
fn finds(b: &Test, id: &str) -> Vec<String> {
    let caller = Caller::member(id);
    let store = &b.brain().engine().store;
    let (now, all) = (store.snapshot().unwrap(), store.newest().readable(&caller));
    let page = |n: u32| now.read_page(&caller, n.into()).unwrap().unwrap().slug;
    let mut all: Vec<String> = all.iter().map(page).collect();
    all.sort();
    all
}
fn is_the_owners(b: &Test, slug: &str) {
    let ask = |who: &str| b.code(&member(who, "team"), "get_page", json!({ "slug": slug }));
    assert!(ask("olga").starts_with("saved: "), "{slug}");
    assert_eq!(ask("carol"), "page_not_found", "{slug}");
    assert!(finds(b, "olga").contains(&slug.to_owned()), "{slug}");
    assert!(!finds(b, "carol").contains(&slug.to_owned()), "{slug}");
}

#[test]
fn what_is_saved_under_a_folder_rule_is_the_owners_and_never_in_git() {
    let mut b = ruled("ruled-saves", &["deals/", "plan"]);
    for slug in ["deals/harbor", "deals/2026/harbor", "plan"] {
        let done = b.ok(&olga(), "put_page", new_page(slug, PLAN, slug));
        assert_eq!(done["visibility"], "private", "{slug}");
        assert_eq!(done["notices"][0]["code"], "visibility_kept", "{slug}");
        is_the_owners(&b, slug);
        assert!(
            b.text("team", slug)
                .unwrap()
                .contains("visibility: private\n")
        );
        let open = PLAN.replacen("---\n", "---\nvisibility: world\n", 1);
        let p = json!({ "slug": slug, "content": open, "force": true, "request_id": format!("open {slug}") });
        assert_eq!(b.code(&olga(), "put_page", p), "visibility_not_applied");
        let p =
            json!({ "slug": slug, "content": open, "request_id": format!("open first {slug}") });
        assert!(
            !b.code(&member("carol", "team"), "put_page", p)
                .starts_with("saved")
        );
        is_the_owners(&b, slug);
    }
    for slug in ["planning", "dealships/harbor", "deals"] {
        b.ok(
            &member("carol", "team"),
            "put_page",
            new_page(slug, PLAN, slug),
        );
        assert!(finds(&b, "carol").contains(&slug.to_owned()), "{slug}");
    }
    b.commit("team");
    assert_eq!(b.in_git("team", "deals/harbor"), None);
    assert!(b.in_git("team", "planning").is_some());

    let p = json!({ "slug": "deals/harbor", "expected_revision": b.revision("team", "deals/harbor"), "request_id": "goes" });
    b.ok(&olga(), "delete_page", p);
    b.ok(
        &olga(),
        "restore_page",
        json!({ "slug": "deals/harbor", "request_id": "back" }),
    );
    is_the_owners(&b, "deals/harbor");
    b.rebuilt();
    is_the_owners(&b, "deals/harbor");
    let p = new_page("deals/later", PLAN, "after the store was made again");
    b.ok(&olga(), "put_page", p);
    is_the_owners(&b, "deals/later");
}

#[test]
fn a_commit_opens_nothing_under_a_folder_rule() {
    let mut b = ruled("ruled-commits", &["deals/"]);
    b.write("team", "deals/bare", PLAN);
    b.write(
        "team",
        "deals/open",
        &PLAN.replacen("---\n", "---\nvisibility: world\n", 1),
    );
    b.write("team", "notes/goes", PLAN);
    assert_eq!(finds(&b, "carol"), ["notes/goes"]);
    b.git("team", &["mv", "notes/goes.md", "deals/came.md"]);
    b.git("team", &["commit", "-q", "-m", "into the folder"]);
    b.commit("team");
    let look = |b: &Test| {
        for slug in ["deals/bare", "deals/open", "deals/came"] {
            is_the_owners(b, slug);
        }
    };
    look(&b);
    b.rebuilt();
    look(&b);
    // It was private, so it doesn't open by leaving either.
    b.git("team", &["mv", "deals/bare.md", "notes/left.md"]);
    b.git("team", &["commit", "-q", "-m", "out of the folder"]);
    b.commit("team");
    is_the_owners(&b, "notes/left");
    let edit = |slug: &str| json!({ "slug": slug, "edits": [{ "old_text": "harbor", "new_text": "shed" }], "expected_revision": b.revision("team", slug), "request_id": slug });
    assert_eq!(
        b.code(&olga(), "edit_page", edit("deals/open")),
        "visibility_not_applied"
    );
    b.ok(&olga(), "edit_page", edit("deals/came"));
    is_the_owners(&b, "deals/came");
    b.commit("team");
    assert!(!b.git("team", &["log", "-p", "--all"]).contains("shed"));
}

#[test]
fn a_page_that_moves_under_a_folder_rule_is_closed_there() {
    let b = ruled("ruled-moves", &["deals/"]);
    b.write("team", "notes/open", PLAN);
    for (slug, open) in [("deals/a", false), ("deals/b", true)] {
        b.ok(
            &member("bob", "bob"),
            "put_page",
            new_page(slug, PLAN, slug),
        );
        b.commit("bob");
        let p = json!({ "slug": slug, "source_id": "bob", "to": "team", "open": open, "expected_revision": b.revision("bob", slug), "request_id": format!("go {slug}") });
        let done = b.ok(&local(), "move_page", p);
        assert_eq!(done["visibility"], "private", "{slug}");
        b.commit("team");
        b.commit("bob");
        is_the_owners(&b, slug);
        assert_eq!(b.in_git("team", slug), None);
    }
}

#[test]
fn a_page_that_was_deleted_under_a_folder_rule_is_shown_to_its_owner_only() {
    let mut b = ruled("ruled-deleted", &["deals/"]);
    let listed = PLAN.replacen("---\n", "---\nreadable_by: [carol]\n", 1);
    for (slug, text) in [
        ("deals/harbor", PLAN),
        ("notes/harbor", PLAN),
        ("notes/listed", &listed),
    ] {
        b.by_hand("team", slug, text);
        b.git("team", &["rm", "-q", &format!("{slug}.md")]);
        b.git("team", &["commit", "-q", "-m", "gone"]);
    }
    b.commit("team");
    let ask = |b: &Test, who: &str, name: &str, slug: &str| {
        let mut p = json!({ "slug": slug });
        if name == "get_page" {
            p["include_deleted"] = true.into();
        } else {
            p["request_id"] = format!("{who} {slug}").into();
        }
        b.code(&member(who, "team"), name, p)
    };
    for _ in 0..2 {
        for slug in ["deals/harbor", "notes/listed"] {
            assert_eq!(ask(&b, "carol", "get_page", slug), "page_not_found");
            assert!(ask(&b, "olga", "get_page", slug).contains("harbor"));
        }
        assert!(ask(&b, "carol", "get_page", "notes/harbor").contains("harbor"));
        b.rebuilt();
    }
    assert_eq!(ask(&b, "carol", "restore_page", "deals/harbor"), "page_not_found");
    assert!(ask(&b, "olga", "restore_page", "deals/harbor").starts_with("saved: "));
    is_the_owners(&b, "deals/harbor");
}

#[test]
fn a_fact_about_a_name_under_a_folder_rule_is_the_owners() {
    let b = ruled("ruled-facts", &["deals/"]);
    let fact = |claim: &str, about: Option<&str>| {
        let mut p = json!({ "fact": claim, "provenance": "chat", "source_id": "team", "share": true, "request_id": claim });
        if let Some(about) = about {
            p["entity"] = about.into();
        }
        p
    };
    let done = b.ok(
        &olga(),
        "remember",
        fact("It costs ten", Some("deals/harbor")),
    );
    assert_eq!(done["visibility"], "private");
    is_the_owners(&b, done["page"].as_str().unwrap());
    let theirs = b.code(
        &member("carol", "team"),
        "remember",
        fact("It costs nine", Some("deals/harbor")),
    );
    assert_eq!(theirs, "visibility_not_applied");
    let done = b.ok(&olga(), "remember", fact("The sun shines", None));
    assert_eq!(done["visibility"], "world");

    let b = ruled("ruled-holding", &["memory/"]);
    let done = b.ok(&olga(), "remember", fact("The sun shines", None));
    assert_eq!(done["visibility"], "private");
    is_the_owners(&b, done["page"].as_str().unwrap());
}

#[test]
fn a_page_that_names_its_readers_is_the_owners_until_the_list_goes() {
    let b = Test::new("ruled-readers");
    b.write("team", "notes/open", PLAN);
    let listed = |fields: &str| PLAN.replacen("---\n", &format!("---\n{fields}"), 1);
    for (slug, fields) in [
        ("notes/a", "readable_by: [carol]\n"),
        ("notes/b", "visibility: world\nreadable_by: carol\n"),
        ("notes/c", "readable_by:\n  - carol\n"),
        ("notes/d", "readable_by:\n"),
    ] {
        b.ok(&olga(), "put_page", new_page(slug, &listed(fields), slug));
        is_the_owners(&b, slug);
        assert_eq!(b.in_git("team", slug), None);
        b.write("team", &format!("{slug}-by-hand"), &listed(fields));
        is_the_owners(&b, &format!("{slug}-by-hand"));
    }
    b.commit("team");
    assert!(
        !b.git("team", &["ls-tree", "-r", "--name-only", "main"])
            .contains("notes/a.md")
    );
    let theirs = new_page("notes/e", &listed("readable_by: [carol]\n"), "e");
    assert_eq!(
        b.code(&member("carol", "team"), "put_page", theirs),
        "visibility_not_applied"
    );

    let put = |text: String, r: &str| json!({ "slug": "notes/a", "content": text, "force": true, "request_id": r });
    let done: Value = b.ok(
        &olga(),
        "put_page",
        put(listed("visibility: world\nreadable_by: [carol]\n"), "world"),
    );
    assert_eq!(done["visibility"], "private");
    assert_eq!(done["notices"][0]["code"], "visibility_kept");
    is_the_owners(&b, "notes/a");
    b.ok(
        &olga(),
        "put_page",
        put(listed("visibility: world\n"), "opens"),
    );
    assert!(finds(&b, "carol").contains(&"notes/a".to_owned()));
}
