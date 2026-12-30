//! The store follows Git: a commit changes the pages of its files at once and whole, and doesn't undo saves that Git doesn't have yet.

use common::{
    Brain, Dir, Random, copy_files, delete, fact, lift, open, private, purge, put, put_text,
    rename, set, state,
};
use gbrain_records::access::Caller;
use gbrain_records::engine::Engine;
use gbrain_records::follow::{Answered, Commit, Content, File, Followed, Outcome, Since};
use gbrain_records::rows::*;
use gbrain_records::store::{Error, New, Store, Way, Writer};
use redb::Durability;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, mpsc::channel};

mod common;

/// A file as the host reads it.
fn file(slug: &str, fields: Value, text: &str, save: u64) -> File {
    let Change::PutPage {
        page, body, chunks, ..
    } = put_text(slug, fields, text)
    else {
        unreachable!()
    };
    File {
        slug: slug.into(),
        save,
        now: Some(Content {
            page,
            body,
            chunks,
            ..Content::default()
        }),
        ..File::default()
    }
}
fn gone(slug: &str, save: u64) -> File {
    File {
        slug: slug.into(),
        save,
        ..File::default()
    }
}
fn moved(from: &str, mut f: File) -> File {
    f.from = Some(from.into());
    f
}
fn links(mut f: File, to: &[&str]) -> File {
    let link = |t: &&str| ((*t).to_owned(), Link::default());
    f.now.as_mut().unwrap().links = to.iter().map(link).collect();
    f
}
fn facts(mut f: File, all: &[&str]) -> File {
    let one = |t: &&str| {
        let f = Fact {
            text: (*t).into(),
            visibility: "world".into(),
            confidence: 1.0,
            ..Fact::default()
        };
        (f, None)
    };
    f.now.as_mut().unwrap().facts = all.iter().map(one).collect();
    f
}
/// The next commit in the store.
fn next(e: &Engine, files: Vec<File>) -> Commit {
    let after = e.store.snapshot().unwrap();
    let after = after.unchecked().followed("s").unwrap();
    let n: u64 = after.as_ref().map_or(0, |a| a.parse().unwrap());
    let names = files.iter().map(|f| f.slug.clone()).collect();
    Commit {
        source: "s".into(),
        id: format!("{}", n + 1),
        since: after.map_or(Since::Nothing(names), Since::Commit),
        at: common::AT.into(),
        files,
        answers: Vec::new(),
    }
}
fn go(e: &Engine, files: Vec<File>) -> Vec<Followed> {
    let c = next(e, files);
    let done = e.follow(&c).unwrap().unwrap();
    assert_eq!(e.follow(&c).unwrap(), None, "the same commit again");
    done
}
fn text(b: &Brain, page: u64) -> Option<String> {
    let body = b.now().read_body(&Caller::local(), page).unwrap();
    body.map(|b| b.truth)
}
/// The number of the newest save.
fn newest(b: &Brain) -> u64 {
    b.now().applied
}
fn row(b: &Brain, page: u64) -> Page {
    b.now().unchecked().get(page, 0).unwrap().unwrap()
}
fn on_page(e: &Engine, page: u64) -> BTreeMap<u64, String> {
    let v = e.store.snapshot().unwrap();
    let r = v.unchecked();
    let all = r.facts_of(page).unwrap().into_iter();
    all.map(|id| (id, r.get::<Fact>(id, 0).unwrap().unwrap()))
        .filter(|(_, f)| f.page == page)
        .map(|(id, f)| (id, f.text))
        .collect()
}
fn targets(b: &Brain, page: u64) -> Vec<u64> {
    let v = b.now();
    let all = v.read_links(&Caller::local(), page, Way::From, &[], 99);
    all.unwrap().items.into_iter().map(|l| l.1.to).collect()
}

/// Killed right after it, the store is at the commit, and the pages have the numbers they had. A commit that doesn't fit changes nothing.
#[test]
fn a_commit_is_followed_once_and_as_a_whole() {
    let b = Brain::with_people("once");
    let saved = b.go(put("saved", json!({})));
    let done = go(
        &b.e,
        vec![
            file("a", json!({}), "one", 0),
            file("b", json!({}), "two", 0),
        ],
    );
    let killed = b.dir.at("killed");
    copy_files(&b.dir.at("brain"), &killed);
    assert_eq!(state(&open(&killed)), state(&b.e));
    let before = state(&b.e);
    for (after, files, why) in [
        (
            Some("0".to_owned()),
            vec![],
            "another_commit: the store is at 1",
        ),
        (
            Some("1".to_owned()),
            vec![file("c", json!({}), "x", 0), file("c", json!({}), "y", 0)],
            "not_one_page_for_each_file: c",
        ),
        (
            Some("1".to_owned()),
            vec![file("c", json!({}), "x", 0), file("d", json!(7), "y", 0)],
            "frontmatter_not_a_map",
        ),
    ] {
        let c = Commit {
            since: Since::Commit(after.unwrap()),
            ..next(&b.e, files)
        };
        let Err(Error::Refused(is)) = b.e.follow(&c) else {
            panic!("{why}")
        };
        assert_eq!(is, why);
        assert_eq!(state(&b.e), before);
    }
    for (d, t) in done.iter().zip(["one", "two"]) {
        assert_eq!(text(&b, d.page).unwrap(), t);
        assert!(b.sees("bob", d.page));
    }
    assert_eq!(row(&b, saved).waits, newest(&b) - 1);
    // And saves go on after it, also through a kill.
    b.go(put("later", json!({})));
    copy_files(&b.dir.at("brain"), &killed);
    assert_eq!(state(&open(&killed)), state(&b.e));
}

/// GBrain's own saves come back from Git in their order, while newer ones wait.
#[test]
fn a_commit_does_not_undo_a_newer_save() {
    let b = Brain::with_people("newer");
    let p = b.go(put_text("p", json!({}), "first"));
    let first = newest(&b);
    b.go(put_text("p", json!({}), "second"));
    let second = newest(&b);
    let is = |outcome| vec![Followed { page: p, outcome }];
    let done = go(&b.e, vec![file("p", json!({}), "first", first)]);
    assert_eq!(done, is(Outcome::HasNewerSave));
    assert_eq!(
        (text(&b, p).unwrap(), row(&b, p).waits),
        ("second".into(), second)
    );
    let versions = |b: &Brain| b.now().read_versions(&Caller::local(), p).unwrap().len();
    let had = versions(&b);
    let done = go(&b.e, vec![file("p", json!({}), "second", second)]);
    assert_eq!(done, is(Outcome::AsInGit));
    assert_eq!(
        (row(&b, p).waits, versions(&b)),
        (0, had),
        "it was there already"
    );

    // Renamed, and then deleted. The older commits know it by its older name.
    b.go(put_text("p", json!({}), "third"));
    let third = newest(&b);
    b.go(rename("p", "q"));
    let renamed = newest(&b);
    b.go(delete("q"));
    let deleted = newest(&b);
    let done = go(&b.e, vec![file("p", json!({}), "third", third)]);
    assert_eq!(done, is(Outcome::HasNewerSave));
    let done = go(
        &b.e,
        vec![moved("p", file("q", json!({}), "third", renamed))],
    );
    assert_eq!(done, is(Outcome::HasNewerSave));
    assert!(text(&b, p).is_none());
    go(&b.e, vec![gone("q", deleted)]);
    assert!(text(&b, p).is_none() && row(&b, p).waits == 0);

    // From outside: Git's version counts, and the waiting save is for the queue to keep.
    let w = b.go(put_text("w", json!({}), "waits"));
    let done = go(&b.e, vec![file("w", json!({}), "from outside", 0)]);
    assert_eq!(done[0].page, w);
    assert_eq!(
        (text(&b, w).unwrap(), row(&b, w).waits),
        ("from outside".into(), 0)
    );
    b.go(put_text("w", json!({}), "waits again"));
    go(&b.e, vec![gone("w", 0)]);
    assert!(text(&b, w).is_none());
}

/// Moved, swapped, or gone and back: it's the same page, with what was said about it.
#[test]
fn a_page_keeps_its_number_wherever_its_file_goes() {
    let b = Brain::with_people("moves");
    let all = go(
        &b.e,
        vec![
            file("a", json!({}), "text a", 0),
            links(file("b", json!({}), "text b", 0), &["a"]),
        ],
    );
    let (p, q) = (all[0].page, all[1].page);
    let f = b.go(fact(Some("a"), Some("b"), "said on a about b"));
    let same = |b: &Brain, a: &str, c: &str| {
        let v = b.now();
        let at = |s| v.unchecked().page_at("s", s).unwrap();
        assert_eq!((at(a), at(c)), (Some(p), Some(q)));
        assert_eq!(targets(b, q), [p]);
        let f = v.read_fact(&Caller::member("bob"), f).unwrap().unwrap();
        assert_eq!((f.page, f.about), (p, q));
    };
    same(&b, "a", "b");
    go(
        &b.e,
        vec![
            moved("a", file("b", json!({}), "text a", 0)),
            moved("b", links(file("a", json!({}), "text b", 0), &["b"])),
        ],
    );
    same(&b, "b", "a");
    // Another file is put where one was that moves away in the same commit.
    let done = go(
        &b.e,
        vec![
            file("b", json!({}), "a new one", 0),
            moved("b", file("c", json!({}), "text a", 0)),
        ],
    );
    assert!(![p, q].contains(&done[0].page) && done[1].page == p);
    same(&b, "c", "a");
    assert_eq!(text(&b, done[0].page).unwrap(), "a new one");
    // A file is moved over another one.
    let done = go(&b.e, vec![moved("b", file("d", json!({}), "a new one", 0))]);
    let over = done[0].page;
    let e = go(&b.e, vec![file("e", json!({}), "is replaced", 0)])[0].page;
    go(&b.e, vec![moved("d", file("e", json!({}), "a new one", 0))]);
    assert_eq!(b.now().unchecked().page_at("s", "e").unwrap(), Some(over));
    assert!(text(&b, e).is_none());

    go(&b.e, vec![gone("c", 0)]);
    assert!(
        b.now()
            .read_fact(&Caller::member("bob"), f)
            .unwrap()
            .is_none()
    );
    go(&b.e, vec![file("c", json!({}), "text a", 0)]);
    same(&b, "c", "a");
}

/// Git never had it, or has it no more. Nothing in a commit opens, removes or replaces it, but a file of its name.
#[test]
fn a_commit_never_opens_a_private_page() {
    let b = Brain::with_people("private");
    let p = go(&b.e, vec![file("p", json!({}), "was open", 0)])[0].page;
    assert!(b.sees("bob", p));
    let answer = b.save(&set("p", "visibility", "private".into()));
    assert_eq!(answer["page"], p);
    let marked = newest(&b);
    let mut c = put_text("p", json!({}), "the secret");
    let Change::PutPage { page, .. } = &mut c else {
        unreachable!()
    };
    page.title = "p".into();
    assert_eq!(b.save(&c)["private"], true);
    let hidden = |b: &Brain| {
        assert!(!b.sees("bob", p) && b.sees("owner", p));
        text(b, p).unwrap()
    };
    // Its file is taken out of Git, by GBrain or by somebody else.
    let done = go(&b.e, vec![gone("p", marked)]);
    assert_eq!(done[0].outcome, Outcome::HasNewerSave);
    let done = go(&b.e, vec![gone("p", newest(&b))]);
    assert_eq!(done[0].outcome, Outcome::Nothing);
    let done = go(&b.e, vec![gone("p", 0)]);
    assert_eq!(done[0].outcome, Outcome::Nothing);
    assert_eq!(hidden(&b), "the secret");
    // Somebody puts one there. The text is no secret, but what was said before is.
    let done = go(&b.e, vec![file("p", json!({}), "from outside", 0)]);
    assert_eq!((done[0].page, done[0].outcome), (p, Outcome::StaysPrivate));
    assert_eq!(hidden(&b), "from outside");
    let old = b.now().read_versions(&Caller::member("owner"), p).unwrap();
    assert!(
        old.iter()
            .any(|(_, v)| v.truth == "the secret" && v.is_private())
    );
    // Only its owner opens it.
    b.go(lift(p));
    let lifted = newest(&b);
    go(
        &b.e,
        vec![file(
            "p",
            json!({ "visibility": "world" }),
            "from outside",
            lifted,
        )],
    );
    assert!(b.sees("bob", p));
    assert!(
        !b.now()
            .read_versions(&Caller::member("bob"), p)
            .unwrap()
            .iter()
            .any(|(_, v)| v.truth == "the secret")
    );
    // A file that says so itself.
    let done = go(&b.e, vec![file("m", private(), "marked in its file", 0)]);
    assert!(!b.sees("bob", done[0].page) && b.sees("owner", done[0].page));
}

/// An older checkout, or a commit made before the purge, brings a purged file again.
#[test]
fn a_commit_brings_no_purged_page_back() {
    let b = Brain::with_people("purged");
    let p = b.go(put_text("p", json!({}), "purged words"));
    let saved = newest(&b);
    b.save(&purge(p));
    for save in [saved, 0] {
        let done = go(&b.e, vec![file("p", json!({}), "purged words", save)]);
        assert_eq!(
            done[0],
            Followed {
                page: 0,
                outcome: Outcome::WasPurged
            }
        );
    }
    go(&b.e, vec![gone("p", newest(&b))]);
    // Written again on purpose, it stays, whatever else about its file changes.
    let again = b.go(put_text("p", json!({}), "purged words"));
    go(&b.e, vec![file("p", json!({}), "purged words", newest(&b))]);
    let done = go(
        &b.e,
        vec![file("p", json!({ "tag": "x" }), "purged words", 0)],
    );
    assert_eq!(
        done[0],
        Followed {
            page: again,
            outcome: Outcome::AsInGit
        }
    );
    assert_eq!(row(&b, again).frontmatter["tag"], "x");
}

/// A link may come before the page it points at, in a save as well.
#[test]
fn a_link_finds_its_page_whichever_comes_first() {
    let b = Brain::with_people("links");
    let first = go(
        &b.e,
        vec![links(file("a", json!({}), "a", 0), &["b", "never"])],
    )[0]
    .page;
    let mut c = put("saved", json!({}));
    if let Change::PutPage { links, .. } = &mut c {
        links.push(("b".into(), Link::default()));
    }
    let saved = b.go(c);
    assert!(targets(&b, first).is_empty() && targets(&b, saved).is_empty());
    let to = go(&b.e, vec![file("b", json!({}), "b", 0)])[0].page;
    assert_eq!(
        (targets(&b, first), targets(&b, saved)),
        (vec![to], vec![to])
    );
    assert_eq!(b.now().unchecked().backlinks(to).unwrap().len(), 2);
    // Taken out before there is such a page.
    go(&b.e, vec![file("a", json!({}), "a", 0)]);
    let never = b.go(put("never", json!({})));
    assert!(b.now().unchecked().backlinks(never).unwrap().is_empty());
    assert_eq!(targets(&b, saved), [to]);
}

/// The file's facts are the page's facts. Those keep their numbers, and what only the brain knows stays.
#[test]
fn facts_keep_their_numbers_and_go_with_their_line() {
    let b = Brain::with_people("facts");
    let p = go(
        &b.e,
        vec![facts(
            file("p", json!({}), "p", 0),
            &["it rains", "it snows"],
        )],
    )[0]
    .page;
    let had = on_page(&b.e, p);
    assert_eq!(had.len(), 2);
    let own = b.go(fact(Some("p"), Some("p"), "only the brain knows"));
    let to_file = b.go(fact(Some("p"), None, "It hails."));
    let saved = newest(&b);
    let file_now = facts(file("p", json!({}), "p", saved), &["it rains", "it hails"]);
    go(&b.e, vec![file_now.clone()]);
    let now = on_page(&b.e, p);
    let rains = *had.iter().find(|f| f.1 == "it rains").unwrap().0;
    let expected: BTreeSet<u64> = [rains, own, to_file].into();
    assert_eq!(now.keys().copied().collect::<BTreeSet<_>>(), expected);
    // Ended or withdrawn here, before Git has that: an older version of the file changes nothing.
    b.save(&Change::EndFact {
        fact: rains,
        at: common::AT.into(),
    });
    b.save(&Change::WithdrawFact {
        source: "s".into(),
        subject: String::new(),
        text: "it hails".into(),
    });
    let ended = |b: &Brain| {
        !b.now()
            .unchecked()
            .get::<Fact>(rains, 0)
            .unwrap()
            .unwrap()
            .expired_at
            .is_empty()
    };
    assert_eq!(
        go(&b.e, vec![file_now.clone()])[0].outcome,
        Outcome::HasNewerSave
    );
    assert!(ended(&b) && !on_page(&b.e, p).contains_key(&to_file));
    // Withdrawn words stay away also if the file still has them.
    let mut outside = file_now;
    outside.save = 0;
    go(&b.e, vec![outside]);
    assert!(!on_page(&b.e, p).values().any(|t| t.contains("hails")));
}

/// The file says which fact replaced another, and later that the older one holds after all.
#[test]
fn a_fact_that_holds_again_is_replaced_by_nothing() {
    let b = Brain::with_people("holds-again");
    let numbered = |n: u64, text: &str, by: u64| {
        let mut f = facts(file("p", json!({}), "p", 0), &[text]).now.unwrap();
        let (mut fact, about) = f.facts.remove(0);
        fact.kept = json!({ "row_num": n });
        if by != 0 {
            (fact.superseded_by, fact.expired_at) = (by, common::AT.into());
        }
        (fact, about)
    };
    let mut replaced = Vec::new();
    for by in [2, 0] {
        let mut f = file("p", json!({}), "p", 0);
        f.now.as_mut().unwrap().facts = vec![numbered(1, "one", by), numbered(2, "two", 0)];
        go(&b.e, vec![f]);
        let v = b.now();
        let all = v.unchecked().facts_of(common::page_of(&b.e, "p")).unwrap();
        let rows = all
            .iter()
            .map(|id| (*id, v.unchecked().get::<Fact>(*id, 0).unwrap().unwrap()));
        let rows: Vec<_> = rows.collect();
        let one = &rows.iter().find(|r| r.1.text == "one").unwrap().1;
        let two = rows.iter().find(|r| r.1.text == "two").unwrap().0;
        replaced.push((one.superseded_by == two, one.superseded_by == 0));
    }
    assert_eq!(replaced, [(true, false), (false, true)]);
}

/// The commit that the store was at is gone from the history, or it never was at one. What Git doesn't have stays.
#[test]
fn a_store_that_follows_from_nothing_has_what_git_has() {
    let b = Brain::with_people("from-nothing");
    let done = go(
        &b.e,
        ["stays", "goes", "hidden"]
            .map(|s| file(s, json!({}), s, 0))
            .into(),
    );
    let [stays, goes, hidden] = [0, 1, 2].map(|i: usize| done[i].page);
    b.save(&set("hidden", "visibility", "private".into()));
    let waits = b.go(put("waits", json!({})));
    let other = b.go(common::in_source("other", put("goes", json!({}))));
    let c = Commit {
        id: "of another history".into(),
        since: Since::Nothing(["stays", "new"].map(Into::into).into()),
        ..next(&b.e, vec![file("new", json!({}), "new", 0)])
    };
    let new = b.e.follow(&c).unwrap().unwrap()[0].page;
    let there = |p| b.now().read_page(&Caller::local(), p).unwrap().is_some();
    assert!([stays, hidden, waits, other, new].into_iter().all(there));
    assert!(!there(goes));
    assert_eq!(b.go(common::restore(goes)), goes);
}

/// The store is gone. The new one has the brain's number, goes on after its newest change, and brings back nothing that was purged or withdrawn.
#[test]
fn a_store_is_rebuilt_from_git() {
    let b = Brain::with_people("rebuilt");
    let bad = b.go(put_text("bad", json!({}), "purged words"));
    let before = newest(&b);
    b.save(&purge(bad));
    b.go(fact(None, None, "it rains"));
    b.save(&Change::WithdrawFact {
        source: "s".into(),
        subject: String::new(),
        text: "it rains".into(),
    });
    let v = b.now();
    let refused = v.unchecked().refused(0).unwrap();
    assert_eq!(v.unchecked().refused(before).unwrap(), refused);
    assert!(v.unchecked().refused(v.applied).unwrap().is_empty());
    let new = New {
        brain: b.e.store.id(),
        salt: *b.e.store.salt(),
        applied: v.applied,
    };

    let dir = b.dir.at("new");
    let make = |new: &New| Store::rebuild(&dir, 1 << 20, Arc::default(), new);
    let files = [
        file("bad", json!({}), "purged words", 0),
        facts(file("p", json!({}), "p", 0), &["it rains", "it snows"]),
    ];
    for _killed in [true, false] {
        let store = make(&new).unwrap();
        store
            .write(Durability::Immediate, |w| w.refuse_again(&refused))
            .unwrap();
        let done = store.put_files("s", &files, common::AT).unwrap();
        let is = |i: usize| done[i].outcome;
        assert_eq!([is(0), is(1)], [Outcome::WasPurged, Outcome::AsInGit]);
        drop(store);
        let Err(Error::Refused(why)) = Store::open(&dir, 1 << 20).map(drop) else {
            panic!("it opened")
        };
        assert!(why.contains("half_loaded"), "{why}");
        let another = New { brain: 7, ..new };
        assert!(make(&another).is_err());
    }
    let store = make(&new).unwrap();
    let answers = vec![Answered {
        request: "r1".into(),
        payload: "asked".into(),
        answer: json!({ "page": 1 }),
    }];
    let c = Commit {
        source: "s".into(),
        id: "1".into(),
        since: Since::Nothing(files.iter().map(|f| f.slug.clone()).collect()),
        at: common::AT.into(),
        files: Vec::new(),
        answers,
    };
    store.follow(&c).unwrap();
    store.write(Durability::Immediate, |w| w.whole()).unwrap();
    drop(store);
    assert!(make(&new).is_err(), "it's whole");
    let e = open(&dir);
    assert_eq!(e.store.id(), new.brain);
    let p = common::page_of(&e, "p");
    assert_eq!(
        on_page(&e, p).into_values().collect::<Vec<_>>(),
        ["it snows"]
    );
    let done = e.commit(&put("later", json!({})), None).unwrap();
    assert!(done["lsn"].as_u64().unwrap() > new.applied);
    // The save behind that request is in Git, so it isn't done again.
    assert!(e.commit(&put("twice", json!({})), Some("r1")).is_err());
    assert!(
        e.store
            .snapshot()
            .unwrap()
            .unchecked()
            .page_at("s", "twice")
            .unwrap()
            .is_none()
    );
}

/// Files don't say whose their source is. A new store that wasn't told either keeps it closed.
#[test]
fn a_rebuilt_private_source_stays_closed_until_it_is_said_whose_it_is() {
    for told in [true, false] {
        let dir = Dir::new(&format!("closed-{told}"));
        let new = New {
            brain: 7,
            salt: [1; 32],
            applied: 9,
        };
        let store = Store::rebuild(&dir.at("brain"), 1 << 20, Arc::default(), &new).unwrap();
        let mine = Change::PutSource(Source {
            id: "mine".into(),
            private_to: "alice".into(),
            ..Source::default()
        });
        let people = ["alice", "bob", "owner"].map(common::member);
        let owner = Change::PutSettings(Settings {
            owner: "owner".into(),
        });
        store
            .write(Durability::Immediate, |w| {
                for (n, c) in (10..).zip(told.then_some(&mine).into_iter().chain(&people)) {
                    w.apply(c, n, 1)?;
                }
                w.apply(&owner, 20, 1).map(|_| ())
            })
            .unwrap();
        let mut f = file("p", json!({}), "p", 0);
        f.now.as_mut().unwrap().page.source = "mine".into();
        store.put_files("mine", &[f], common::AT).unwrap();
        store.write(Durability::Immediate, |w| w.whole()).unwrap();
        drop(store);
        let e = open(&dir.at("brain"));
        let read = || {
            let v = e.store.snapshot().unwrap();
            let p = v.unchecked().page_at("mine", "p").unwrap().unwrap();
            ["alice", "bob", "owner"].map(|w| {
                let c = Caller::member(w);
                v.read_page(&c, p).unwrap().is_some()
            })
        };
        assert_eq!(read(), [told, false, false]);
        e.commit(&mine, None).unwrap();
        assert_eq!(read(), [true, false, false]);
    }
}

/// The commit has the number before the save's, and dies with the process.
#[test]
fn a_save_that_is_confirmed_while_a_commit_goes_to_disk_outlives_a_crash() {
    let b = Brain::with_people("meanwhile");
    let c = Commit {
        source: "s".into(),
        id: "1".into(),
        since: Since::Nothing(["by-hand".into()].into()),
        at: common::AT.into(),
        files: vec![file("by-hand", json!({}), "by hand", 0)],
        answers: Vec::new(),
    };
    let ((here, paused), (go_on, wait)) = (channel(), channel());
    *b.e.store.io.pause.lock().unwrap() = Some((here, wait));
    let cut = b.dir.at("cut");
    std::thread::scope(|s| {
        let following = s.spawn(|| b.e.follow(&c));
        paused.recv().unwrap();
        b.go(put("save-0", json!({})));
        copy_files(&b.dir.at("brain"), &cut);
        go_on.send(()).unwrap();
        following.join().unwrap().unwrap();
    });
    for n in 0..4 {
        let e = open(&cut);
        for i in 0..=n {
            common::page_of(&e, &format!("save-{i}"));
        }
        e.checkpoint().unwrap();
        let next = put(&format!("save-{}", n + 1), json!({}));
        e.commit(&next, None).unwrap();
        // It dies again, with nothing written on the way out.
        let next = b.dir.at(&format!("cut-{n}"));
        copy_files(&cut, &next);
        drop(e);
        copy_files(&next, &cut);
    }
}

/// Files that a save is about to put into Git can be read at once, and the commit then changes nothing.
#[test]
fn files_of_a_save_are_there_before_their_commit() {
    let b = Brain::with_people("before");
    let old = go(
        &b.e,
        vec![file("a", json!({}), "a", 0), file("b", json!({}), "b", 0)],
    );
    let put = |files: &[File]| {
        let save = |w: &mut Writer| {
            let lsn = w.applied()? + 1;
            w.put_files("s", files, common::AT, false, lsn)
        };
        b.e.store.write(Durability::None, save).unwrap()
    };
    let n = newest(&b) + 1;
    let files = [
        file("a", json!({}), "a, changed", n),
        gone("b", n),
        file("c", private(), "c", n),
    ];
    let done = put(&files);
    let there = || {
        let page = |p: u64| {
            (
                text(&b, p),
                b.sees("bob", p),
                b.now().read_versions(&Caller::local(), p).unwrap().len(),
            )
        };
        [old[0].page, old[1].page, done[2].page].map(page)
    };
    let was = there();
    assert_eq!(was[0], (Some("a, changed".into()), true, 1));
    assert_eq!((&was[1].0, &was[2]), (&None, &(Some("c".into()), false, 0)));
    assert!(
        [old[0].page, old[1].page, done[2].page]
            .iter()
            .all(|p| row(&b, *p).waits == n)
    );
    // The private one isn't in the commit.
    go(&b.e, files[..2].to_vec());
    assert_eq!(there(), was);
    assert_eq!(
        [old[0].page, old[1].page, done[2].page].map(|p| row(&b, p).waits),
        [0, 0, n]
    );
}

/// What Git holds of a page: its text, where it links to, and its facts.
#[derive(Clone, Debug, Default, PartialEq)]
struct Held {
    text: String,
    links: BTreeSet<String>,
    facts: BTreeSet<String>,
}
impl Held {
    fn file(&self, slug: &str, save: u64) -> File {
        let to: Vec<&str> = self.links.iter().map(|l| &**l).collect();
        let said: Vec<&str> = self.facts.iter().map(|l| &**l).collect();
        facts(links(file(slug, json!({}), &self.text, save), &to), &said)
    }
}
/// What Bob reads: each page by its name, with links to pages that are there.
fn read_all(e: &Engine) -> BTreeMap<String, Held> {
    let v = e.store.snapshot().unwrap();
    let bob = Caller::member("bob");
    let mut out = BTreeMap::new();
    for p in e.store.newest().readable(&bob).iter() {
        let p = u64::from(p);
        let row = v.read_page(&bob, p).unwrap().unwrap();
        let links = v.read_links(&bob, p, Way::From, &[], 99).unwrap();
        let to = |l: (u64, Link)| v.read_page(&bob, l.1.to).unwrap().unwrap().slug;
        let held = Held {
            text: v.read_body(&bob, p).unwrap().unwrap().truth,
            links: links.items.into_iter().map(to).collect(),
            facts: on_page(e, p).into_values().collect(),
        };
        assert!(out.insert(row.slug, held).is_none());
    }
    out
}

/// Without links to pages that were moved. Those go by the page for as long as the store knows its old name, and the files alone don't say that.
fn said(mut all: BTreeMap<String, Held>, moved_away: &BTreeSet<String>) -> BTreeMap<String, Held> {
    for h in all.values_mut() {
        h.links.retain(|l| !moved_away.contains(l));
    }
    all
}

/// People save, others change files in Git, commits come late, and the process is killed. In the end the store says what Git says, and so does one that is
/// built from the files alone.
#[test]
#[allow(clippy::too_many_lines)]
fn the_store_ends_up_as_git_is() {
    let env = |name: &str, d: u64| std::env::var(name).map_or(d, |v| v.parse().unwrap());
    let (mut newer, mut conflicts, mut kills, mut compared) = (0, 0, 0, 0);
    for seed in 0..env("SEEDS", 100) {
        let r = &mut Random::new(seed);
        let dir = Dir::new(&format!("as-git-{seed}"));
        let mut at = dir.at("brain0");
        let mut e = open(&at);
        let people = [common::member("bob"), common::member("owner")];
        for c in people.into_iter().chain([common::open_source("s")]) {
            e.commit(&c, None).unwrap();
        }
        let owner = Settings {
            owner: "owner".into(),
        };
        e.commit(&Change::PutSettings(owner), None).unwrap();
        let names = ["a", "b", "c", "d", "e", "f"];
        // The files in Git, those as GBrain has saved them, and the pages that are private.
        let mut git: BTreeMap<String, Held> = BTreeMap::new();
        let mut saved: BTreeMap<String, Held> = BTreeMap::new();
        let mut hidden: BTreeSet<String> = BTreeSet::new();
        // Names that a page had, or has now for another one.
        let mut moved_away: BTreeSet<String> = BTreeSet::new();
        // The moves, and the old names that a page had after each.
        let mut moves: Vec<(String, String)> = Vec::new();
        let mut had: BTreeSet<(usize, String)> = BTreeSet::new();
        // Files of saves that aren't in Git yet, and commits that the store hasn't followed.
        let mut waiting: Vec<File> = Vec::new();
        let mut commits: Vec<Vec<File>> = Vec::new();
        for step in 0..env("STEPS", 70) {
            let slug = (*r.pick(&names)).to_owned();
            let some = |r: &mut Random| Held {
                text: format!("text {seed} {step}"),
                links: (0..r.below(3))
                    .map(|_| (*r.pick(&names)).to_owned())
                    .collect(),
                facts: (0..r.below(3))
                    .map(|_| format!("fact {}", r.below(5)))
                    .collect(),
            };
            let save = |e: &Engine, c: &Change| {
                let done = e.commit(c, None).unwrap();
                (done["lsn"].as_u64().unwrap(), done["private"] == true)
            };
            match r.below(16) {
                0..=4 => {
                    let mut new = some(r);
                    // A save says nothing about facts, so the file keeps those it has.
                    new.facts = saved.get(&slug).cloned().unwrap_or_default().facts;
                    let mut c = put_text(&slug, json!({}), &new.text);
                    if let Change::PutPage { links, .. } = &mut c {
                        *links = new
                            .links
                            .iter()
                            .map(|l| (l.clone(), Link::default()))
                            .collect();
                    }
                    let (n, is_private) = save(&e, &c);
                    if is_private {
                        hidden.insert(slug);
                    } else {
                        waiting.push(new.file(&slug, n));
                        saved.insert(slug, new);
                    }
                }
                5 if saved.contains_key(&slug) => {
                    let said = format!("fact {}", r.below(5));
                    let held = saved.get_mut(&slug).unwrap();
                    if held.facts.insert(said.clone()) {
                        let mut c = fact(Some(&slug), None, &said);
                        if let Change::PutFact { fact, .. } = &mut c {
                            fact.in_file = true;
                        }
                        let (n, _) = save(&e, &c);
                        waiting.push(held.file(&slug, n));
                    }
                }
                6 if step % 3 == 0 && saved.contains_key(&slug) => {
                    let to = format!("{}{step}", &slug[..1]);
                    if !saved.contains_key(&to) && !hidden.contains(&to) {
                        let held = saved.remove(&slug).unwrap();
                        let (n, _) = save(&e, &rename(&slug, &to));
                        waiting.push(moved(&slug, held.file(&to, n)));
                        saved.insert(to.clone(), held);
                        moves.push((slug.clone(), to.clone()));
                        moved_away.extend([slug, to]);
                    }
                }
                7 if saved.remove(&slug).is_some() => {
                    waiting.push(gone(&slug, save(&e, &delete(&slug)).0));
                }
                8 if step % 3 == 0 && saved.remove(&slug).is_some() => {
                    let (n, _) = save(&e, &set(&slug, "visibility", "private".into()));
                    waiting.push(gone(&slug, n));
                    hidden.insert(slug);
                }
                // Somebody else changes a file. The host has followed everything before it takes that in.
                9..=11 if !hidden.contains(&slug) => {
                    for c in commits.drain(..) {
                        go(&e, c);
                    }
                    let was = git.get(&slug).cloned();
                    // A save of the same page that waits, by whatever name, is put aside.
                    let of_page =
                        |f: &File, name: &str| f.slug == name || f.from.as_deref() == Some(name);
                    if waiting.iter().any(|f| of_page(f, &slug)) {
                        continue;
                    }
                    let f = if was.is_some() && r.one_in(4) {
                        git.remove(&slug);
                        gone(&slug, 0)
                    } else {
                        let new = some(r);
                        git.insert(slug.clone(), new.clone());
                        new.file(&slug, 0)
                    };
                    conflicts += u32::from(!waiting.is_empty());
                    let done = go(&e, vec![f]);
                    if done[0].outcome == Outcome::StaysPrivate {
                        // A page that was deleted while it was private. The owner is told.
                        git.remove(&slug);
                        hidden.insert(slug);
                        go(&e, vec![]);
                        continue;
                    }
                    match git.get(&slug) {
                        Some(h) => drop(saved.insert(slug, h.clone())),
                        None => drop(saved.remove(&slug)),
                    }
                }
                12 | 13 if !waiting.is_empty() => {
                    // A commit takes some saves, each page once, and nothing beside a move.
                    let n = 1 + r.below(waiting.len());
                    let mut files: BTreeMap<String, File> = BTreeMap::new();
                    for f in waiting.drain(..n) {
                        if f.from.is_some() {
                            commits.push(std::mem::take(&mut files).into_values().collect());
                            commits.push(vec![f]);
                        } else {
                            files.insert(f.slug.clone(), f);
                        }
                    }
                    commits.push(files.into_values().collect());
                    for f in commits.iter().flatten() {
                        if let Some(from) = &f.from {
                            git.remove(from);
                        }
                        match &f.now {
                            None => drop(git.remove(&f.slug)),
                            Some(c) => {
                                let held = Held {
                                    text: c.body.truth.clone(),
                                    links: c.links.iter().map(|l| l.0.clone()).collect(),
                                    facts: c.facts.iter().map(|f| f.0.text.clone()).collect(),
                                };
                                git.insert(f.slug.clone(), held);
                            }
                        }
                    }
                }
                14 if !commits.is_empty() => {
                    let n = 1 + r.below(commits.len());
                    for c in commits.drain(..n) {
                        let done = go(&e, c);
                        newer += done
                            .iter()
                            .filter(|d| d.outcome == Outcome::HasNewerSave)
                            .count();
                    }
                }
                15 => {
                    if r.one_in(2) {
                        e.checkpoint().unwrap();
                    }
                    let to = dir.at(&format!("brain{}", step + 1));
                    copy_files(&at, &to);
                    let again = open(&to);
                    assert_eq!(state(&again), state(&e), "seed {seed} step {step}");
                    (e, at) = (again, to);
                    kills += 1;
                }
                _ => {}
            }
            for (i, (from, _)) in moves.iter().enumerate() {
                if saved.contains_key(from) || hidden.contains(from) {
                    had.insert((i, from.clone()));
                }
            }
            let now = said(read_all(&e), &moved_away);
            let there = |h: &Held| Held {
                links: h
                    .links
                    .iter()
                    .filter(|l| saved.contains_key(*l) && !moved_away.contains(*l))
                    .cloned()
                    .collect(),
                ..h.clone()
            };
            let want: BTreeMap<_, _> = saved.iter().map(|(s, h)| (s.clone(), there(h))).collect();
            assert_eq!(now, want, "seed {seed} step {step}");
        }
        for c in commits.drain(..) {
            go(&e, c);
        }
        for f in waiting.drain(..) {
            go(&e, vec![f]);
        }
        let end = read_all(&e);
        let v = e.store.snapshot().unwrap();
        for s in end.keys() {
            let p = v.unchecked().page_at("s", s).unwrap().unwrap();
            assert_eq!(v.unchecked().get::<Page>(p, 0).unwrap().unwrap().waits, 0);
        }
        // A name that another page has had since the move leads there, if one goes by the files.
        let mut unclear: BTreeSet<String> = BTreeSet::new();
        for (i, (from, to)) in moves.iter().enumerate() {
            let later = moves[i + 1..].iter().any(|m| m.0 == *from);
            if later || had.contains(&(i, from.clone())) || unclear.contains(from) {
                unclear.extend([from.clone(), to.clone()]);
            }
        }
        let end = said(end, &unclear);
        let (refused, others) = (
            v.unchecked().refused(0).unwrap(),
            v.unchecked().other_names().unwrap(),
        );
        // From the files and the pages' earlier names, in any order and any number of commits.
        let new = open(&dir.at("rebuilt"));
        let begin = |w: &mut gbrain_records::store::Writer| {
            w.refuse_again(&refused)?;
            w.names_again(&others)
        };
        new.store.write(Durability::Immediate, begin).unwrap();
        for c in [common::member("bob"), common::open_source("s")] {
            new.commit(&c, None).unwrap();
        }
        let mut files: Vec<File> = saved.iter().map(|(s, h)| h.file(s, 0)).collect();
        if r.one_in(2) {
            // Files that are gone since, and then all there are as one commit. It's killed before that and begins again.
            new.put_files("s", &[file("gone", json!({}), "x", 0)], common::AT)
                .unwrap();
            let some = files.len() / 2;
            for _ in 0..2 {
                new.put_files("s", &files[..some], common::AT).unwrap();
            }
            let mut c = next(&new, files.split_off(some));
            c.since = Since::Nothing(saved.keys().cloned().collect());
            new.follow(&c).unwrap();
            files.clear();
        }
        while !files.is_empty() {
            let n = 1 + r.below(files.len());
            let mut some = Vec::new();
            for _ in 0..n {
                some.push(files.swap_remove(r.below(files.len())));
            }
            go(&new, some);
        }
        new.store
            .write(Durability::Immediate, |w| w.whole())
            .unwrap();
        assert_eq!(said(read_all(&new), &unclear), end, "seed {seed}: rebuilt");
        compared += end.len();
    }
    println!(
        "{newer} files older than a save, {conflicts} changes from outside beside waiting saves, {kills} kills, {compared} pages the same after a rebuild"
    );
    assert!(
        newer > 20 && conflicts > 20 && kills > 50 && compared > 100,
        "control"
    );
}

/// Git has a private row and an open one with the same words, and only an older save. The newer one has the open row still.
#[test]
fn an_older_commit_closes_no_fact_of_somebody_who_says_the_same() {
    let b = Brain::with_people("both-say-it");
    let rows = |all: &[(&str, &str)], save| {
        let texts: Vec<_> = all.iter().map(|f| f.0).collect();
        let mut f = facts(file("p", json!({}), "text", save), &texts);
        let said = f.now.as_mut().unwrap().facts.iter_mut();
        said.zip(all)
            .for_each(|(f, is)| f.0.visibility = is.1.into());
        f
    };
    let p = b.go(put_text("p", json!({}), "first"));
    let both = [("Is ill", "private"), ("Is ill", "world")];
    go(&b.e, vec![rows(&both, newest(&b))]);
    let had = on_page(&b.e, p);
    let read = |who: &str| {
        let (now, all) = (b.now(), on_page(&b.e, p));
        let sees = |id: &&u64| now.read_fact(&Caller::member(who), **id).unwrap().is_some();
        all.keys().filter(sees).count()
    };
    assert_eq!((had.len(), read("owner"), read("bob")), (2, 2, 1));
    b.go(put_text("p", json!({}), "second"));
    let second = newest(&b);
    b.go(put_text("p", json!({}), "third"));
    let done = go(&b.e, vec![rows(&both[..1], second)]);
    assert_eq!(done[0].outcome, Outcome::HasNewerSave);
    assert_eq!((on_page(&b.e, p), read("bob")), (had.clone(), 1));
    // In the other order they are the same two.
    go(&b.e, vec![rows(&[both[1], both[0]], 0)]);
    go(&b.e, vec![rows(&both, 0)]);
    assert_eq!((on_page(&b.e, p), read("bob")), (had, 1));
    // One more is private now, so it was the open one.
    go(&b.e, vec![rows(&[both[0], both[0]], 0)]);
    assert_eq!((on_page(&b.e, p).len(), read("bob")), (2, 0));
}
