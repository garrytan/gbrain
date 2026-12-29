//! Real pages, with facts, takes, a timeline and links: what the store has of them is the same after saves, after commits of others, and after the
//! store was deleted and made again.

use common::*;
use gbrain_git::Base;
use gbrain_records::rows::{
    Body, Change, Chunk, Fact, Link, Page, Source, Take, TimelineEntry, Withdrawal,
};
use gbrain_sources::{Brain, State};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

mod common;

const ALICE: &str = "---
title: Alice Example
type: person
company: acme-example
tags: [founder, tea]
visibility: world
---
Alice runs [[companies/acme-example]] and knows [Bob](bob-example.md).

## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|---|---|---|---|---|---|---|---|---|
| 1 | ~~Lives in Oslo~~ | fact | 0.9 | world | medium | 2023-01-01 |  | chat | superseded by #2 |
| 2 | Lives in Bergen | fact | 1.0 | world | medium | 2024-05-01 |  | chat |  |
| 3 | Looks for a new job | fact | 0.8 | private | high |  |  | chat |  |
<!--- gbrain:facts:end -->

## Takes

<!--- gbrain:takes:begin -->
| # | claim | kind | who | weight | since | source |
|---|---|---|---|---|---|---|
| 1 | She will move again | bet | people/bob-example | 0.65 | 2024-06 | lunch |
<!--- gbrain:takes:end -->

<!-- timeline -->

- **2024-05-01** | chat — Moved to Bergen
";
const ACME: &str = "---
title: Acme Example
type: company
investors: [Fund A, \"[[people/bob-example]]\"]
---
Makes widgets.

<!--- gbrain:links:begin -->
| to | type | source | valid_from | valid_until | context |
|---|---|---|---|---|---|
| people/alice-example | founded_by | manual | 2020-01-01 |  | from the register |
<!--- gbrain:links:end -->
";
const MEETING: &str = "---
type: meeting
date: 2024-05-03
attendees: [Alice Example, bob-example]
---
# Pricing

- agreed on the price, see [[companies/acme-example#Pricing|Acme]]
";

fn start(name: &str) -> Test {
    let mut t = Test::new(name);
    t.b = None;
    t.options.engine.pages = Some(Arc::new(gbrain_pages::Files));
    t.made_again();
    for (path, text) in [
        ("people/alice-example.md", ALICE),
        ("people/bob-example.md", "Bob.\n"),
        ("companies/acme-example.md", ACME),
        ("meetings/2024-05-03 pricing.md", MEETING),
        ("meetings/README.md", "How to write meetings down.\n"),
    ] {
        t.by_hand(path, Some(text));
    }
    t.commits();
    t
}
/// All rows of all pages, with names instead of numbers, which a new store gives anew.
fn rows(b: &Brain) -> Vec<Value> {
    let v = b.engine().store.snapshot().unwrap();
    let r = v.unchecked();
    let name = |id: u64| r.get::<Page>(id, 0).unwrap().map(|p| p.slug);
    fn plain(row: &impl Serialize) -> Value {
        let mut v = serde_json::to_value(row).unwrap();
        let o = v.as_object_mut().unwrap();
        for f in [
            "uid",
            "updated_lsn",
            "text_lsn",
            // It says when it came here, and after a rebuild when its file was last changed. See the test of times below.
            "updated_at",
            "versions",
            "waits",
            "to",
            "to_slug",
            "page",
            "about",
            "event_page",
            "superseded_by",
        ] {
            o.remove(f);
        }
        v
    }
    let mut pages = Vec::new();
    r.scan((0, 0), None, |id, _, p: Page| {
        pages.push((id, p));
        Ok(true)
    })
    .unwrap();
    let mut out = Vec::new();
    for (id, p) in pages {
        let on = |kind: &str, v: Value| json!([p.slug, kind, v]);
        out.push(on("page", plain(&p)));
        out.push(on("text", plain(&r.get::<Body>(id, 0).unwrap().unwrap())));
        for (n, c) in r.children::<Chunk>(id).unwrap() {
            out.push(on("passage", json!([n, plain(&c)])));
        }
        for (_, l) in r.children::<Link>(id).unwrap() {
            out.push(on(
                "link",
                json!([name(l.to).unwrap_or(l.to_slug.clone()), plain(&l)]),
            ));
        }
        for (_, e) in r.children::<TimelineEntry>(id).unwrap() {
            out.push(on("entry", plain(&e)));
        }
        for (_, t) in r.children::<Take>(id).unwrap() {
            out.push(on("take", plain(&t)));
        }
        for f in r.facts_of(id).unwrap() {
            let f = r.get::<Fact>(f, 0).unwrap().unwrap();
            let by = r.get::<Fact>(f.superseded_by, 0).unwrap().map(|f| f.text);
            // No file says when a fact was saved. A store that is made again takes the last change of its file.
            let mut fact = plain(&f);
            let at = fact.as_object_mut().unwrap().remove("created_at");
            assert_ne!(at, Some(json!("")));
            out.push(on("fact", json!([name(f.page), name(f.about), by, fact])));
        }
    }
    out.sort_by_key(ToString::to_string);
    out
}
fn same_again(t: &mut Test) -> Vec<Value> {
    let was = rows(t);
    t.made_again();
    t.commits();
    let is = rows(t);
    for (a, b) in was.iter().zip(&is) {
        assert_eq!(a, b);
    }
    assert_eq!(was.len(), is.len());
    was
}
fn of<'a>(rows: &'a [Value], slug: &str, kind: &str) -> Vec<&'a Value> {
    let ours = rows.iter().filter(|r| r[0] == slug && r[1] == kind);
    ours.map(|r| &r[2]).collect()
}

#[test]
fn everything_on_a_page_comes_back() {
    let mut t = start("pages");
    let all = same_again(&mut t);
    let mut n = BTreeMap::new();
    for r in &all {
        *n.entry(r[1].as_str().unwrap()).or_insert(0) += 1;
    }
    println!("{n:?}");
    // Three facts, each on Alice's page and about her. The first says what came instead.
    let facts = of(&all, "people/alice-example", "fact");
    assert_eq!(facts.len(), 3);
    let oslo = facts
        .iter()
        .find(|f| f[3]["text"] == "Lives in Oslo")
        .unwrap();
    assert_eq!(
        (&oslo[2], &oslo[3]["expired_at"]),
        (&json!("Lives in Bergen"), &json!("2024-05-01"))
    );
    // What isn't for everybody is in no passage.
    let passages = of(&all, "people/alice-example", "passage");
    let text = format!("{passages:?}");
    assert!(
        text.contains("Lives in Bergen")
            && !text.contains("new job")
            && !text.contains("move again")
    );
    let links = |slug| -> Vec<(String, String)> {
        let all = of(&all, slug, "link").into_iter();
        let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
        all.map(|l| (text(&l[1]["kind"]), text(&l[0]))).collect()
    };
    let has = |slug, kind: &str, to: &str| {
        assert!(
            links(slug).contains(&(kind.into(), to.into())),
            "{slug} {kind} {to}: {:?}",
            links(slug)
        )
    };
    has("people/alice-example", "works_at", "companies/acme-example");
    has("people/alice-example", "mentions", "people/bob-example");
    has(
        "companies/acme-example",
        "founded_by",
        "people/alice-example",
    );
    has("companies/acme-example", "investors", "people/bob-example");
    has(
        "meetings/2024-05-03-pricing",
        "attendees",
        "people/alice-example",
    );
    has(
        "meetings/2024-05-03-pricing",
        "mentions",
        "companies/acme-example",
    );
    assert!(of(&all, "meetings/readme", "page").is_empty());
}

#[test]
fn saves_and_edits_of_others_leave_the_store_as_a_new_one_would_be() {
    let mut t = start("pages-edits");
    let moved = ALICE.replace("| 2 | Lives in Bergen |", "| 2 | ~~Lives in Bergen~~ |").replace("<!--- gbrain:facts:end", "| 4 | Lives in Tromsø | fact | 1.0 | world | medium | 2025-02-01 |  | chat |  |\n<!--- gbrain:facts:end");
    t.put("s1", "people/alice-example.md", Some(&moved));
    // It counts before Git has it, and the same when the store is lost meanwhile.
    assert_eq!(of(&rows(&t), "people/alice-example", "fact").len(), 4);
    same_again(&mut t);
    assert!(matches!(t.state("s1"), State::InGit { .. }));
    t.by_hand(
        "companies/acme-example.md",
        Some(&ACME.replace("Fund A", "Fund B")),
    );
    t.by_hand("people/bob-example.md", None);
    t.commits();
    let all = rows(&t);
    // A new store has never heard of the page that is gone.
    let live: Vec<Value> = all
        .into_iter()
        .filter(|r| r[0] != "people/bob-example")
        .collect();
    t.made_again();
    let again = rows(&t);
    assert_eq!(live.len(), again.len());
    for (a, b) in live.iter().zip(&again) {
        assert_eq!(a, b);
    }
}

#[test]
fn what_somebody_else_wrote_is_no_more_the_users_own_after_a_rebuild() {
    let mut t = start("pages-trust");
    let trust = |t: &Test, slug: &str| {
        let all = rows(t);
        let facts = of(&all, slug, "fact").into_iter();
        let mut is = vec![of(&all, slug, "page")[0]["trust"].clone()];
        is.extend(facts.map(|f| f[3]["trust"].clone()));
        is.sort_by_key(ToString::to_string);
        is.dedup();
        is
    };
    // Three facts of the user's own.
    assert_eq!(trust(&t, "people/alice-example"), ["operator_curated"]);
    let noted = ALICE.replace("| chat |  |", "| chat | origin: outside text |");
    t.put("s1", "people/alice-example.md", Some(&noted));
    let by_agent = format!(
        "---\ntype: note\ncaptured_via: put_page\n---\n{}",
        &ALICE[ALICE.find("## Facts").unwrap()..]
    );
    t.by_hand("notes/call.md", Some(&by_agent));
    t.commits();
    for made_again in [false, true] {
        if made_again {
            same_again(&mut t);
        }
        assert_eq!(
            trust(&t, "people/alice-example"),
            ["external_untrusted", "operator_curated"]
        );
        assert_eq!(trust(&t, "notes/call"), ["agent_written"]);
    }
    // All of a source can be from elsewhere. That counts for what is read from then on, and so for everything after a rebuild.
    t.commit(&Change::PutSource(Source {
        id: "s".into(),
        trust: "external_untrusted".into(),
        ..Source::default()
    }));
    t.put("s3", "notes/mail.md", Some("A mail.\n"));
    assert_eq!(trust(&t, "notes/mail"), ["external_untrusted"]);
    t.made_again();
    for slug in ["notes/mail", "notes/call", "people/alice-example"] {
        assert_eq!(trust(&t, slug), ["external_untrusted"]);
    }
}

fn claims(t: &Test, slug: &str) -> Vec<String> {
    let all = rows(t);
    let text = |f: &Value| f[3]["text"].as_str().unwrap().to_string();
    of(&all, slug, "fact").into_iter().map(text).collect()
}

#[test]
fn a_withdrawn_claim_stays_away_in_every_copy() {
    let mut t = start("pages-withdrawn");
    let alice = "people/alice-example";
    let w = Withdrawal::of("s", "world", alice, "lives in Bergen!", "2026-12-23");
    let bergen = |t: &Test| claims(t, alice).contains(&"Lives in Bergen".to_string());
    assert!(bergen(&t));
    // From another copy of the notes. The page still has the row, and comes later and again.
    t.by_hand(&w.path(), Some(&w.text()));
    t.commits();
    assert!(!bergen(&t) && claims(&t, alice).len() == 2);
    let v = |t: &Test| {
        let v = t.engine().store.snapshot().unwrap();
        let r = v.unchecked();
        (
            r.is_withdrawn_in_file(&w).unwrap(),
            r.withdrawals_about("s", alice).unwrap().len(),
            r.unread("s").unwrap().len(),
        )
    };
    assert_eq!(v(&t), (true, 1, 0));
    t.by_hand(
        &format!("{alice}.md"),
        Some(&ALICE.replace("| Lives in Bergen |", "| LIVES in Bergen. |")),
    );
    t.commits();
    assert_eq!(claims(&t, alice).len(), 2);
    same_again(&mut t);
    assert_eq!((claims(&t, alice).len(), v(&t)), (2, (true, 1, 0)));

    // It's about her and what everybody could see. The same words elsewhere, or kept private, are another claim.
    let table = &ALICE[ALICE.find("## Facts").unwrap()..];
    // One of them is private, so only a person can have put it there.
    t.by_hand("people/carol-example.md", Some(table));
    t.commits();
    assert_eq!(claims(&t, "people/carol-example").len(), 3);
    let private = ALICE.replace("| 1.0 | world |", "| 1.0 | private |");
    t.by_hand(&format!("{alice}.md"), Some(&private));
    t.commits();
    assert!(bergen(&t));

    // For everybody, in a save. It counts before Git has it, and also if the store is lost then. Another day is another file and changes nothing.
    let all = Withdrawal::of("s", "private", "*", "Lives in Bergen", "2026-12-24");
    let later = Withdrawal {
        withdrawn_on: "2026-12-25".into(),
        ..all.clone()
    };
    t.go(save("s3", &all.path(), Base::Nothing, Some(&all.text())))
        .unwrap();
    assert!(!bergen(&t));
    t.made_again();
    assert!(!bergen(&t));
    t.go(save(
        "s4",
        &later.path(),
        Base::Nothing,
        Some(&later.text()),
    ))
    .unwrap();
    t.commits();
    assert_eq!(t.in_git(&all.path()).unwrap(), all.text());
    same_again(&mut t);
    let day = t.engine().store.snapshot().unwrap();
    let day = day.unchecked().withdrawals_about("s", "*").unwrap();
    assert_eq!((day.len(), &*day[0].withdrawn_on), (1, "2026-12-24"));

    // What is withdrawn on a private page stays out of Git like the page, whose name is in the file.
    let secret = format!("---\nvisibility: private\n---\n{table}");
    t.put("p1", "secret/deal.md", Some(&secret));
    let hidden = Withdrawal::of("s", "world", "secret/deal", "Lives in Bergen", "2026-12-23");
    t.go(save(
        "p2",
        &hidden.path(),
        Base::Nothing,
        Some(&hidden.text()),
    ))
    .unwrap();
    t.commits();
    for made_again in [false, true] {
        if made_again {
            t.made_again();
        }
        assert_eq!(claims(&t, "secret/deal").len(), 2);
        assert!(!t.history().contains("secret/deal") && !t.history().contains(&hidden.path()));
    }

    // Also a private fact about somebody else, once the page it was on is purged.
    let hidden = Withdrawal::of(
        "s",
        "private",
        "people/carol-example",
        "Has a secret",
        "2026-12-23",
    );
    let mut both = t.newer("p3", "secret/deal.md", Some(&format!("{secret}\nmore\n")));
    both.files.push(gbrain_git::File {
        path: hidden.path(),
        bytes: Some(gbrain_git::Bytes(hidden.text().into())),
        base: Base::Nothing,
        from: None,
    });
    t.go(both).unwrap();
    let purge = t.newer("p4", "secret/deal.md", None);
    t.purge("s", purge, serde_json::Value::Null, &|_| Ok(()))
        .unwrap();
    for made_again in [false, true] {
        if made_again {
            t.made_again();
        }
        t.commits();
        assert!(!t.history().contains(&hidden.path()));
        let v = t.engine().store.snapshot().unwrap();
        assert!(v.unchecked().is_withdrawn_in_file(&hidden).unwrap());
    }

    // One that says something else than its name is refused in a save, and from Git it counts for nothing and is reported.
    let odd = w.text().replace("world", "private");
    let bad = save(
        "s5",
        &w.path(),
        t.file("s", &w.path()).unwrap().base,
        Some(&odd),
    );
    assert!(refused(t.go(bad)).starts_with("unreadable"));
    t.by_hand(&w.path(), Some(&odd));
    t.commits();
    assert_eq!(v(&t), (true, 1, 1));
}

#[test]
fn a_withdrawal_that_is_given_up_leaves_the_claim() {
    let mut t = start("pages-given-up");
    let alice = "people/alice-example";
    let path = format!("{alice}.md");
    let w = Withdrawal::of("s", "world", alice, "Lives in Bergen", "2026-12-23");
    assert!(claims(&t, alice).contains(&"Lives in Bergen".into()));
    let line = ALICE.lines().find(|l| l.contains("Bergen")).unwrap();
    let mut both = t.newer("w1", &path, Some(&ALICE.replace(&format!("{line}\n"), "")));
    both.files.push(gbrain_git::File {
        path: w.path(),
        bytes: Some(gbrain_git::Bytes(w.text().into())),
        base: Base::Nothing,
        from: None,
    });
    t.go(both).unwrap();
    assert!(!claims(&t, alice).contains(&"Lives in Bergen".into()));
    // Somebody changes that line in Git.
    let his = ALICE.replace(line, &line.replace("Bergen", "Bergen "));
    let his = his.replace("| 1.0 | world |", "| 0.9 | world |");
    t.by_hand(&path, Some(&his));
    t.commits();
    assert_eq!(
        t.state("w1"),
        State::Held(gbrain_records::beside::Held::Conflict)
    );
    for made_again in [false, true] {
        if made_again {
            t.made_again();
            t.commits();
        }
        assert!(claims(&t, alice).contains(&"Lives in Bergen".into()));
    }
}

fn now() -> String {
    gbrain_records::date_and_time(std::time::UNIX_EPOCH.elapsed().unwrap().as_secs())
}

/// Somebody commits at that second.
fn at(t: &Test, seconds: u64, files: &[(&str, Option<&str>)]) {
    for (path, text) in files {
        match text {
            Some(text) => edit(&t.repo().join(path), text),
            None => std::fs::remove_file(t.repo().join(path)).unwrap(),
        }
    }
    git(&t.repo(), &["add", "-A"]);
    let when = format!("{seconds} +0200");
    let mut c = std::process::Command::new("git");
    c.current_dir(t.repo())
        .env("GIT_COMMITTER_DATE", &when)
        .env("GIT_CONFIG_GLOBAL", "/dev/null");
    let who = ["-c", "user.name=person", "-c", "user.email=person@example.com"];
    let done = c.args(who).args(["commit", "-qm", "earlier"]).status();
    assert!(done.unwrap().success());
}

#[test]
fn a_page_is_as_old_as_its_file_and_not_as_the_store() {
    let mut t = start("pages-times");
    let times = |t: &Test, slug: &str| {
        let v = t.engine().store.snapshot().unwrap();
        let r = v.unchecked();
        let id = r.page_at("s", slug).unwrap().unwrap();
        let p = r.get::<Page>(id, 0).unwrap().unwrap();
        let facts = r.facts_of(id).unwrap().into_iter();
        let facts = facts.map(|f| r.get::<Fact>(f, 0).unwrap().unwrap().created_at);
        (p.created_at, p.updated_at, facts.max())
    };
    let is = |a: &str, b: &str, f: Option<&str>| (a.to_string(), b.to_string(), f.map(String::from));
    // 2020-09-13, and each a million seconds later.
    let (one, two, three) = ("2020-09-13T12:26:40Z", "2020-09-25T02:13:20Z", "2020-10-06T16:00:00Z");
    let before = now();
    at(&t, 1_600_000_000, &[("old/a.md", Some(ALICE)), ("old/b.md", Some("Bob.\n")), ("old/c.md", Some("Cleo.\n"))]);
    at(&t, 1_601_000_000, &[("old/b.md", Some("Bob, more.\n")), ("old/c.md", None), ("people/cleo.md", Some("Cleo.\n"))]);
    t.commits();
    at(&t, 1_602_000_000, &[("old/b.md", Some("Bob, most.\n")), ("old/d.md", Some(&ALICE.replace("Bergen", "Oslo")))]);
    t.commits();
    // Its request was from before the newest commit.
    t.put("s1", "people/cleo.md", Some("Cleo, more.\n"));
    for again in ["at once", "in Git", "made again", "made again, and once more"] {
        if again != "at once" {
            t.commits();
        }
        if again.starts_with("made") {
            t.made_again();
        }
        // 1,790,000,000, as the save says.
        let should = [("old/a", one, one, Some(one)), ("old/b", one, three, None), ("old/d", three, three, Some(three)), ("people/cleo", one, "2026-09-21T14:13:20Z", None)];
        for (slug, first, last, facts) in should {
            let got = times(&t, slug);
            if again.starts_with("made") {
                assert_eq!(got, is(first, last, facts), "{again}: {slug}");
            } else {
                // Whoever asks what has changed since yesterday hears of it, however old the commits are that a pull brought today.
                assert!(got.0 == first && got.1 >= before && got.2.is_some() == facts.is_some() && got.2.is_none_or(|f| f >= before), "{again}: {slug}");
            }
        }
    }
    assert_ne!(two, three);
    // What only the queue has is as old as its save.
    t.put("s2", "secret.md", Some("---\nvisibility: private\n---\nShe leaves.\n"));
    t.made_again();
    assert_eq!(times(&t, "secret").1, "2026-09-21T14:13:20Z");
}
