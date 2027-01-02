//! A page goes from one source to another, each with a repository of its own, and back.

use common::*;
use gbrain_git::Save;
use gbrain_records::access::Caller;
use gbrain_records::beside::Held;
use gbrain_records::rows::{Page, Withdrawal};
use gbrain_records::store::Result;
use gbrain_records::store::Way;
use gbrain_sources::{Brain, Known, Move, Options, State};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

mod common;

const PLAN: &str = "---
title: The plan
type: note
---
Ask [[people/bob-example]] first.

## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|---|---|---|---|---|---|---|---|---|
| 1 | Bob likes tea | fact | 1.0 | world | medium |  |  | chat |  |
| 2 | Bob lives in Bergen | fact | 1.0 | world | medium |  |  | chat |  |
<!--- gbrain:facts:end -->
";
const PATH: &str = "notes/plan.md";
const SLUG: &str = "notes/plan";

/// `s` for everybody, and `p` for alice alone.
fn start(name: &str) -> Test {
    let mut t = Test::new(name);
    t.b = None;
    repository(&t.dir.at("private"));
    t.places.push(place("p", &t.dir.at("private")));
    t.options.engine.pages = Some(Arc::new(gbrain_pages::Files));
    t.made_again();
    t.source("p", "alice");
    t.by_hand(
        "people/bob-example.md",
        Some("Bob has [[notes/plan|a plan]].\n"),
    );
    t.by_hand(PATH, Some(PLAN));
    t.commits();
    t
}
fn there(from: &str, to: &str) -> Move {
    Move {
        by: Caller::local(),
        from: from.into(),
        path: PATH.into(),
        to: to.into(),
        new_path: PATH.into(),
        opens: false,
        seen: None,
    }
}
fn empty(id: &str) -> Save {
    let mut s = save(id, "x", gbrain_git::Base::Nothing, None);
    s.files.clear();
    s
}
fn go(t: &Test, id: &str, m: &Move) -> Result<Known> {
    t.move_page(m, empty(id), Value::Null, &|_| Ok(()))
}
/// The newest commit there.
fn in_git(t: &Test, source: &str, path: &str) -> Option<String> {
    let dir = if source == "s" {
        t.repo()
    } else {
        t.dir.at("private")
    };
    show(&dir, path)
}
fn show(dir: &Path, path: &str) -> Option<String> {
    let mut c = Command::new("git");
    let c = c.current_dir(dir).args(["show", &format!("main:{path}")]);
    let out = c.output().unwrap();
    (out.status.success()).then(|| String::from_utf8(out.stdout).unwrap())
}
/// Its number, whether it's marked, and how many facts it has.
fn page(t: &Test, source: &str) -> Option<(u64, bool, usize)> {
    let v = t.engine().store.snapshot().unwrap();
    let r = v.unchecked();
    let id = r.page_at(source, SLUG).unwrap()?;
    let row = r.get::<Page>(id, 0).unwrap().unwrap();
    assert_eq!(row.source, source);
    let facts = r.facts_of(id).unwrap();
    Some((id, row.is_private(), facts.len()))
}
/// Who has a link from Bob's page to the plan, and one back.
fn linked(t: &Test, source: &str) -> [(usize, usize); 2] {
    let v = t.engine().store.snapshot().unwrap();
    let r = v.unchecked();
    let bob = r.page_at("s", "people/bob-example").unwrap().unwrap();
    let plan = r.page_at(source, SLUG).unwrap().unwrap();
    ["alice", "bob"].map(|who| {
        let who = Caller::member(who);
        let to = |from: u64, to: u64| {
            let out = v.read_links(&who, from, Way::From, &[], 9).unwrap().items;
            let back = v.read_links(&who, to, Way::To, &[], 9).unwrap().items;
            let out = out.iter().filter(|(_, l)| l.to == to).count();
            assert_eq!(out, back.iter().filter(|(f, _)| *f == from).count());
            out
        };
        (to(bob, plan), to(plan, bob))
    })
}
fn rounds(t: &Test) {
    for s in ["p", "s", "p"] {
        t.round(s).unwrap();
    }
}
/// The same after the store was deleted.
fn same(t: &mut Test, source: &str) {
    let what = |t: &Test| {
        let both = ["s", "p"].map(|s| page(t, s).map(|p| (p.1, p.2)));
        (both, linked(t, source), t.seen())
    };
    let was = what(t);
    t.made_again();
    assert_eq!(was, what(t));
}

#[test]
fn a_page_goes_to_a_private_source_and_back() {
    let mut t = start("moves-both");
    let (id, _, facts) = page(&t, "s").unwrap();
    assert_eq!((facts, linked(&t, "s")), (2, [(1, 1), (1, 1)]));

    // What Git doesn't have yet never gets there.
    let newer = PLAN.replace("first", "tomorrow, it's a secret");
    t.put("s1", PATH, Some(&newer));
    assert!(t.is_in_git("s", PATH).unwrap());
    let known = go(&t, "m1", &there("s", "p")).unwrap();
    assert_eq!(known.state, State::Waiting(None));
    for step in 0..4 {
        match step {
            1 => {
                // The old file waits for the new one.
                t.commits();
                assert_eq!(in_git(&t, "s", PATH).unwrap(), PLAN);
                assert_eq!(t.state("m1:out"), State::Waiting(None));
            }
            2 => {
                t.round("p").unwrap();
                assert_eq!(in_git(&t, "p", PATH).unwrap(), newer);
                assert!(matches!(t.state("m1"), State::InGit { .. }));
                assert_eq!(in_git(&t, "s", PATH).unwrap(), PLAN);
            }
            3 => {
                t.commits();
                assert_eq!(in_git(&t, "s", PATH), None);
                assert!(matches!(t.state("m1:out"), State::InGit { .. }));
            }
            _ => assert_eq!(page(&t, "p").unwrap().0, id),
        }
        assert_eq!(page(&t, "s"), None);
        assert!(!page(&t, "p").unwrap().1);
        assert_eq!(page(&t, "p").unwrap().2, 2);
        // From her private source it still leads out. A link in the open one leads into none: it would tell who has a page of that name.
        assert_eq!(linked(&t, "p"), [(0, 1), (0, 0)]);
        assert_eq!(t.file("s", PATH).unwrap().bytes, None);
        assert_eq!(t.file("p", PATH).unwrap().bytes.unwrap(), newer.as_bytes());
        same(&mut t, "p");
    }
    assert!(!t.history().contains("secret"));

    // Back, but not open: the text says so, and stays out of the open repository. The old file doesn't wait for that.
    go(&t, "m2", &there("p", "s")).unwrap();
    assert_eq!(t.state("m2"), State::Private);
    for step in 0..3 {
        if step == 1 {
            t.round("p").unwrap();
            assert_eq!(in_git(&t, "p", PATH), None);
        }
        t.commits();
        assert_eq!((page(&t, "p"), page(&t, "s").unwrap().1), (None, true));
        assert!(!t.sees("bob", SLUG) && t.sees("owner", SLUG));
        assert_eq!(in_git(&t, "s", PATH), None);
        same(&mut t, "s");
    }
    let text = t.file("s", PATH).unwrap().bytes.unwrap();
    let marked = newer.replacen("---\n", "---\nvisibility: private\n", 1);
    assert_eq!(String::from_utf8(text).unwrap(), marked);

    // And to and fro at once, so that a file goes and comes in one commit.
    go(&t, "m3", &there("s", "p")).unwrap();
    t.round("p").unwrap();
    assert_eq!(in_git(&t, "p", PATH).unwrap(), marked);
    go(&t, "m4", &there("p", "s")).unwrap();
    go(&t, "m5", &there("s", "p")).unwrap();
    for _ in 0..2 {
        t.round("p").unwrap();
        t.commits();
    }
    assert_eq!(in_git(&t, "p", PATH).unwrap(), marked);
    assert!(t.engine().look(|w| w.is_empty()), "{}", t.seen());
    assert!(!t.history().contains("secret"));
    same(&mut t, "p");

    // Open, once its text doesn't say otherwise.
    let open = Move {
        opens: true,
        new_path: "notes/open plan.md".into(),
        ..there("p", "s")
    };
    assert!(refused(go(&t, "m6", &open)).starts_with("still_marked"));
    let base = t.file("p", PATH).unwrap().base;
    let open_plan = PLAN.replacen("---\n", "---\nvisibility: world\n", 1);
    let s = save("s2", PATH, base, Some(&open_plan));
    t.save("p", s, Value::Null, &|_| Ok(())).unwrap();
    go(&t, "m6", &open).unwrap();
    t.commits();
    t.round("p").unwrap();
    assert_eq!(in_git(&t, "s", "notes/open plan.md").unwrap(), open_plan);
    assert_eq!(
        (in_git(&t, "p", PATH), t.sees("bob", "notes/open-plan")),
        (None, true)
    );
}

/// Wherever it went and whatever was in Git by then: in the end the newest commit of the source that has it says the same, if it may, and no
/// other source has it.
#[test]
fn a_page_that_goes_to_and_fro_is_in_git_where_it_is_and_nowhere_else() {
    let mut seed = 0x9e37_79b9_u64;
    let mut roll = |most: u64| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed % most
    };
    for turn in 0..12 {
        let mut t = start(&format!("moves-fro-{turn}"));
        let (mut from, mut to, mut did) = ("s", "p", Vec::new());
        for n in 0..2 + roll(5) {
            for _ in 0..roll(4) {
                let one = ["s", "p"][usize::try_from(roll(2)).unwrap()];
                t.round(one).unwrap();
                did.push(format!("round {one}"));
            }
            let text = String::from_utf8(t.file(from, PATH).unwrap().bytes.unwrap()).unwrap();
            let is_marked = text.contains("visibility: private");
            let m = Move {
                opens: !is_marked && roll(2) == 0,
                ..there(from, to)
            };
            did.push(format!("{from} to {to}, open {}", m.opens));
            go(&t, &format!("m{n}"), &m).unwrap();
            (from, to) = (to, from);
        }
        for _ in 0..3 {
            rounds(&t);
        }
        let text = String::from_utf8(t.file(from, PATH).unwrap().bytes.unwrap()).unwrap();
        let goes = from == "p" || !text.contains("visibility: private");
        let there = in_git(&t, from, PATH);
        // What Git had while the page was open stays there when it gets private, as after any save.
        let is_older = !goes && there.as_deref() == Some(PLAN);
        assert!(
            is_older || there == goes.then_some(text),
            "{did:?} {}",
            t.seen()
        );
        assert_eq!(in_git(&t, to, PATH), None, "{did:?} {}", t.seen());
        same(&mut t, from);
    }
}

#[test]
fn only_the_text_that_was_shown_is_moved() {
    let t = start("moves-seen");
    let seen = |m: &Move, text: &str| Move {
        seen: Some(text.into()),
        ..m.clone()
    };
    let m = there("s", "p");
    let would = t.would_move(&m, empty("look"), &|_| Ok(())).unwrap();
    assert_eq!(String::from_utf8(would).unwrap(), PLAN);
    assert!(page(&t, "p").is_none() && t.known("look").unwrap().is_none());

    let newer = PLAN.replace("first", "tomorrow");
    t.put("s1", PATH, Some(&newer));
    let no = go(&t, "m1", &seen(&m, PLAN));
    assert!(refused(no).starts_with("changed_meanwhile"));
    assert!(page(&t, "p").is_none() && page(&t, "s").is_some());
    go(&t, "m1", &seen(&m, &newer)).unwrap();
    assert!(page(&t, "p").is_some() && page(&t, "s").is_none());
}

#[test]
fn a_page_that_was_never_in_git_leaves_nothing_there() {
    let mut t = start("moves-private");
    let secret = PLAN.replacen("---\n", "---\nvisibility: private\n", 1);
    let path = "notes/secret.md";
    t.put("s1", path, Some(&secret));
    let m = Move {
        path: path.into(),
        ..there("s", "p")
    };
    let known = go(&t, "m1", &m).unwrap();
    assert_eq!(known.id, "m1");
    assert!(
        t.known("m1:out")
            .unwrap()
            .is_some_and(|k| k.state == State::Over)
    );
    t.commits();
    t.round("p").unwrap();
    assert_eq!(in_git(&t, "p", PATH).unwrap(), secret);
    t.commits();
    assert!(!t.history().contains("secret"));
    same(&mut t, "p");
}

#[test]
fn a_move_that_cant_be_is_refused_and_changes_nothing() {
    let mut t = start("moves-refused");
    // One of that name is there, also in a file with another path.
    let base = gbrain_git::Base::Nothing;
    let new = save("s1", "notes/Plan.md", base, Some("Mine.\n"));
    t.save("p", new, Value::Null, &|_| Ok(())).unwrap();
    let was = t.seen();
    let p = |path: &str| Move {
        path: path.into(),
        ..there("s", "p")
    };
    assert!(refused(go(&t, "m1", &p("notes/none.md"))).starts_with("no_such_page"));
    assert!(refused(go(&t, "m1", &p("picture.png"))).starts_with("not_a_page"));
    assert!(refused(go(&t, "m1", &there("s", "s"))).starts_with("not_a_move"));
    let no = t.move_page(&there("s", "p"), empty("m1"), Value::Null, &|_| {
        Err(gbrain_records::store::Error::Refused("forbidden".into()))
    });
    assert_eq!(refused(no), "forbidden");
    assert!(refused(go(&t, "m1", &there("s", "p"))).starts_with("name_taken"));
    assert_eq!(t.seen(), was);
    t.made_again();
    assert_eq!(t.seen(), was);
    assert_eq!(in_git(&t, "s", PATH).unwrap(), PLAN);

    // The same again is the same, also later, and its number is for nothing else.
    let m = Move {
        new_path: "notes/ours.md".into(),
        ..there("s", "p")
    };
    go(&t, "m1", &m).unwrap();
    go(&t, "m1", &m).unwrap();
    t.round("p").unwrap();
    t.commits();
    assert!(matches!(
        go(&t, "m1", &m).unwrap().state,
        State::InGit { .. }
    ));
    assert_eq!(
        refused(go(&t, "m1", &there("s", "p"))),
        "idempotency_conflict"
    );
}

#[test]
fn an_edit_of_the_old_file_comes_back_and_the_two_wait_for_somebody() {
    for rewritten in [false, true] {
        let mut t = start(&format!("moves-edited-{rewritten}"));
        go(&t, "m1", &there("s", "p")).unwrap();
        if rewritten {
            // The store reads all files again, and the old one there is no news.
            git(&t.repo(), &["commit", "-q", "--amend", "-m", "again"]);
            t.commits();
            assert_eq!(page(&t, "s"), None);
        }
        t.round("p").unwrap();
        t.by_hand(PATH, Some(&PLAN.replace("first", "never")));
        t.commits();
        assert_eq!(t.state("m1:out"), State::Held(Held::Conflict));
        assert!(page(&t, "s").is_some() && page(&t, "p").is_some());
        t.made_again();
        rounds(&t);
        assert_eq!(t.state("m1:out"), State::Held(Held::Conflict));
        assert!(page(&t, "s").is_some() && page(&t, "p").is_some());
        // Whoever has put the two together says so.
        let mut s = t.newer("s1", PATH, None);
        s.settles.push("m1:out".into());
        t.go(s).unwrap();
        t.commits();
        assert_eq!((page(&t, "s"), in_git(&t, "s", PATH)), (None, None));
        assert!(t.held("s").is_empty() && page(&t, "p").is_some());
    }
}

#[test]
fn a_page_is_back_if_somebody_took_its_new_name_in_git() {
    let mut t = start("moves-taken");
    go(&t, "m1", &there("s", "p")).unwrap();
    let there_too = t.dir.at("private");
    edit(&there_too.join(PATH), "Somebody else's plan.\n");
    git(&there_too, &["add", "."]);
    git(&there_too, &["commit", "-q", "-m", "by hand"]);
    t.round("p").unwrap();
    t.commits();
    for made_again in [false, true] {
        if made_again {
            t.made_again();
            rounds(&t);
        }
        for id in ["m1", "m1:out"] {
            assert_eq!(t.state(id), State::Held(Held::Conflict), "{id}");
        }
        assert_eq!((page(&t, "s").unwrap().2, page(&t, "p").unwrap().2), (2, 0));
        assert_eq!(in_git(&t, "s", PATH).unwrap(), PLAN);
    }
    let m = Move {
        new_path: "notes/my plan.md".into(),
        ..there("s", "p")
    };
    assert!(refused(go(&t, "m2", &m)).starts_with("is_held: settle m1:out"));
    let mut s = empty("m2");
    s.settles = vec!["m1".into(), "m1:out".into()];
    t.move_page(&m, s, Value::Null, &|_| Ok(())).unwrap();
    t.round("p").unwrap();
    t.commits();
    assert!(t.engine().look(|w| w.is_empty()));
    assert_eq!(in_git(&t, "p", "notes/my plan.md").unwrap(), PLAN);
    assert_eq!((page(&t, "s"), in_git(&t, "s", PATH)), (None, None));
}

#[test]
fn a_withdrawn_claim_doesnt_come_back_with_the_page() {
    let mut t = start("moves-withdrawn");
    for (subject, claim) in [
        ("people/bob-example", "Bob likes tea"),
        (SLUG, "The plan is good"),
    ] {
        let w = Withdrawal::of("s", "world", subject, claim, "2026-12-23");
        t.by_hand(&w.path(), Some(&w.text()));
    }
    t.by_hand(
        PATH,
        Some(&PLAN.replace("| Bob likes tea | fact |", "| ~~Bob likes tea~~ | fact |")),
    );
    t.commits();
    let bobs = |t: &Test| page(t, "s").or(page(t, "p")).unwrap().2;
    let had = bobs(&t);
    let m = Move {
        new_path: "notes/plan b.md".into(),
        ..there("s", "p")
    };
    go(&t, "m1", &m).unwrap();
    t.round("p").unwrap();
    t.commits();
    for made_again in [false, true] {
        if made_again {
            t.made_again();
        }
        let v = t.engine().store.snapshot().unwrap();
        let r = v.unchecked();
        let id = r.page_at("p", "notes/plan-b").unwrap().unwrap();
        assert_eq!(r.facts_of(id).unwrap().len(), had);
        for subject in ["people/bob-example", "notes/plan-b"] {
            assert_eq!(
                r.withdrawals_about("p", subject).unwrap().len(),
                1,
                "{subject}"
            );
        }
    }
}

#[test]
fn a_file_of_the_same_path_in_another_source_is_another_one() {
    let mut t = start("moves-paths");
    let private = "---\nvisibility: private\n---\nMine.\n";
    let new = save("p1", PATH, gbrain_git::Base::Nothing, Some("Waits.\n"));
    t.save("p", new, Value::Null, &|_| Ok(())).unwrap();
    // It waits, and isn't in the way of a commit in the other one.
    t.by_hand(PATH, Some("By hand.\n"));
    t.commits();
    assert_eq!(t.text(SLUG).unwrap(), "By hand.");
    // One is opened and purged there, and the other still waits.
    t.put("s1", PATH, Some(private));
    t.put("s2", PATH, Some("---\nvisibility: world\n---\nOpen.\n"));
    let base = t.file("s", PATH).unwrap().base;
    t.purge("s", save("s3", PATH, base, None), Value::Null, &|_| Ok(()))
        .unwrap();
    assert_eq!(t.state("p1"), State::Waiting(None));
    t.made_again();
    assert_eq!(t.file("p", PATH).unwrap().bytes.unwrap(), b"Waits.\n");
    t.round("p").unwrap();
    assert_eq!(in_git(&t, "p", PATH).unwrap(), "Waits.\n");
}

#[test]
fn a_move_that_left_nothing_in_git_takes_no_later_page_away() {
    let mut t = start("moves-nothing-left");
    for (id, m) in [
        ("m1", there("s", "p")),
        ("m2", there("p", "s")),
        ("m3", there("s", "p")),
    ] {
        go(&t, id, &m).unwrap();
    }
    rounds(&t);
    same(&mut t, "p");
    assert!(page(&t, "p").is_some());
}

const CHILD: &str = "GBRAIN_MOVES_KILLS_DIR";
fn places(dir: &Path) -> [PathBuf; 2] {
    ["repo", "private"].map(|d| dir.join(d))
}
fn open(dir: &Path, o: &Options) -> Brain {
    let [s, p] = places(dir);
    Brain::open(&dir.join("brain"), &[place("s", &s), place("p", &p)], o).unwrap()
}
/// Where the page is. It has to be in one place, for whoever reads and in the store.
fn is_in(b: &Brain) -> &'static str {
    let v = b.engine().store.snapshot().unwrap();
    let has = |s: &&str| {
        let is = v.unchecked().page_at(s, "page").unwrap().is_some();
        let file = b.file(s, "page.md").unwrap();
        let what = || {
            let all = b.engine().look(Clone::clone);
            format!("{s} {file:?} {:?} {all:#?}", v.unchecked().followed(s))
        };
        assert_eq!(is, file.bytes.is_some(), "{}", what());
        is
    };
    let all: Vec<_> = ["s", "p"].into_iter().filter(has).collect();
    assert_eq!(all.len(), 1);
    all[0]
}
/// One page with a line for each time it was saved, which goes to and fro.
fn child(dir: &Path) {
    let mut o = Options {
        every: Some(Duration::from_millis(20)),
        ..quiet()
    };
    o.engine.every = Some(Duration::from_millis(20));
    o.engine.log_bytes = 32 << 10;
    let b = open(dir, &o);
    let mut log = std::fs::File::options();
    let mut log = log
        .append(true)
        .create(true)
        .open(dir.join("confirmed"))
        .unwrap();
    for n in 0..u64::MAX {
        let from = is_in(&b);
        let now = b.file(from, "page.md").unwrap();
        let id = format!("{}-{n}", std::process::id());
        let text = format!(
            "{}saved {id}\n",
            String::from_utf8(now.bytes.unwrap()).unwrap()
        );
        let s = save(&id, "page.md", now.base, Some(&text));
        b.save(from, s, Value::Null, &|_| Ok(())).unwrap();
        std::io::Write::write_all(&mut log, format!("saved {id}\n").as_bytes()).unwrap();
        let m = Move {
            by: Caller::local(),
            from: from.into(),
            path: "page.md".into(),
            to: if from == "s" { "p" } else { "s" }.into(),
            new_path: "page.md".into(),
            opens: false,
            seen: None,
        };
        b.move_page(&m, empty(&format!("{id}-m")), Value::Null, &|_| Ok(()))
            .unwrap();
        std::thread::sleep(Duration::from_millis(n * 17 % 60));
    }
}
#[test]
fn a_brain_that_is_killed_while_a_page_goes_to_and_fro_has_it_once() {
    if let Some(dir) = std::env::var_os(CHILD) {
        return child(Path::new(&dir));
    }
    let d = Dir::new("moves-kills");
    let repos = places(&d.0);
    repos.iter().for_each(|r| repository(r));
    edit(&repos[0].join("page.md"), "start\n");
    git(&repos[0], &["add", "."]);
    git(&repos[0], &["commit", "-q", "-m", "start"]);
    let rounds: u64 = std::env::var("ROUNDS").map_or(40, |n| n.parse().unwrap());
    let mut lost = 0;
    for run in 0..rounds {
        let mut c = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "a_brain_that_is_killed_while_a_page_goes_to_and_fro_has_it_once",
            ])
            .env(CHILD, &d.0)
            .stdout(std::fs::File::create(d.at("err")).unwrap())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        std::thread::sleep(Duration::from_millis(80 + run * 7919 % 500));
        let err = std::fs::read_to_string(d.at("err")).unwrap();
        assert!(c.try_wait().unwrap().is_none(), "{err}");
        c.kill().unwrap();
        c.wait().unwrap();
        if run % 3 == 2 {
            lost += usize::from(std::fs::remove_file(d.at("brain/records.redb")).is_ok());
        }
    }
    let b = open(&d.0, &quiet());
    let last = is_in(&b);
    for _ in 0..3 {
        for s in ["s", "p"] {
            b.round(s).unwrap();
        }
    }
    let left = b.engine().look(Clone::clone);
    assert!(
        left.is_empty(),
        "{left:#?} {:?} {:?}",
        b.now("s"),
        b.now("p")
    );
    assert_eq!(is_in(&b), last);
    let texts = repos.each_ref().map(|r| show(r, "page.md"));
    assert_eq!(texts.iter().filter(|t| t.is_some()).count(), 1);
    let confirmed = std::fs::read_to_string(d.at("confirmed")).unwrap();
    let text = texts.into_iter().flatten().next().unwrap();
    for line in confirmed.lines() {
        assert_eq!(text.lines().filter(|l| *l == line).count(), 1, "{line}");
    }
    println!(
        "{rounds} kills, the store lost {lost} times: {} saves and as many moves",
        confirmed.lines().count()
    );
}
