//! A brain that follows Git: a save counts at once and waits for its commit, and the store can be made again from Git and what is beside it.

use common::{Dir, copy_files, quiet};
use gbrain_git::{Base, Bytes, File, InGit, Save, Who};
use gbrain_records::access::Caller;
use gbrain_records::beside::{Waiting, private};
use gbrain_records::disk::Io;
use gbrain_records::engine::{Check, Engine, Options};
use gbrain_records::files::{Head, OnDisk, Pages, Text};
use gbrain_records::rebuild::Rebuild;
use gbrain_records::rows::*;
use gbrain_records::store::{Error, Result};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::Ordering::Relaxed;

mod common;

/// Small files: `private` in the first line is the mark, `- ` begins a fact, `-? ` one that can't be read, and `!` a file that can't be.
struct Lines;
impl Pages for Lines {
    fn slug(&self, path: &str) -> Option<String> {
        path.strip_suffix(".md").map(str::to_lowercase)
    }
    fn read(
        &self,
        source: &str,
        path: &str,
        bytes: &[u8],
    ) -> std::result::Result<Option<Text>, String> {
        let text = String::from_utf8_lossy(bytes).into_owned();
        if text.starts_with('!') {
            return Err("it starts with !".into());
        }
        let mut t = Text::default();
        let private = text.lines().next() == Some("private");
        t.content.page = Page {
            source: source.into(),
            slug: self.slug(path).unwrap(),
            kind: "note".into(),
            title: path.into(),
            frontmatter: if private {
                json!({ "visibility": "private" })
            } else {
                Value::Null
            },
            ..Page::default()
        };
        for l in text.lines() {
            if l.starts_with("-? ") {
                t.skipped.push(l.into());
            } else if let Some(f) = l.strip_prefix("- ") {
                let f = Fact {
                    text: f.into(),
                    visibility: "world".into(),
                    confidence: 1.0,
                    ..Fact::default()
                };
                t.content.facts.push((f, None));
            }
        }
        t.content.body.truth = text;
        Ok(Some(t))
    }
}
fn options(io: &Arc<Io>) -> Options {
    Options {
        // Small, so that it's full often.
        log_bytes: 32 << 10,
        io: io.clone(),
        pages: Some(Arc::new(Lines)),
        ..quiet()
    }
}

/// Stands for the repository: all files after each commit, and the saves in it.
#[derive(Clone, Default)]
struct Git(Vec<(Files, Vec<InGit>)>);
type Files = BTreeMap<String, Vec<u8>>;
impl Git {
    fn now(&self) -> BTreeMap<String, Vec<u8>> {
        self.0.last().map(|c| c.0.clone()).unwrap_or_default()
    }
    fn id(&self) -> String {
        format!("commit {}", self.0.len())
    }
    /// Somebody commits by himself.
    fn commit(&mut self, files: &[(&str, Option<&str>)]) {
        let mut all = self.now();
        for (path, text) in files {
            match text {
                Some(t) => drop(all.insert((*path).into(), (*t).into())),
                None => drop(all.remove(*path)),
            }
        }
        self.0.push((all, Vec::new()));
    }
    /// All saves that may go there.
    fn land(&mut self, e: &Engine) {
        let (mut all, mut saves) = (self.now(), Vec::new());
        self.0.push(<_>::default());
        let waiting = e.waiting("s");
        let private = private(&waiting, "s");
        let goes = |(n, w): &(u64, Waiting)| w.held.is_none() && !private.contains(n);
        for (_, w) in waiting.into_iter().filter(goes) {
            for f in &w.saving.save.files {
                if let Some(from) = &f.from {
                    all.remove(from);
                }
                match &f.bytes {
                    Some(b) => drop(all.insert(f.path.clone(), b.0.clone())),
                    None => drop(all.remove(&f.path)),
                }
            }
            saves.push(InGit {
                id: w.saving.save.id.clone(),
                asked: w.saving.save.asked(),
                commit: self.id(),
            });
        }
        *self.0.last_mut().unwrap() = (all, saves);
    }
    fn since(&self, at: Option<&str>) -> Head {
        let none = (BTreeMap::new(), Vec::new());
        let was = at.map_or(0, |a| a["commit ".len()..].parse::<usize>().unwrap());
        let old = if was == 0 { &none } else { &self.0[was - 1] };
        let now = self.now();
        let mut files = Vec::new();
        for path in old.0.keys().chain(now.keys()) {
            let bytes = now.get(path).cloned();
            if bytes.as_ref() != old.0.get(path) && files.iter().all(|f: &OnDisk| f.path != *path) {
                files.push(OnDisk {
                    path: path.clone(),
                    bytes,
                    ..OnDisk::default()
                });
            }
        }
        Head {
            source: "s".into(),
            id: self.id(),
            since: at.map(Into::into),
            all: now.keys().cloned().collect(),
            at: common::AT.into(),
            files,
            saves: self.0[was..].iter().flat_map(|c| c.1.clone()).collect(),
            ..Head::default()
        }
    }
    /// The files of saves that landed, also where Git had the same before.
    fn add_saved(&self, e: &Engine, h: &mut Head) {
        for w in e.waiting("s").into_values() {
            if h.saves.iter().all(|s| s.id != w.saving.save.id) {
                continue;
            }
            for f in &w.saving.save.files {
                for path in std::iter::once(&f.path).chain(&f.from) {
                    if h.files.iter().all(|f| f.path != *path) {
                        h.files.push(OnDisk {
                            path: path.clone(),
                            bytes: self.now().get(path).cloned(),
                            ..OnDisk::default()
                        });
                    }
                }
            }
        }
    }
    fn follow(&self, e: &Engine) -> Result<()> {
        let at = e.store.snapshot()?.unchecked().followed("s")?;
        let mut h = self.since(at.as_deref());
        self.add_saved(e, &mut h);
        e.follow_head(&h).map(|_| ())
    }
}
fn is_private(e: &Engine, path: &str) -> bool {
    let v = e.store.snapshot().unwrap();
    let Some(slug) = Lines.slug(path) else {
        return false;
    };
    let page = v.unchecked().page_from("s", &slug, path).unwrap();
    page.is_some_and(|p| p.1.is_private())
}
/// Opens the brain, and makes its store first if it isn't there.
fn open(dir: &Path, git: &Git, o: &Options) -> Result<Engine> {
    if let Some(mut r) = Rebuild::begin(dir, o)? {
        if !git.0.is_empty() {
            let mut h = git.since(None);
            let files = std::mem::take(&mut h.files);
            for some in files.chunks(2) {
                r.put("s", some.to_vec(), common::AT, &BTreeSet::new())?;
            }
            r.follow(&mut h)?;
        }
        r.finish()?;
    }
    Engine::with(dir, o)
}
fn brain(name: &str) -> (Dir, Engine, Git) {
    brain_on(name, &Arc::default())
}
fn brain_on(name: &str, io: &Arc<Io>) -> (Dir, Engine, Git) {
    let dir = Dir::new(name);
    let mut git = Git::default();
    git.commit(&[
        ("a.md", Some("text a")),
        ("b.md", Some("text b\n- likes tea")),
    ]);
    let e = open(&dir.at("brain"), &git, &options(io)).unwrap();
    for id in ["bob", "owner"] {
        e.commit(&common::member(id), None).unwrap();
    }
    e.commit(
        &Change::PutSettings(Settings {
            owner: "owner".into(),
        }),
        None,
    )
    .unwrap();
    e.commit(&common::open_source("s"), None).unwrap();
    (dir, e, git)
}

fn saving(id: &str, files: &[(&str, Option<&str>)]) -> Saving {
    let one = |(path, text): &(&str, Option<&str>)| File {
        path: (*path).into(),
        bytes: text.map(|t| Bytes(t.into())),
        base: Base::Nothing,
        from: None,
    };
    Saving {
        source: "s".into(),
        save: Save {
            id: id.into(),
            files: files.iter().map(one).collect(),
            who: Who::default(),
            with: String::new(),
            why: String::new(),
            at: 1,
            settles: Vec::new(),
            asked: String::new(),
        },
        opens: Vec::new(),
        private: Vec::new(),
        beside: Vec::new(),
        purges: Vec::new(),
        purged: Vec::new(),
        undone: false,
        loose: None,
        moved_from: None,
        restores: false,
        after: String::new(),
        frees: Vec::new(),
        apart_from: String::new(),
        answer: Value::Null,
    }
}
/// As its host does, which says what is private.
fn save(e: &Engine, s: &Saving) -> Result<Value> {
    let is_marked = |f: &File| {
        f.bytes
            .as_ref()
            .is_some_and(|b| b.0.starts_with(b"private"))
    };
    let mut s = s.clone();
    let files = s.save.files.iter();
    s.private = files
        .filter(|f| is_marked(f) || is_private(e, &f.path) && !s.opens.contains(&f.path))
        .map(|f| f.path.clone())
        .collect();
    e.commit(&Change::Save(s.clone()), Some(&s.save.id))
}
fn refused(done: Result<Value>) -> String {
    match done {
        Err(Error::Refused(why)) => why,
        other => panic!("{other:?}"),
    }
}
fn text(e: &Engine, slug: &str) -> Option<String> {
    let v = e.store.snapshot().unwrap();
    let page = v.unchecked().page_at("s", slug).unwrap()?;
    v.read_body(&Caller::local(), page)
        .unwrap()
        .map(|b| b.truth)
}
fn sees(e: &Engine, who: &str, slug: &str) -> bool {
    let v = e.store.snapshot().unwrap();
    let page = v.unchecked().page_at("s", slug).unwrap().unwrap();
    common::sees(e, who, page)
}
/// What people get, without numbers, which a rebuild gives anew.
fn seen(e: &Engine) -> String {
    let v = e.store.snapshot().unwrap();
    let r = v.unchecked();
    let mut out = Vec::new();
    r.scan((0, 0), None, |id, _, p: Page| {
        if p.deleted_at.is_none() {
            let body: Body = r.get(id, 0)?.unwrap_or_default();
            let mut facts = Vec::new();
            for f in r.facts_of(id)? {
                facts.push(r.get::<Fact>(f, 0)?.unwrap().text);
            }
            facts.sort();
            out.push(format!(
                "{} from {}, private {}, waits {}: {:?} {facts:?}",
                p.slug,
                p.path,
                p.is_private(),
                p.waits > 0,
                body.truth
            ));
        }
        Ok(true)
    })
    .unwrap();
    out.sort();
    out.push(format!("at {:?}", r.followed("s").unwrap()));
    out.push(format!("unread {:?}", r.unread("s").unwrap()));
    for w in e.waiting("s").into_values() {
        let s = &w.saving.save;
        out.push(format!("waits {} {:?} {:?}", s.id, w.held, s.files));
    }
    let access = e.store.newest().access.clone();
    out.push(format!("{:?} {:?}", access.members, access.settings));
    out.join("\n")
}
/// The same brain, made again from Git and what is beside the store.
fn made_again(dir: &Dir, git: &Git, how: &str) -> String {
    let to = dir.at("again");
    copy_files(&dir.at("brain"), &to);
    std::fs::remove_file(to.join("records.redb")).unwrap();
    let o = options(&Arc::default());
    let one = seen(&open(&to, git, &o).unwrap());
    // Once more, from what that one left.
    std::fs::remove_file(to.join("records.redb")).unwrap();
    assert_eq!(one, seen(&open(&to, git, &o).unwrap()), "{how}");
    one
}
fn same_again(dir: &Dir, e: &Engine, git: &Git, how: &str) {
    assert_eq!(seen(e), made_again(dir, git, how), "{how}");
}

#[test]
fn a_save_counts_at_once_and_goes_to_git_once() {
    let (dir, e, mut git) = brain("once");
    let s = saving(
        "s1",
        &[("a.md", Some("new a\n- a fact")), ("c.md", Some("text c"))],
    );
    let first = save(&e, &s).unwrap();
    assert_eq!(text(&e, "a").unwrap(), "new a\n- a fact");
    assert_eq!(e.waiting("s").len(), 1);
    assert_eq!(save(&e, &s).unwrap(), first);
    let other = saving("s1", &[("a.md", Some("other"))]);
    assert_eq!(refused(save(&e, &other)), "idempotency_conflict");
    same_again(&dir, &e, &git, "while it waits");
    git.land(&e);
    git.follow(&e).unwrap();
    assert!(e.waiting("s").is_empty());
    assert_eq!(save(&e, &s).unwrap()["commit"], "commit 2");
    same_again(&dir, &e, &git, "once it's in Git");
    // Made again, the store knows from the commit that it's done, and what was asked.
    std::fs::remove_file(dir.at("again").join("records.redb")).unwrap();
    let e = open(&dir.at("again"), &git, &options(&Arc::default())).unwrap();
    assert_eq!(save(&e, &s).unwrap()["commit"], "commit 2");
    assert_eq!(refused(save(&e, &other)), "idempotency_conflict");
    // Everything goes through files.
    let put = common::put("x", json!({}));
    assert!(refused(e.commit(&put, None)).starts_with("not_in_a_file"));
}

/// The commit has the number before the save's, and dies with the process.
#[test]
fn a_save_that_is_confirmed_while_a_commit_goes_to_disk_outlives_a_crash() {
    let (dir, e, mut git) = brain("meanwhile");
    git.commit(&[("d.md", Some("by hand"))]);
    let ((here, paused), (go_on, wait)) = (std::sync::mpsc::channel(), std::sync::mpsc::channel());
    *e.store.io.pause.lock().unwrap() = Some((here, wait));
    let cut = dir.at("cut");
    std::thread::scope(|s| {
        let following = s.spawn(|| git.follow(&e));
        paused.recv().unwrap();
        save(&e, &saving("s1", &[("a.md", Some("one"))])).unwrap();
        copy_files(&dir.at("brain"), &cut);
        go_on.send(()).unwrap();
        following.join().unwrap().unwrap();
    });
    let o = options(&Arc::default());
    let all = |e: &Engine| -> Vec<String> {
        let all = e.waiting("s").into_values();
        all.map(|w| w.saving.save.id.clone()).collect()
    };
    let mut ids = vec!["s1".to_string()];
    for n in 2..5 {
        let e = open(&cut, &git, &o).unwrap();
        assert_eq!(all(&e), ids);
        e.checkpoint().unwrap();
        ids.push(format!("s{n}"));
        save(&e, &saving(&ids[n - 1], &[("c.md", Some("more"))])).unwrap();
        // Dies again, with nothing written on the way out.
        copy_files(&cut, &dir.at("next"));
        drop(e);
        copy_files(&dir.at("next"), &cut);
        std::fs::remove_file(dir.at("next").join("records.redb")).unwrap();
        assert_eq!(all(&open(&dir.at("next"), &git, &o).unwrap()), ids);
    }
}

#[test]
fn a_check_sees_the_store_as_the_write_finds_it() {
    let (_dir, e, _) = brain("check");
    let s = saving("s1", &[("a.md", Some("new"))]);
    fn check(ok: bool) -> Option<Check> {
        Some(Box::new(move |r| {
            assert!(r.page_at("s", "a")?.is_some());
            if ok {
                Ok(())
            } else {
                Err(Error::Refused("may_not_write".into()))
            }
        }))
    }
    let c = Change::Save(s);
    assert_eq!(
        refused(e.commit_if(&c, Some("s1"), check(false))),
        "may_not_write"
    );
    assert!(e.waiting("s").is_empty() && text(&e, "a").unwrap() == "text a");
    e.commit_if(&c, Some("s1"), check(true)).unwrap();
    assert_eq!(e.waiting("s").len(), 1);
}

/// The save is the newest there is until it's clear that it doesn't fit.
/// A commit that has an older save of ours comes after newer ones that made the page private and gave it another name.
#[test]
fn an_older_save_of_a_page_that_is_private_by_now_makes_no_second_page() {
    let (_dir, e, mut git) = brain("files-older-save");
    save(&e, &saving("s1", &[("pay.md", Some("one\ntwo\nthree"))])).unwrap();
    git.land(&e);
    save(&e, &saving("s2", &[("pay.md", Some("four\nfive\nsix"))])).unwrap();
    let mut moved = saving("s3", &[("new.md", Some("private\nseven"))]);
    moved.save.files[0].from = Some("pay.md".into());
    moved.opens = Vec::new();
    save(&e, &moved).unwrap();
    git.follow(&e).unwrap();
    assert_eq!(text(&e, "pay"), None);
    assert!(text(&e, "new").is_some() && !sees(&e, "bob", "new"));
}
#[test]
fn a_commit_from_outside_waits_for_the_save_to_be_merged() {
    let (dir, e, mut git) = brain("outside");
    save(&e, &saving("s1", &[("a.md", Some("saved"))])).unwrap();
    git.commit(&[("a.md", Some("by hand")), ("b.md", Some("by hand"))]);
    git.follow(&e).unwrap();
    assert_eq!(text(&e, "a").unwrap(), "saved");
    assert_eq!(text(&e, "b").unwrap(), "by hand");
    same_again(&dir, &e, &git, "outside commit");
    let now = [OnDisk {
        path: "a.md".into(),
        bytes: Some(b"by hand".to_vec()),
        ..OnDisk::default()
    }];
    e.hold("s", "s1", &now, common::AT).unwrap();
    assert_eq!(text(&e, "a").unwrap(), "by hand");
    assert!(e.waiting("s").values().all(|w| w.held.is_some()));
    drop(e);
    let e = open(&dir.at("brain"), &git, &options(&Arc::default())).unwrap();
    assert!(e.waiting("s").values().all(|w| w.held.is_some()));
    // It isn't lost once the store is, and it's tried again.
    let copy = dir.at("copy");
    e.copy_beside(&copy).unwrap();
    let to = dir.at("from copy");
    Rebuild::from_copy(&copy, &to, &options(&Arc::default())).unwrap();
    assert_eq!(
        seen(&open(&to, &git, &options(&Arc::default())).unwrap()),
        seen(&e)
    );
    // Somebody merges it.
    let mut s = saving("s2", &[("a.md", Some("both"))]);
    s.save.settles = vec!["s1".into()];
    save(&e, &s).unwrap();
    let all = e.waiting("s");
    assert_eq!(
        all.values()
            .map(|w| &w.saving.save.id[..])
            .collect::<Vec<_>>(),
        ["s2"]
    );
    same_again(&dir, &e, &git, "settled");
    git.land(&e);
    git.follow(&e).unwrap();
    assert_eq!(
        (text(&e, "a").unwrap(), e.waiting("s").len()),
        ("both".into(), 0)
    );
    same_again(&dir, &e, &git, "merged");
}

/// Each save here takes the place of the one before, so one always waits, and a copy without any has lost it.
#[test]
fn a_copy_made_while_somebody_saves_has_every_confirmed_save() {
    let (dir, e, _git) = brain("copy-while-saving");
    save(&e, &saving("s0", &[("a.md", Some("text 0"))])).unwrap();
    let (e, copy) = (&e, &dir.at("copy"));
    let is_done = &std::sync::atomic::AtomicBool::new(false);
    std::thread::scope(|t| {
        t.spawn(move || {
            for n in 1.. {
                let mut s = saving(&format!("s{n}"), &[("a.md", Some(&format!("text {n}")))]);
                s.save.settles = vec![format!("s{}", n - 1)];
                save(e, &s).unwrap();
                if is_done.load(Relaxed) {
                    return;
                }
            }
        });
        let lost = (0..500).filter(|_| {
            e.copy_beside(copy).unwrap();
            let all = std::fs::read(copy).unwrap();
            let all: Value = serde_json::from_slice(&all[..all.len() - 64]).unwrap();
            all["waiting"].as_object().unwrap().is_empty()
        });
        let lost = lost.count();
        is_done.store(true, Relaxed);
        assert_eq!(lost, 0, "copies without the save that was confirmed");
    });
}

/// Only a restart, which reads the log, knows whether the last save is there.
#[test]
fn an_engine_that_stopped_after_a_disk_error_makes_no_copy() {
    let mut stopped = 0;
    for step in 0.. {
        let io = Arc::new(Io::default());
        let (dir, e, _git) = brain_on("copy-after-failure", &io);
        save(&e, &saving("s0", &[("a.md", Some("text 0"))])).unwrap();
        let mut s = saving("s1", &[("a.md", Some(&"text 1 ".repeat(10_000)))]);
        s.save.settles = vec!["s0".into()];
        io.fail_after.store(step, Relaxed);
        let done = save(&e, &s);
        io.fail_after.store(i64::MAX, Relaxed);
        if done.is_ok() {
            break;
        }
        stopped += 1;
        assert!(e.copy_beside(&dir.at("copy")).is_err(), "step {step}");
        assert!(!dir.at("copy").exists());
        drop(e);
        let e = open(&dir.at("brain"), &Git::default(), &options(&Arc::default())).unwrap();
        e.copy_beside(&dir.at("copy")).unwrap();
        assert!(std::fs::read_to_string(dir.at("copy")).unwrap().contains("text "), "step {step}");
    }
    assert!(stopped > 1, "{stopped}");
}

/// Git still has its older text, for everybody. Only the queue and what is beside the store know that it's private now.
#[test]
fn a_page_that_was_marked_private_stays_so_when_the_store_is_made_again() {
    let (dir, e, mut git) = brain("private");
    save(&e, &saving("s1", &[("a.md", Some("private\nthe secret"))])).unwrap();
    let hidden = |e: &Engine, words: &str| {
        assert!(!sees(e, "bob", "a") && sees(e, "owner", "a"));
        assert_eq!(text(e, "a").unwrap(), words);
        assert_eq!(
            e.waiting("s").len(),
            e.waiting("s").values().filter(|w| w.held.is_none()).count()
        );
    };
    hidden(&e, "private\nthe secret");
    git.land(&e);
    git.follow(&e).unwrap();
    assert_eq!(git.now()["a.md"], b"text a");
    // An ordinary save doesn't lift the mark.
    save(&e, &saving("s2", &[("a.md", Some("newest"))])).unwrap();
    hidden(&e, "newest");
    same_again(&dir, &e, &git, "private");
    // Also without the log: from a copy of what is beside the store.
    e.copy_beside(&dir.at("copy")).unwrap();
    let to = dir.at("from copy");
    Rebuild::from_copy(&dir.at("copy"), &to, &options(&Arc::default())).unwrap();
    let again = open(&to, &git, &options(&Arc::default())).unwrap();
    hidden(&again, "newest");
    assert_eq!(seen(&again), seen(&e));

    // Its owner opens it, with other words. Git gets those and none of the secret ones.
    let mut s = saving("s3", &[("a.md", Some("for all"))]);
    s.opens = vec!["a.md".into()];
    save(&e, &s).unwrap();
    assert_eq!(e.waiting("s").len(), 1);
    assert!(sees(&e, "bob", "a"));
    let v = e.store.snapshot().unwrap();
    let page = v.unchecked().page_at("s", "a").unwrap().unwrap();
    let old = v.read_versions(&Caller::member("bob"), page).unwrap();
    assert!(old.iter().all(|(_, v)| v.truth == "text a"), "{old:?}");
    drop(v);
    same_again(&dir, &e, &git, "opened");
    git.land(&e);
    git.follow(&e).unwrap();
    assert!(sees(&e, "bob", "a") && e.waiting("s").is_empty());
    same_again(&dir, &e, &git, "opened and in Git");
    let mut s = saving("s4", &[("a.md", Some("private\nx"))]);
    save(&e, &s).unwrap();
    (s.opens, s.save.id) = (vec!["a.md".into()], "s5".into());
    assert!(refused(save(&e, &s)).starts_with("still_marked"));
}

#[test]
fn a_purged_page_is_gone_from_everything_here_and_stays_away() {
    let (dir, e, mut git) = brain("purge");
    let secret = "words nobody may see";
    save(&e, &saving("s1", &[("p.md", Some(secret))])).unwrap();
    git.land(&e);
    git.follow(&e).unwrap();
    // It waits together with another file.
    let newer = format!("{secret} again");
    save(
        &e,
        &saving("s2", &[("p.md", Some(&newer)), ("c.md", Some("text c"))]),
    )
    .unwrap();
    let mut s = saving("s3", &[("p.md", None)]);
    s.purges = vec!["p.md".into()];
    save(&e, &s).unwrap();
    assert_eq!(text(&e, "p"), None);
    e.checkpoint().unwrap();
    assert_eq!(common::times_in_rows(&dir.at("brain"), secret), 0);
    same_again(&dir, &e, &git, "purged");
    git.land(&e);
    git.follow(&e).unwrap();
    assert_eq!(
        git.now().keys().collect::<Vec<_>>(),
        ["a.md", "b.md", "c.md"]
    );
    assert_eq!(save(&e, &s).unwrap()["commit"], "commit 3");
    // An old checkout brings it back.
    git.commit(&[("p.md", Some(secret))]);
    git.follow(&e).unwrap();
    assert_eq!(text(&e, "p"), None);
    same_again(&dir, &e, &git, "brought back");
    // Somebody writes it again on purpose, and that's in Git when the store is lost.
    save(&e, &saving("s4", &[("p.md", Some(secret))])).unwrap();
    git.land(&e);
    git.follow(&e).unwrap();
    assert_eq!(text(&e, "p").unwrap(), secret);
    same_again(&dir, &e, &git, "written again");
}

#[test]
fn two_files_of_one_name_and_files_that_cannot_be_read_are_noted() {
    let (dir, e, mut git) = brain("names");
    git.commit(&[
        ("A.md", Some("the other a")),
        ("b.md", Some("!broken")),
        ("c.md", Some("!broken")),
        ("d.md", Some("text d\n-? half a fact\n- a whole one")),
    ]);
    git.follow(&e).unwrap();
    assert_eq!(text(&e, "a").unwrap(), "text a");
    // Its last text that could be read.
    assert!(text(&e, "b").unwrap().starts_with("text b"));
    let unread = |e: &Engine| -> Vec<(String, bool, String)> {
        let v = e.store.snapshot().unwrap();
        let all = v.unchecked().unread("s").unwrap();
        all.into_iter().map(|u| (u.path, u.partly, u.why)).collect()
    };
    let all = unread(&e);
    assert_eq!(
        all.iter().map(|u| (&u.0[..], u.1)).collect::<Vec<_>>(),
        [
            ("A.md", false),
            ("b.md", false),
            ("c.md", false),
            ("d.md", true)
        ]
    );
    assert_eq!(
        (&all[0].2[..], &all[3].2[..]),
        ("a.md has the name a", "-? half a fact")
    );
    let taken = save(&e, &saving("s1", &[("A.md", Some("x"))]));
    assert!(refused(taken).starts_with("name_taken"));
    let broken = save(&e, &saving("s2", &[("e.md", Some("!x"))]));
    assert!(refused(broken).starts_with("unreadable"));
    // A picture is no page, and goes to Git like any other file.
    save(&e, &saving("s3", &[("pic.png", Some("!"))])).unwrap();
    git.land(&e);
    git.follow(&e).unwrap();
    assert!(git.now().contains_key("pic.png") && e.waiting("s").is_empty());
    // The file that had the name goes, so the other one can have it. Its host gives it once more.
    git.commit(&[
        ("a.md", None),
        ("b.md", Some("read again")),
        ("c.md", None),
        ("d.md", Some("d")),
    ]);
    let mut h = git.since(Some("commit 3"));
    h.files.push(OnDisk {
        path: "A.md".into(),
        bytes: Some(b"the other a".to_vec()),
        ..OnDisk::default()
    });
    e.follow_head(&h).unwrap();
    assert_eq!(text(&e, "a").unwrap(), "the other a");
    assert_eq!(text(&e, "b").unwrap(), "read again");
    assert!(unread(&e).is_empty());
    same_again(&dir, &e, &git, "names");
}

#[test]
fn a_moved_file_is_the_same_page() {
    let (dir, e, mut git) = brain("moved");
    let page = |slug: &str| {
        e.store
            .snapshot()
            .unwrap()
            .unchecked()
            .page_at("s", slug)
            .unwrap()
    };
    let (a, b) = (page("a").unwrap(), page("b").unwrap());
    let mut s = saving("s1", &[("people/a.md", Some("text a"))]);
    s.save.files[0].from = Some("a.md".into());
    save(&e, &s).unwrap();
    assert_eq!((page("a"), page("people/a")), (None, Some(a)));
    same_again(&dir, &e, &git, "moved by a save");
    git.land(&e);
    git.follow(&e).unwrap();
    assert_eq!((page("a"), page("people/a")), (None, Some(a)));
    git.commit(&[("b.md", None), ("B.md", Some("text b"))]);
    let mut h = git.since(Some("commit 2"));
    h.files.iter_mut().find(|f| f.path == "B.md").unwrap().from = Some("b.md".into());
    e.follow_head(&h).unwrap();
    assert_eq!(page("b"), Some(b));
    git.commit(&[("B.md", None), ("c.md", Some("text b"))]);
    let mut h = git.since(Some("commit 3"));
    h.files.iter_mut().find(|f| f.path == "c.md").unwrap().from = Some("B.md".into());
    e.follow_head(&h).unwrap();
    assert_eq!((page("b"), page("c")), (None, Some(b)));
    // A save that moved it can't go to Git: it moves back.
    let mut s = saving("s2", &[("d.md", Some("text d"))]);
    s.save.files[0].from = Some("c.md".into());
    save(&e, &s).unwrap();
    let now = [
        OnDisk {
            path: "c.md".into(),
            bytes: Some(b"by hand".to_vec()),
            from: Some("d.md".into()),
            ..OnDisk::default()
        },
        OnDisk {
            path: "d.md".into(),
            ..OnDisk::default()
        },
    ];
    e.hold("s", "s2", &now, common::AT).unwrap();
    assert_eq!((page("d"), page("c")), (None, Some(b)));
    assert_eq!(text(&e, "c").unwrap(), "by hand");
}

#[derive(Debug)]
enum Step {
    Save(Box<Saving>),
    Commit(&'static [(&'static str, Option<&'static str>)]),
    /// Whatever may go to Git goes there. The store follows after that.
    Land,
    Follow,
    Hold(&'static str, &'static [&'static str]),
    Checkpoint,
}
fn steps() -> Vec<Step> {
    use Step::*;
    let save = |s: Saving| Save(Box::new(s));
    let long =
        |t: &str| Box::leak(format!("{t} {}", "words ".repeat(2500)).into_boxed_str()) as &str;
    let mut purge = saving("s6", &[("b.md", None)]);
    purge.purges = vec!["b.md".into()];
    let mut settle = saving("s8", &[("a.md", Some("both"))]);
    settle.save.settles = vec!["s1".into()];
    let mut opens = saving("s10", &[("p.md", Some("for all"))]);
    opens.opens = vec!["p.md".into()];
    vec![
        save(saving("s1", &[("a.md", Some("one")), ("c.md", Some("c"))])),
        save(saving("s2", &[("p.md", Some("private\nsecret"))])),
        save(saving("s3", &[("p.md", Some(long("secret too")))])),
        Checkpoint,
        Commit(&[("a.md", Some("by hand")), ("d.md", Some("d"))]),
        Follow,
        Hold("s1", &["a.md", "c.md"]),
        save(saving("s4", &[("e.md", Some(long("e")))])),
        save(saving(
            "s5",
            &[("b.md", Some(long("b"))), ("f.md", Some("f"))],
        )),
        Land,
        save(saving(
            "s5b",
            &[("b.md", Some(long("newer b"))), ("g.md", Some("g"))],
        )),
        Follow,
        save(purge),
        Checkpoint,
        save(settle),
        Land,
        Follow,
        save(saving("s9", &[("e.md", None)])),
        save(opens),
        Checkpoint,
        Land,
        Follow,
    ]
}
fn go(e: &Engine, git: &mut Git, s: &Step) -> Result<()> {
    match s {
        Step::Save(s) => save(e, s).map(|_| ()),
        Step::Commit(f) => {
            git.commit(f);
            Ok(())
        }
        Step::Land => {
            git.land(e);
            Ok(())
        }
        Step::Follow => git.follow(e),
        Step::Hold(id, paths) => {
            let now = git.now();
            let one = |path: &&str| OnDisk {
                path: (*path).into(),
                bytes: now.get(*path).cloned(),
                ..OnDisk::default()
            };
            let all: Vec<_> = paths.iter().map(one).collect();
            e.hold("s", id, &all, common::AT)
        }
        Step::Checkpoint => e.checkpoint().map(|_| ()),
    }
}

/// The process dies at every step that reaches the disk. The store opens as it was, or is made again, and that may be cut short as well.
fn at_every_step(name: &str, power: bool) {
    let (dir, e, git) = brain(name);
    drop(e);
    let (base, live) = (dir.at("brain"), dir.at("live"));
    let steps = steps();
    // How it is after each step, and how once it follows Git as well: made again, it does that.
    let mut states = [Vec::new(), Vec::new()];
    let io = Arc::<Io>::default();
    copy_files(&base, &live);
    let (e, mut g) = (open(&live, &git, &options(&io)).unwrap(), git.clone());
    states[0].push(seen(&e));
    for s in &steps {
        go(&e, &mut g, s).unwrap_or_else(|x| panic!("{s:?}: {x}"));
        states[0].push(seen(&e));
    }
    drop(e);
    let all = i64::MAX - io.fail_after.load(Relaxed);
    for n in 0..=steps.len() {
        copy_files(&base, &live);
        let e = open(&live, &git, &options(&Arc::default())).unwrap();
        let mut g = git.clone();
        for s in steps[..n].iter().chain([&Step::Follow]) {
            go(&e, &mut g, s).unwrap();
        }
        states[1].push(seen(&e));
    }
    let (mut landed, mut lost) = (0, 0);
    for stop in 0..=all {
        let r = &mut common::Random::new(stop as u64);
        copy_files(&base, &live);
        let mut g = git.clone();
        let io = Arc::<Io>::default();
        io.fail_after.store(stop, Relaxed);
        if power {
            io.keep_unsynced();
        }
        let mut done = 0;
        if let Ok(e) = Engine::with(&live, &options(&io)) {
            for s in &steps {
                if go(&e, &mut g, s).is_err() {
                    break;
                }
                done += 1;
            }
        }
        if power {
            io.power_loss(|n| (0..n).map(|_| r.one_in(2)).collect())
                .unwrap();
        }
        let what = format!("stop {stop} of {all}, in {:?}", steps.get(done));
        // Made again from Git, which dies as well.
        let again = dir.at("again");
        copy_files(&live, &again);
        std::fs::remove_file(again.join("records.redb")).unwrap();
        let cut = Arc::<Io>::default();
        cut.fail_after.store(r.below(60) as i64, Relaxed);
        drop(open(&again, &g, &options(&cut)));
        for (at, how) in [(&live, "opened"), (&again, "made again")] {
            let e = open(at, &g, &options(&Arc::default()))
                .unwrap_or_else(|x| panic!("{x}: {how}, {what}"));
            // Only the store's file knows for certain that a save is held. Made again, it's tried again, and held again.
            for s in steps[..done].iter().filter(|_| how == "made again") {
                if matches!(s, Step::Hold(..)) {
                    go(&e, &mut g, s).unwrap();
                }
            }
            let is = seen(&e);
            let may = &states[usize::from(how != "opened")];
            let fits = may[done..].iter().take(2).any(|s| *s == is);
            assert!(fits, "{how}, {what}:\n{is}\n\nand not\n{}", may[done]);
            if how == "opened" {
                *(if is == may[done] {
                    &mut lost
                } else {
                    &mut landed
                }) += 1;
                // And it goes on from there.
                let mut g = g.clone();
                for s in &steps[done..] {
                    go(&e, &mut g, s).unwrap_or_else(|x| panic!("{x}: {s:?} after {what}"));
                }
                assert_eq!(&seen(&e), may.last().unwrap(), "{what}");
            }
        }
    }
    println!("{name}: {all} steps reach the disk; {landed} had landed, {lost} hadn't");
    assert!(landed > 0 && lost > 0);
}
#[test]
fn a_process_that_dies_at_any_step_loses_nothing() {
    at_every_step("files-dies", false);
}
#[test]
fn a_power_loss_at_any_step_loses_nothing() {
    at_every_step("files-power", true);
}
