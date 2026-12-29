//! Entries in a page's timeline, and who may change a rule that others follow.

mod common;

use common::{Test, local, member, new_page, with};
use gbrain_records::access::Caller;
use gbrain_save::commands::Who;
use serde_json::{Value, json};

fn entry(slug: &str, date: &str, summary: &str, r: &str) -> Value {
    json!({ "slug": slug, "date": date, "summary": summary, "request_id": r })
}

#[test]
fn an_entry_is_added_once_and_the_rest_of_the_page_stays() {
    let b = Test::new("timeline");
    let olga = member("olga", "team");
    let page = "---\ntitle: Alice\n---\n# Alice\n\nTea.\t\n\n<!-- timeline -->\n\n## Timeline\n\n- **2026-05-01** | x — Later\n- **2026-01-01** | x — Earlier\n";
    b.write("team", "people/alice", page);
    let add = with(
        &entry("people/alice", "2026-03-01", "Met  at\nthe fair", "r1"),
        json!({ "source": "chat", "detail": "Long talk\n\nAbout tea" }),
    );
    let a = b.ok(&olga, "add_timeline_entry", add.clone());
    assert_eq!(
        (&a["status"], &a["slug"], &a["entry"], &a["bullet"]),
        (
            &json!("ok"),
            &json!("people/alice"),
            &json!({ "date": "2026-03-01", "source": "chat", "summary": "Met at the fair" }),
            &json!("- **2026-03-01** | chat — Met at the fair\n  Long talk\n  About tea")
        )
    );
    let now = page.replace(
        "- **2026-01-01**",
        "- **2026-03-01** | chat — Met at the fair\n  Long talk\n  About tea\n- **2026-01-01**",
    );
    assert_eq!(b.text("team", "people/alice").unwrap(), now);
    // The same call again, the same entry in another call, and one that says something else.
    assert_eq!(b.ok(&olga, "add_timeline_entry", add.clone())["revision"], a["revision"]);
    let again = b.ok(&olga, "add_timeline_entry", with(&add, json!({ "request_id": "r2" })));
    assert_eq!(
        (&again["status"], &again["reason"], &again["revision"]),
        (&json!("skipped"), &json!("duplicate"), &a["revision"])
    );
    let other = with(&add, json!({ "request_id": "r3", "detail": "Short talk" }));
    assert_eq!(b.code(&olga, "add_timeline_entry", other), "invalid_params");
    assert_eq!(b.text("team", "people/alice").unwrap(), now);
    // Code is read back as it is.
    let code = json!({ "slug": "people/alice", "date": "2026-02-01", "summary": "Ran `bun test`", "source": "`ci`", "detail": "```\nok 1 - a\n```", "request_id": "r5" });
    assert_eq!(b.ok(&olga, "add_timeline_entry", code.clone())["status"], "ok");
    assert_eq!(b.ok(&olga, "add_timeline_entry", with(&code, json!({ "request_id": "r6" })))["status"], "skipped");
    // A block of code of the last entry stays whole, also where its lines aren't indented.
    let block = "# Eli\n\n<!-- timeline -->\n\n## Timeline\n\n- **2026-02-01** | ci — Ran it\n  ```sh\nbun test\n\n  ```\n";
    b.write("team", "people/eli", block);
    b.ok(&olga, "add_timeline_entry", entry("people/eli", "2026-01-01", "Before", "r7"));
    assert_eq!(b.text("team", "people/eli").unwrap(), format!("{block}- **2026-01-01** | manual — Before\n"));
    // Somebody who doesn't see every fact on the page takes none away.
    let table = "\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | Tea | fact | 1.0 | private | medium |  |  | x |  |\n<!--- gbrain:facts:end -->\n";
    b.write("team", "people/dora", &format!("# Dora\n{table}"));
    b.ok(&member("bob", "team"), "add_timeline_entry", entry("people/dora", "2026-03-01", "Met", "r4"));
    let text = b.text("team", "people/dora").unwrap();
    assert!(text.contains("| Tea |") && text.contains("- **2026-03-01** | manual — Met\n") && !text.contains("trust_tier"), "{text}");
}

#[test]
fn what_is_no_entry_of_a_page_he_may_change_is_refused() {
    let b = Test::new("no-entry");
    let bob = member("bob", "team");
    b.write("team", "people/alice", "# Alice\n");
    b.write("team", "people/secret", "---\nvisibility: private\n---\n# Secret\n");
    b.write("alice", "notes/a", "# A\n");
    for (n, (more, code)) in [
        (json!({ "date": "2026-02-30" }), "invalid_params"),
        (json!({ "date": "1899-12-31" }), "invalid_params"),
        (json!({ "date": "2026-3-1" }), "invalid_params"),
        (json!({ "summary": " \n " }), "invalid_params"),
        (json!({ "source": "x".repeat(2649) }), "invalid_params"),
        (json!({ "detail": "- **2026-04-01** | y — Another" }), "invalid_params"),
        (json!({ "detail": "Long\n<!-- timeline -->\nmore" }), "invalid_params"),
        (json!({ "detail": "Long\n--- Timeline ---" }), "invalid_params"),
        (json!({ "detail": "Long\n<!-- gbrain:materialized v1 x -->\nmore" }), "invalid_params"),
        (json!({ "detail": "Long\n```\nmore" }), "invalid_params"),
        (json!({ "detail": "```\n```md\n```" }), "invalid_params"),
        (json!({ "detail": "## Notes\nmore" }), "invalid_params"),
        (json!({ "source": "chat - Alice" }), "invalid_params"),
        (json!({ "detail": "<!--- gbrain:facts:begin -->" }), "edit_protected_span"),
        (json!({ "slug": "people/nobody" }), "page_not_found"),
        (json!({ "slug": "people/secret" }), "page_not_found"),
        (json!({ "source_id": "alice", "slug": "notes/a" }), "permission_denied"),
        (json!({ "expected_revision": "0".repeat(64) }), "revision_conflict"),
    ]
    .into_iter()
    .enumerate()
    {
        let asked = with(&entry("people/alice", "2026-03-01", "Met", &format!("r{n}")), more);
        assert_eq!(b.code(&bob, "add_timeline_entry", asked.clone()), code, "{asked}");
    }
    assert_eq!(b.text("team", "people/alice").unwrap(), "# Alice\n");
    // A page of the owner's stays private with its new entry.
    b.ok(&member("olga", "team"), "add_timeline_entry", entry("people/secret", "2026-03-01", "Met", "s"));
    assert_eq!(b.code(&bob, "get_page", json!({ "slug": "people/secret" })), "page_not_found");
}

const RULE: &str = "---\ntype: rule\nscope: team\nstatus: active\nrule: Say please\n---\n# Say please\n";

#[test]
fn only_its_owner_changes_a_rule_that_others_follow() {
    let b = Test::new("rules");
    let (olga, bob) = (member("olga", "team"), member("bob", "team"));
    let proposed = RULE.replace("active", "proposed");
    let over = json!({ "force": true });
    b.ok(&olga, "put_page", new_page("rules/team/please", RULE, "r1"));
    b.ok(&bob, "put_page", new_page("rules/team/thanks", &proposed, "r2"));
    let revision = |slug: &str| b.revision("team", slug);
    let nobody = Who { caller: Caller::default(), ..bob.clone() };
    for who in [&bob, &nobody] {
        for (n, (command, params)) in [
            ("put_page", new_page("rules/team/new", RULE, "")),
            ("put_page", new_page("Rules/Team/New", RULE, "")),
            ("put_page", new_page("rules/me/new", RULE, "")),
            ("put_page", new_page("rules/me/new", &proposed, "")),
            ("put_page", with(&new_page("rules/team/please", &proposed, ""), over.clone())),
            ("put_page", with(&new_page("rules/team/thanks", RULE, ""), over.clone())),
            ("edit_page", json!({ "slug": "rules/team/thanks", "expected_revision": revision("rules/team/thanks"), "edits": [{ "old_text": "proposed", "new_text": "active" }] })),
            ("delete_page", json!({ "slug": "rules/team/please", "expected_revision": revision("rules/team/please") })),
            ("add_timeline_entry", entry("rules/team/please", "2026-03-01", "x", "")),
            ("remember", json!({ "fact": "x", "provenance": "chat", "entity": "rules/team/please", "source_id": "team" })),
        ]
        .into_iter()
        .enumerate()
        {
            let r = format!("{n} {}", who.caller.member.is_some());
            let said = b.code(who, command, with(&params, json!({ "request_id": r })));
            let is_refused = said == "rule_owner_only" || who.caller.member.is_none() && said == "permission_denied";
            assert!(is_refused, "{command} {params}: {said}");
        }
    }
    // She approves what he proposed, and in his own source he decides.
    b.ok(&olga, "put_page", with(&new_page("rules/team/thanks", RULE, "r3"), over));
    b.ok(&member("bob", "bob"), "put_page", new_page("rules/me/mine", RULE, "r4"));
    b.ok(&local(), "delete_page", json!({ "slug": "rules/team/please", "expected_revision": revision("rules/team/please"), "request_id": "r5" }));
}

#[test]
fn where_a_fact_is_is_known_only_to_whoever_reads_it() {
    let b = Test::new("where");
    let (alice, bob) = (member("alice", "team"), member("bob", "team"));
    b.write("team", "people/dora", "# Dora\n");
    let fact = json!({ "fact": "Dora likes tea", "provenance": "chat", "entity": "people/dora", "source_id": "team", "request_id": "f1" });
    let id = b.ok(&bob, "remember", fact.clone())["id"].clone();
    assert_eq!(
        b.ok(&alice, "fact", json!({ "fact_id": id })),
        json!({ "source_id": "team", "about": "people/dora", "is_current": true, "visibility": "world", "is_private": false })
    );
    let own = with(&fact, json!({ "source_id": "bob", "visibility": "private", "request_id": "f2" }));
    let id = b.ok(&bob, "remember", own)["id"].clone();
    assert_eq!(b.ok(&bob, "fact", json!({ "fact_id": id }))["is_private"], true);
    assert_eq!(b.code(&alice, "fact", json!({ "fact_id": id })), b.code(&alice, "fact", json!({ "fact_id": 999_999 })));
}
