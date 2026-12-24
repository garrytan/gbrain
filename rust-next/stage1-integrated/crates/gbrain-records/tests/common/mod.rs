#![allow(dead_code)]
//! What the tests share.

use gbrain_records::access::Caller;
use gbrain_records::engine::{Engine, Options};
use gbrain_records::rows::*;
use gbrain_records::store::{Error, Snapshot};
use redb::{ReadableDatabase, ReadableTable};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

pub const AT: &str = "2026-01-01T00:00:00Z";

/// The same numbers for the same seed, on every machine.
#[derive(Clone)]
pub struct Random(u64);
impl Random {
    pub fn new(seed: u64) -> Self {
        Self(seed)
    }
    pub fn below(&mut self, n: usize) -> usize {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        usize::try_from((z ^ (z >> 31)) % n as u64).unwrap()
    }
    pub fn one_in(&mut self, n: usize) -> bool {
        self.below(n) == 0
    }
    pub fn pick<'a, T>(&mut self, all: &'a [T]) -> &'a T {
        &all[self.below(all.len())]
    }
}

/// An empty folder that is gone after the test, unless it failed.
pub struct Dir(pub PathBuf);
impl Dir {
    pub fn new(name: &str) -> Self {
        let d = std::env::temp_dir().join(format!("records-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        Self(d.canonicalize().unwrap())
    }
    pub fn at(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}
impl Drop for Dir {
    fn drop(&mut self) {
        if !std::thread::panicking() {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

/// Small, and does nothing on its own.
pub fn quiet() -> Options {
    Options {
        cache_bytes: 16 << 20,
        log_bytes: 1 << 20,
        every: None,
        ..Options::default()
    }
}
pub fn open(d: &Path) -> Engine {
    Engine::with(d, &quiet()).unwrap()
}

pub struct Brain {
    pub e: Engine,
    pub dir: Dir,
}
impl Brain {
    pub fn new(name: &str) -> Self {
        let dir = Dir::new(name);
        let e = open(&dir.at("brain"));
        let b = Self { e, dir };
        b.save(&open_source("s"));
        b
    }
    pub fn save(&self, change: &Change) -> Value {
        let done = self.e.commit(change, None);
        done.unwrap_or_else(|x| panic!("{change:?}: {x}"))
    }
    /// Why it is refused.
    pub fn refused(&self, change: &Change) -> String {
        match self.e.commit(change, None) {
            Err(Error::Refused(why)) => why,
            other => panic!("{change:?} isn't refused: {other:?}"),
        }
    }
    pub fn put(&self, slug: &str, fields: Value) -> u64 {
        self.save(&put(slug, fields))["page"].as_u64().unwrap()
    }
    pub fn now(&self) -> Snapshot<'_> {
        self.e.store.snapshot().unwrap()
    }
    pub fn reads(&self, who: &Caller, page: u64) -> bool {
        self.now().read_page(who, page).unwrap().is_some()
    }
    pub fn member(&self, id: &str) {
        self.save(&member(id));
    }
    pub fn owner(&self, id: &str) {
        self.save(&Change::PutSettings(Settings { owner: id.into() }));
    }
}

/// A page in source `s` whose text says its name.
pub fn put(slug: &str, fields: Value) -> Change {
    put_text(slug, fields, &format!("the text of {slug}"))
}
pub fn put_text(slug: &str, fields: Value, text: &str) -> Change {
    Change::PutPage {
        page: Page {
            source: "s".into(),
            slug: slug.into(),
            kind: "note".into(),
            title: slug.into(),
            content_hash: format!("hash of {text}"),
            revision: text.into(),
            frontmatter: fields,
            ..Page::default()
        },
        body: Body {
            truth: text.into(),
            timeline: String::new(),
        },
        chunks: vec![Chunk {
            text: text.into(),
            ..Chunk::default()
        }],
        links: vec![],
        entries: vec![],
        expected_revision: None,
        at: AT.into(),
    }
}
pub fn delete(slug: &str) -> Change {
    Change::DeletePage {
        source: "s".into(),
        slug: slug.into(),
        at: AT.into(),
    }
}
pub fn rename(from: &str, to: &str) -> Change {
    Change::Rename {
        source: "s".into(),
        from: from.into(),
        to: to.into(),
    }
}

/// A source for everybody who is in.
pub fn open_source(id: &str) -> Change {
    Change::PutSource(Source {
        id: id.into(),
        ..Source::default()
    })
}
pub fn member(id: &str) -> Change {
    Change::PutMember(Member {
        id: id.into(),
        ..Member::default()
    })
}
pub fn set(slug: &str, key: &str, value: Value) -> Change {
    Change::SetFields {
        source: "s".into(),
        slug: slug.into(),
        fields: [(key.to_owned(), value)].into_iter().collect(),
    }
}

pub fn page_of(e: &Engine, slug: &str) -> u64 {
    let v = e.store.snapshot().unwrap();
    v.unchecked().page_at("s", slug).unwrap().unwrap()
}
/// A read and a search have to agree.
pub fn sees(e: &Engine, who: &str, page: u64) -> bool {
    let c = Caller::member(who);
    let read = e
        .store
        .snapshot()
        .unwrap()
        .read_page(&c, page)
        .unwrap()
        .is_some();
    let found = e.store.newest().readable(&c).contains(page as u32);
    assert_eq!(read, found, "{who} page {page}");
    read
}
/// How often the rows of the brain in this folder hold this. They're read as they are, from a copy of its files.
pub fn times_in_rows(brain: &Path, text: &str) -> usize {
    static COPIES: AtomicUsize = AtomicUsize::new(0);
    let dir = Dir::new(&format!("rows-{}", COPIES.fetch_add(1, Relaxed)));
    copy_files(brain, &dir.0);
    open(&dir.0).checkpoint().unwrap();
    let db = redb::Database::open(dir.at("records.redb")).unwrap();
    let tx = db.begin_read().unwrap();
    assert_eq!(tx.list_tables().unwrap().count(), 5, "read here are 5");
    let mut n = 0;
    let mut count = |b: &[u8]| {
        n += (b.windows(text.len()))
            .filter(|w| *w == text.as_bytes())
            .count();
    };
    let t = tx.open_table(redb::TableDefinition::<&[u8], &[u8]>::new("rows"));
    for r in t.unwrap().iter().unwrap() {
        let (k, v) = r.unwrap();
        count(k.value());
        count(v.value());
    }
    let t = tx.open_table(redb::TableDefinition::<&[u8], u64>::new("lookup"));
    for r in t.unwrap().iter().unwrap() {
        count(r.unwrap().0.value());
    }
    let t = tx.open_table(redb::TableDefinition::<u64, &[u8]>::new("access"));
    for r in t.unwrap().iter().unwrap() {
        count(r.unwrap().1.value());
    }
    let t = tx.open_table(redb::TableDefinition::<&str, u64>::new("counters"));
    for r in t.unwrap().iter().unwrap() {
        count(r.unwrap().0.value().as_bytes());
    }
    let t = tx.open_table(redb::TableDefinition::<&str, &[u8]>::new("identity"));
    for r in t.unwrap().iter().unwrap() {
        let (k, v) = r.unwrap();
        count(k.value().as_bytes());
        count(v.value());
    }
    n
}

/// All pages and facts, with what belongs to them.
pub fn state(e: &Engine) -> String {
    let v = e.store.snapshot().unwrap();
    let r = v.unchecked();
    let mut out = vec![format!("{}", v.applied)];
    r.scan((0, 0), None, |o, _, p: Page| {
        let versions = r.children::<Version>(o)?;
        out.push(format!(
            "{o} {p:?} {:?} {:?} {:?} {versions:?} {:?}",
            r.backlinks(o)?,
            r.facts_of(o)?,
            r.get::<Body>(o, 0)?,
            r.children::<Chunk>(o)?,
        ));
        Ok(true)
    })
    .unwrap();
    r.scan((0, 0), None, |o, _, f: Fact| {
        out.push(format!("{o} {f:?}"));
        Ok(true)
    })
    .unwrap();
    out.join("\n")
}

/// The same page or fact, written by one of the brain's own jobs from the words of these.
pub fn by_job(mut c: Change, from: &[&str]) -> Change {
    let from = from.iter().map(|s| origin(s)).collect();
    match &mut c {
        Change::PutPage { page, .. } => page.taken_from = from,
        Change::PutFact { fact, .. } => fact.taken_from = from,
        _ => panic!("{c:?}"),
    }
    c
}
pub fn origin(slug: &str) -> Origin {
    Origin {
        source: "s".into(),
        slug: slug.into(),
        stays: false,
    }
}
pub fn purge(page: u64) -> Change {
    Change::PurgePage { page }
}
/// The pages a purge deleted because they were made from the purged one.
pub fn numbers(all: &Value) -> Vec<u64> {
    let all = all.as_array().unwrap().iter();
    all.map(|n| n.as_u64().unwrap()).collect()
}
pub fn restore(page: u64) -> Change {
    Change::RestorePage { page }
}
/// A fact that everybody may read if its page allows it.
pub fn fact(page: Option<&str>, about: Option<&str>, text: &str) -> Change {
    Change::PutFact {
        fact: Fact {
            source: "s".into(),
            text: text.into(),
            visibility: "world".into(),
            confidence: 1.0,
            ..Fact::default()
        },
        page: page.map(Into::into),
        about: about.map(Into::into),
    }
}
impl Brain {
    /// With Alice, Bob and an owner.
    pub fn with_people(name: &str) -> Self {
        let b = Self::new(name);
        for id in ["alice", "bob", "owner"] {
            b.member(id);
        }
        b.owner("owner");
        b
    }
    /// The number of the page or fact.
    pub fn go(&self, change: Change) -> u64 {
        let done = self.save(&change);
        done["page"].as_u64().or(done["fact"].as_u64()).unwrap_or(0)
    }
    pub fn sees(&self, who: &str, page: u64) -> bool {
        sees(&self.e, who, page)
    }
    pub fn reads_fact(&self, who: &str, fact: u64) -> bool {
        self.now()
            .read_fact(&Caller::member(who), fact)
            .unwrap()
            .is_some()
    }
}
/// Alice, Bob, the owner.
pub fn each(may: impl Fn(&str) -> bool) -> [bool; 3] {
    ["alice", "bob", "owner"].map(may)
}

/// What a killed process leaves: the files as they are.
pub fn copy_files(from: &Path, to: &Path) {
    let _ = std::fs::remove_dir_all(to);
    std::fs::create_dir_all(to).unwrap();
    for f in std::fs::read_dir(from).unwrap().flatten() {
        std::fs::copy(f.path(), to.join(f.file_name())).unwrap();
    }
}
pub fn private() -> Value {
    json!({ "visibility": "private" })
}
pub fn lift(number: u64) -> Change {
    Change::LiftPrivate { number }
}
pub fn in_source(source: &str, mut c: Change) -> Change {
    if let Change::PutPage { page, .. } = &mut c {
        page.source = source.into();
    }
    c
}
