//! Pages and facts as another database has them, with their numbers there. Nothing here asks whether they may be saved: they were. It only works in a
//! store that `Store::rebuild` began, and `Writer::copied` ends it.

use crate::beside::{self, AllWaiting, Beside};
use crate::facts::exactly;
use crate::follow::Content;
use crate::rows::{
    Body, Chunk, Fact, FollowedTo, Link, Loading, Page, Row, Saving, Settings, Take, TimelineEntry,
    Version,
};
use crate::store::{COPIED_TO, Called, Reader, Result, STORE, Snapshot, Store, Tables, Writer, refuse};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

/// A page and all that it owns. The numbers are those of the other database.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Whole {
    pub page: Page,
    pub body: Body,
    pub chunks: Vec<Chunk>,
    pub versions: Vec<(u64, Version)>,
    pub links: Vec<(u64, Link)>,
    pub entries: Vec<(u64, TimelineEntry)>,
    pub takes: Vec<(u64, Take)>,
}

/// What a copied row says about the change it came with. There is only one.
pub const COPIED_AT: u64 = 1;

/// Whether the row came from another database, which has written it into `kept` as it was.
pub fn is_copied(kept: &Value) -> bool {
    kept.get("postgres").is_some()
}
/// What the other database said about it stays with it, also if the file has it in other words.
pub(crate) fn keep_copied(new: &mut Value, old: &Value) {
    let (Some(old), Some(new)) = (old.as_object(), new.as_object_mut()) else {
        return;
    };
    for (k, v) in old.iter().filter(|(k, _)| *k != SAID) {
        new.entry(k).or_insert_with(|| v.clone());
    }
}
/// The words alone, however they are spaced.
pub(crate) fn words(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// In `kept` of a copied row: a print of what the file said of it when it was copied. As long as the file says that, the row stays as the other database had it.
const SAID: &str = "said";
pub(crate) fn print(row: &impl Serialize) -> Result<Value> {
    let all = Sha256::digest(serde_json::to_vec(row)?);
    Ok(all[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>()
        .into())
}
/// Whether the file still says of this row what it said when it was copied.
pub(crate) fn still_says(kept: &Value, print: &Value) -> bool {
    is_copied(kept) && kept.get(SAID) == Some(print)
}
/// Whether it's still as it was copied, and the file says of it what it did then.
pub(crate) fn is_as_copied(kept: &Value) -> bool {
    is_copied(kept) && has_print(kept)
}
pub(crate) fn has_print(kept: &Value) -> bool {
    kept.get(SAID).is_some()
}
fn note(kept: &mut Value, print: Value) {
    if let Some(kept) = kept.as_object_mut() {
        kept.insert(SAID.into(), print);
    }
}
fn unnote(kept: &mut Value) {
    if let Some(kept) = kept.as_object_mut() {
        kept.remove(SAID);
    }
}
/// The number of a row in the table of its page, as the file or the other database has it.
pub fn row_num(kept: &Value) -> Option<u64> {
    if let Some(n) = kept.get("row_num") {
        return n.as_u64();
    }
    let row: Value = serde_json::from_str(kept.get("postgres")?.as_str()?).ok()?;
    row["row_num"].as_u64()
}
/// What a file says of a fact, but for where that is and how far the whole file is trusted. Of a time only the day counts: brains that were copied
/// before the time was read have such prints.
pub(crate) fn print_of(fact: &Fact) -> Result<Value> {
    let day = |time: &str| time.get(..10).unwrap_or(time).to_owned();
    print(&Fact {
        valid_from: day(&fact.valid_from),
        valid_until: day(&fact.valid_until),
        expired_at: day(&fact.expired_at),
        source: String::new(),
        page: 0,
        on: String::new(),
        trust: String::new(),
        kept: Value::Null,
        ..fact.clone()
    })
}

/// A row that the page's file says, too.
pub(crate) trait OnPage: Row {
    /// Whether both say the same, although each program reads a file in its own way.
    fn is(&self, other: &Self) -> bool;
    /// Whether the other database can have made this row from that in the file.
    fn is_from(&self, said: &Self) -> bool;
    /// Whether it's also from that very place, where the file has several that `is_from` takes for it.
    fn is_right_there(&self, said: &Self) -> bool;
    /// Several rows can come from one place in the file.
    const SHARE: bool;
    /// Whether this copied row and that in the file have the same number in the table of the page. Both databases go by those.
    fn same_number(&self, said: &Self) -> Option<bool>;
    /// Whether the file says no more than this row, which stays beside it.
    fn covers(&self, said: &Self) -> bool;
    fn stays(&mut self) -> &mut bool;
    fn kept_of(&mut self) -> &mut Value;
    /// Without what only the store knows.
    fn bare(&self) -> Self;
    /// Whoever reads the page's file learns nothing from it. `said` is what the file says of it, and `text` its words.
    fn says_no_more(&self, said: &Self, text: &str) -> bool;
    /// This one is from the file, and `had` is what was copied.
    fn goes_on(&mut self, had: &Self);
}
macro_rules! on_page {
    ($name:ty, $share:literal, |$a:ident, $b:ident| $same:expr, $from:expr, $there:expr, $number:expr, $covers:expr, |$c:ident| $bare:expr,
     |$t:pat_param| $over:expr, $more:expr) => {
        impl OnPage for $name {
            const SHARE: bool = $share;
            fn is(&self, other: &Self) -> bool {
                let ($a, $b) = (self, other);
                $same
            }
            fn is_from(&self, said: &Self) -> bool {
                let ($a, $b) = (self, said);
                $from
            }
            fn is_right_there(&self, said: &Self) -> bool {
                let ($a, $b) = (self, said);
                $there
            }
            fn same_number(&self, said: &Self) -> Option<bool> {
                let same: fn(&Self, &Self) -> Option<bool> = $number;
                same(self, said)
            }
            fn covers(&self, said: &Self) -> bool {
                let covers: fn(&Self, &Self) -> bool = $covers;
                covers(self, said)
            }
            fn stays(&mut self) -> &mut bool {
                &mut self.stays
            }
            fn kept_of(&mut self) -> &mut Value {
                &mut self.kept
            }
            fn says_no_more(&self, said: &Self, text: &str) -> bool {
                let ($a, $b, $t) = (self, said, text);
                $over && $more.iter().all(|(a, b)| a.is_empty() || a == b)
            }
            fn bare(&self) -> Self {
                let mut $c = self.clone();
                $c.kept = Value::Null;
                $bare;
                $c
            }
            fn goes_on(&mut self, had: &Self) {
                self.created_at.clone_from(&had.created_at);
                if self.kept.is_null() {
                    self.kept.clone_from(&had.kept);
                } else {
                    keep_copied(&mut self.kept, &had.kept);
                }
                unnote(&mut self.kept);
            }
        }
    };
}
on_page!(
    Link,
    true,
    |a, b| (a.to, &a.to_slug, &a.kind) == (b.to, &b.to_slug, &b.kind),
    // The two don't call each kind the same. What is in the table of links is there as it was written, and one from elsewhere names another page that says it, or none.
    if [a, b].iter().all(|l| FOUND.contains(&&*l.source)) { (a.to, &a.to_slug) == (b.to, &b.to_slug) } else { a.is(b) && a.source == b.source && a.origin != 0 && [0, a.origin].contains(&b.origin) },
    (a.source == "frontmatter") == (b.source == "frontmatter"),
    |_, _| None,
    // What somebody wrote into the table of links is always there.
    |a, b| a.is(b) && a.past == b.past && FOUND.contains(&&*b.source),
    |c| (c.to, c.to_slug, c.origin) = (0, String::new(), 0),
    |text| a.past == b.past,
    [
        (&a.kind, &b.kind),
        // What the text around it was.
        (
            &a.context,
            if text.contains(&words(&a.context)) {
                &a.context
            } else {
                &b.context
            }
        ),
        (&a.start, &b.start),
        (&a.end, &b.end),
        (&a.stated_on, &b.stated_on)
    ]
);
on_page!(
    TimelineEntry,
    false,
    |a, b| a.date == b.date && words(&a.summary) == words(&b.summary),
    a.is(b),
    (&a.detail, &a.source) == (&b.detail, &b.source),
    |_, _| None,
    |a, b| a.is(b) && a.is_right_there(b),
    |c| c.event_page = 0,
    |_| true,
    [
        (&a.detail, &b.detail),
        (&a.source, &b.source),
        (&a.event, &b.event)
    ]
);
on_page!(
    Take,
    false,
    |a, b| a.holder == b.holder && words(&a.claim) == words(&b.claim),
    a.is(b),
    a.is(b),
    |a, b| match (row_num(&a.kept), row_num(&b.kept)) {
        (Some(a), Some(b)) => Some(a == b),
        _ => (a.active != b.active).then_some(false),
    },
    // What the file says of a take counts, whatever stays beside it.
    |_, _| false,
    |c| c.replaced_by = 0,
    |_| true,
    [
        (&a.kind, &b.kind),
        (&a.since, &b.since),
        (&a.until, &b.until)
    ]
);

/// The save that has a page's file and isn't in Git.
pub fn copied_save(page: u64) -> String {
    format!("{COPIED}{page}")
}
pub const COPIED: &str = "copied-";

const DELETION: &str = "copied-gone-";
/// The same for a file that the other brain deleted.
pub fn copied_deletion(source: &str, n: usize) -> String {
    format!("{DELETION}{source}-{n}")
}
pub(crate) fn is_copied_deletion(id: &str) -> bool {
    id.starts_with(DELETION)
}

type Numbered<T> = Vec<(u64, T)>;
/// Those that a new text can take away, and what it says besides those that stay.
pub(crate) fn with_copied<T: OnPage + Clone>(
    mut had: Vec<(u64, T)>,
    wanted: Vec<T>,
) -> Result<(Numbered<T>, Vec<T>)> {
    let mut stay = Vec::new();
    let mut copied = Vec::new();
    for (n, h) in &mut had {
        if *h.stays() {
            stay.push(h.clone());
        } else if is_copied(h.kept_of()) {
            copied.push((*n, h.clone()));
        }
    }
    had.retain_mut(|h| !*h.1.stays());
    if copied.is_empty() && stay.is_empty() {
        return Ok((had, wanted));
    }
    // Which copied rows each is: first what the file still says as it did, then what it says of the same in other words. Another number is another row.
    let prints = wanted.iter().map(|w| print(&w.bare()));
    let prints = prints.collect::<Result<Vec<_>>>()?;
    let mut is_now: Vec<Vec<T>> = wanted.iter().map(|_| Vec::new()).collect();
    let mut goes_on = vec![false; wanted.len()];
    for says_as_before in [true, false] {
        for (i, w) in wanted.iter().enumerate() {
            copied.retain_mut(|(_, h)| {
                let is = if says_as_before {
                    (T::SHARE || is_now[i].is_empty())
                        && still_says(h.kept_of(), &prints[i])
                        && h.is_from(w)
                } else {
                    is_now[i].is_empty() && h.is(w)
                };
                let is = is && h.same_number(w).unwrap_or(true);
                if is {
                    is_now[i].push(h.clone());
                    goes_on[i] = !says_as_before;
                }
                !is
            });
        }
    }
    let mut out = Vec::new();
    for ((mut w, is_now), goes_on) in wanted.into_iter().zip(is_now).zip(goes_on) {
        if goes_on {
            w.goes_on(&is_now[0]);
            out.push(w);
        } else if !is_now.is_empty() {
            out.extend(is_now);
        } else if !stay.iter().any(|s| s.covers(&w)) {
            out.push(w);
        }
    }
    Ok((had, out))
}

/// Links that a program finds in a text. The two don't call each kind the same.
pub(crate) const FOUND: [&str; 5] = [
    "frontmatter",
    "markdown",
    "mentions",
    "mcp-remote-mention",
    "wikilink-resolved",
];

type Print = Option<Value>;
/// The rows of a page by their numbers, each with the print of what its file says of it. Facts have numbers of their own.
#[derive(Debug, Default)]
pub struct Said {
    links: Vec<(u64, Print)>,
    entries: Vec<(u64, Print)>,
    takes: Vec<(u64, Print)>,
    facts: Vec<(u64, Print)>,
}
impl Said {
    /// How many the file doesn't say at all.
    pub fn unsaid(&self) -> usize {
        let all = [&self.links, &self.entries, &self.takes, &self.facts];
        all.iter()
            .flat_map(|a| *a)
            .filter(|r| r.1.is_none())
            .count()
    }
}
/// Each place in the file stands for one row, or for all that can have been made from it. One that is right there goes before one that is only like it.
fn found<T: OnPage>(mut rows: Vec<(u64, T)>, said: &[T]) -> Result<Vec<(u64, Print)>> {
    rows.retain_mut(|r| !*r.1.stays());
    let mut left: Vec<Option<&T>> = said.iter().map(Some).collect();
    let mut from: Vec<Option<&T>> = vec![None; rows.len()];
    for (same, right_there) in [(true, true), (true, false), (false, true), (false, false)] {
        for ((_, r), from) in rows.iter().zip(&mut from).filter(|r| r.1.is_none()) {
            let can_be = |s: &T| {
                r.is_from(s)
                    && r.same_number(s).unwrap_or(true)
                    && (!same || r.is(s))
                    && (!right_there || r.is_right_there(s))
            };
            let at = left.iter().position(|s| s.is_some_and(can_be));
            *from = at.and_then(|i| if T::SHARE { left[i] } else { left[i].take() });
        }
    }
    let print = |((n, _), from): (&(u64, T), Option<&T>)| {
        Ok((*n, from.map(|s| print(&s.bare())).transpose()?))
    };
    rows.iter().zip(from).map(print).collect()
}

impl Writer<'_> {
    pub(crate) fn is_loading(&self) -> Result<()> {
        if self.r.get::<Loading>(STORE, 0)?.is_none() {
            return refuse("a_brain_is_there: only one that was begun is loaded");
        }
        Ok(())
    }
    fn load_rows<R: Row>(&mut self, page: u64, rows: &[(u64, R)]) -> Result<()> {
        for (id, row) in rows {
            if *id > self.counter("row")? {
                self.count("row", *id)?;
            }
            self.put(page, *id, row)?;
        }
        Ok(())
    }
    /// Links and entries go by the numbers they have, and those pages can come later.
    pub fn load_page(&mut self, id: u64, w: &Whole) -> Result<()> {
        self.load_page_at(id, w, COPIED_AT)
    }
    /// `text` is the number that the indexes have its words under.
    pub fn load_page_at(&mut self, id: u64, w: &Whole, text: u64) -> Result<()> {
        self.is_loading()?;
        if id == 0 || id >= u64::from(u32::MAX) {
            return refuse(format!("number_too_high: page {id}"));
        }
        self.number_for(id)?;
        // Git doesn't have it.
        self.saving = true;
        self.put(id, 0, &w.body)?;
        self.put_chunks(id, &w.chunks)?;
        let page = Page {
            updated_lsn: COPIED_AT,
            text_lsn: text,
            versions: w.versions.len() as u64,
            ..w.page.clone()
        };
        self.save_page(id, None, &page)?;
        self.load_rows(id, &w.versions)?;
        self.load_rows(id, &w.links)?;
        for (n, l) in &w.links {
            self.link_is_there(id, *n, l, &page.source)?;
        }
        self.load_rows(id, &w.entries)?;
        for (n, e) in w.entries.iter().filter(|e| e.1.event_page != 0) {
            self.made_from_row::<TimelineEntry>(id, *n, e.event_page)?;
        }
        self.load_rows(id, &w.takes)
    }
    /// After all pages. Whether somebody would be refused it today doesn't matter: it's there, and withdrawals come after it.
    pub fn load_fact(&mut self, id: u64, f: &Fact) -> Result<()> {
        self.is_loading()?;
        self.number_for(id)?;
        self.fact_is_there(
            id,
            Fact {
                updated_lsn: COPIED_AT,
                ..f.clone()
            },
        )
    }
    /// The page has this file, and `waits` is the number of the save that keeps it out of Git, or 0. What the file doesn't say stays when the file changes.
    pub fn load_file(&mut self, page: u64, said: &Content, waits: u64) -> Result<()> {
        self.is_loading()?;
        let row = self.loaded(page)?;
        let all = self.r.said(page, &row.source, said)?;
        for (id, print) in all.facts {
            if let Some(mut f) = self.r.get::<Fact>(id, 0)? {
                f.in_file = print.is_some();
                if let Some(print) = print {
                    note(&mut f.kept, print);
                }
                self.put(id, 0, &f)?;
            }
        }
        self.mark::<Link>(page, all.links)?;
        self.mark::<TimelineEntry>(page, all.entries)?;
        self.mark::<Take>(page, all.takes)?;
        let new = Page {
            waits,
            ..row.clone()
        };
        self.save_page(page, Some(&row), &new)
    }
    fn mark<R: OnPage>(&mut self, page: u64, all: Vec<(u64, Print)>) -> Result<()> {
        for (id, print) in all {
            if let Some(mut r) = self.r.get::<R>(page, id)? {
                match print {
                    Some(print) => note(r.kept_of(), print),
                    None => *r.stays() = true,
                }
                self.put(page, id, &r)?;
            }
        }
        Ok(())
    }
    /// The files are in these commits, one for each source.
    pub fn load_commits(&mut self, commits: &[(String, String)]) -> Result<()> {
        self.is_loading()?;
        for (source, commit) in commits {
            let row = FollowedTo {
                source: source.clone(),
                commit: commit.clone(),
            };
            self.put(STORE, self.r.id_of(&["followed", source]), &row)?;
        }
        Ok(())
    }
    /// Everything is in. Unlike `whole`, it changes no fact and no mark: the other database has settled those.
    pub fn copied(&mut self) -> Result<()> {
        self.is_loading()?;
        // From now on it's noted which of them change.
        let last = self.counter("number")?;
        self.count(COPIED_TO, last.max(1))?;
        self.forget_touched();
        self.drop_row::<Loading>(STORE, 0).map(|_| ())
    }
}

/// A page or fact that isn't as it was copied any more, or has come since.
#[derive(Clone, Debug, PartialEq)]
pub enum Now {
    Page(Box<Page>),
    Fact(Box<Fact>),
    /// Purged, or dropped with what it was on.
    Gone,
}

/// Notes the saves that keep private pages out of Git, and writes all that Git doesn't have beside the store. Their numbers are those that `load_file` was
/// given: from `after + 1` on, in the order they come in. `waiting` is what is there already and stays.
pub fn write_beside(
    store: &Store,
    dir: &Path,
    at: u64,
    after: u64,
    mut waiting: AllWaiting,
    all: Vec<Saving>,
) -> Result<()> {
    store.write(redb::Durability::Immediate, |w| {
        w.is_loading()?;
        let mut lsn = after;
        for saving in all {
            lsn += 1;
            w.waits_for_git_as(&saving.save.id)?;
            let (held, saving) = (None, saving.into());
            waiting.insert(lsn, beside::Waiting { at, held, saving });
        }
        w.count("applied", lsn)
    })?;
    Beside::of(store, || waiting)?.write(&dir.join(beside::NAME), &store.io)
}

impl<T: Tables> Reader<T> {
    /// What a page's file says of what is on the page, but for rows that are marked as not in it.
    pub fn said(&self, page: u64, source: &str, said: &Content) -> Result<Said> {
        let mut links = Vec::new();
        for (slug, link) in &said.links {
            let to = self.page_meant(source, slug, false)?;
            links.push(Link {
                to: to.unwrap_or(0),
                to_slug: to.map_or(slug.clone(), |_| String::new()),
                origin: page,
                ..link.clone()
            });
        }
        let mut had = Vec::new();
        for id in self.facts_of(page)? {
            let f = self.get::<Fact>(id, 0)?;
            if let Some(f) = f.filter(|f| f.page == page && f.in_file) {
                had.push((id, exactly(&f.text), f));
            }
        }
        let mut facts = Vec::new();
        for (fact, about) in &said.facts {
            let (words, print) = (exactly(&fact.text), print_of(fact)?);
            let fact = Fact {
                source: source.into(),
                ..fact.clone()
            };
            let subject = self.subject_said(&fact, about.as_deref())?;
            // The same words can be there twice, for one person and for everybody. A row that isn't surely the file's stays beside it, or it would go with that.
            let mut same = None;
            for (i, (_, said, f)) in had.iter().enumerate() {
                let is = match (row_num(&f.kept), row_num(&fact.kept)) {
                    (Some(a), Some(b)) => a == b,
                    _ => {
                        f.visibility == fact.visibility
                            && f.expired_at.is_empty() == fact.expired_at.is_empty()
                    }
                };
                if is && *said == words && self.subject_of(f)?.is(&subject) {
                    same = Some(i);
                    break;
                }
            }
            if let Some(i) = same {
                facts.push((had.remove(i).0, Some(print)));
            }
        }
        facts.extend(had.into_iter().map(|(id, _, _)| (id, None)));
        Ok(Said {
            links: found(self.children(page)?, &links)?,
            entries: found(self.children(page)?, &said.entries)?,
            takes: found(self.children(page)?, said.takes.as_deref().unwrap_or(&[]))?,
            facts,
        })
    }
    /// A fact as it was given to `load_fact`, if the file says it or not.
    pub fn whole_fact(&self, id: u64) -> Result<Option<Fact>> {
        let mut fact = self.get::<Fact>(id, 0)?;
        if let Some(f) = &mut fact {
            f.updated_lsn = 0;
            unnote(&mut f.kept);
        }
        Ok(fact)
    }
    /// As it was given to `load_page`, but for what the store writes itself.
    pub fn whole_page(&self, id: u64) -> Result<Option<Whole>> {
        let Some(page) = self.get::<Page>(id, 0)? else {
            return Ok(None);
        };
        let chunks = self.children(id)?.into_iter().map(|c| c.1).collect();
        Ok(Some(Whole {
            page: Page {
                updated_lsn: 0,
                text_lsn: 0,
                versions: 0,
                waits: 0,
                ..page
            },
            body: self.get(id, 0)?.unwrap_or_default(),
            chunks,
            versions: self.children(id)?,
            links: self.without_mark::<Link>(id)?,
            entries: self.without_mark::<TimelineEntry>(id)?,
            takes: self.without_mark::<Take>(id)?,
        }))
    }
    fn without_mark<R: OnPage>(&self, page: u64) -> Result<Vec<(u64, R)>> {
        let mut all = self.children::<R>(page)?;
        for (_, r) in &mut all {
            *r.stays() = false;
            unnote(r.kept_of());
        }
        Ok(all)
    }
    /// How many rows of each kind are there, whoever owns them.
    pub fn counted(&self) -> Result<BTreeMap<&'static str, u64>> {
        fn all<R: Row, T: Tables>(r: &Reader<T>) -> Result<u64> {
            let mut n = 0;
            r.scan::<R>((0, 0), None, |_, _, _| {
                n += 1;
                Ok(true)
            })?;
            Ok(n)
        }
        Ok(BTreeMap::from([
            ("pages", all::<Page, T>(self)?),
            ("chunks", all::<Chunk, T>(self)?),
            ("versions", all::<Version, T>(self)?),
            ("links", all::<Link, T>(self)?),
            ("entries", all::<TimelineEntry, T>(self)?),
            ("takes", all::<Take, T>(self)?),
            ("facts", all::<Fact, T>(self)?),
            ("settings", all::<Settings, T>(self)?),
        ]))
    }
    /// The same for these pages with all that is on them, and for these facts. `counted` reads the whole brain.
    pub fn counted_of(&self, ids: &BTreeSet<u64>) -> Result<BTreeMap<&'static str, u64>> {
        fn on<R: Row, T: Tables>(r: &Reader<T>, id: u64) -> Result<u64> {
            let mut n = 0;
            r.scan::<R>((id, 0), Some(id), |_, _, _| {
                n += 1;
                Ok(true)
            })?;
            Ok(n)
        }
        let (mut all, mut facts) = (BTreeMap::new(), BTreeSet::new());
        for id in ids {
            for (kind, n) in [
                ("pages", on::<Page, T>(self, *id)?),
                ("chunks", on::<Chunk, T>(self, *id)?),
                ("versions", on::<Version, T>(self, *id)?),
                ("links", on::<Link, T>(self, *id)?),
                ("entries", on::<TimelineEntry, T>(self, *id)?),
                ("takes", on::<Take, T>(self, *id)?),
            ] {
                *all.entry(kind).or_default() += n;
            }
            for f in self.facts_of(*id)?.into_iter().chain([*id]) {
                let fact = self.get::<Fact>(f, 0)?;
                if fact.is_some_and(|fact| f == *id || fact.page == *id) {
                    facts.insert(f);
                }
            }
        }
        all.insert("facts", facts.len() as u64);
        Ok(all)
    }
    /// The last page of this name, if it's deleted and came with the copy, or 0. What its file doesn't say is only on that one.
    pub(crate) fn copied_and_deleted(&self, source: &str, slug: &str) -> Result<u64> {
        let mut last = (0, 0);
        let mut was_copied = false;
        for (page, how) in self.called(source, slug)? {
            let Some(row) = self
                .get::<Page>(page, 0)?
                .filter(|_| how == Called::Deleted)
            else {
                continue;
            };
            if (row.updated_lsn, page) > last {
                last = (row.updated_lsn, page);
                was_copied = is_copied(&row.kept) && !row.words_purged;
            }
        }
        Ok(if was_copied { last.1 } else { 0 })
    }
}

impl Snapshot<'_> {
    /// The highest number that a page or fact came with, if this is a copy that notes what changes in it.
    pub fn copied_to(&self) -> Result<Option<u64>> {
        Ok(Some(self.counter(COPIED_TO)?).filter(|n| *n > 0))
    }
    /// The next of them after this number, in their order. A row can be as it was all the same: somebody may have put it back.
    pub fn touched_after(&self, number: u64, most: usize) -> Result<Vec<(u64, Now)>> {
        let mut all = Vec::new();
        for id in self.reader.touched_after(number, most)? {
            let now = if let Some(p) = self.reader.get::<Page>(id, 0)? {
                Now::Page(Box::new(p))
            } else if let Some(f) = self.reader.get::<Fact>(id, 0)? {
                Now::Fact(Box::new(f))
            } else {
                Now::Gone
            };
            all.push((id, now));
        }
        Ok(all)
    }
    /// The highest number a page or fact has. Pages come before facts, and both in the order of their numbers, so a load goes on after it.
    pub fn numbered_to(&self) -> Result<u64> {
        self.counter("number")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Brains that were copied by an older version have prints with days only.
    #[test]
    fn a_print_has_the_day_of_a_time() {
        let said = |from: &str, until: &str| {
            let (valid_from, valid_until) = (from.to_owned(), until.to_owned());
            print_of(&Fact { valid_from, valid_until, text: "On call".into(), ..Fact::default() }).unwrap()
        };
        let day = said("2026-03-01", "2026-03-02");
        assert_eq!(said("2026-03-01T10:30:00Z", "2026-03-02T19:17:12.423Z"), day);
        assert_ne!(said("2026-03-01", "2026-03-03"), day);
    }
}
