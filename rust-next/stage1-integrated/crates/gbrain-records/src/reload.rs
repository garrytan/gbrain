//! Brings a copy up to date with the database it was made from: takes out the pages and facts that are different there by now, so that `load.rs` loads
//! them again as they are. Afterwards the store is as if it had been copied only now.

use crate::beside::{AllWaiting, Beside, NAME};
use crate::change::names_of;
use crate::facts::{Made, fact_of, names_of_subject, text_notes};
use crate::load::{copied_save, is_copied_deletion};
use crate::rows::{
    Fact, FollowedTo, Link, Loading, Member, Page, Row, Settings, Source, TimelineEntry,
};
use crate::store::{
    COPIED_TO, Error, FACT_ABOUT_NAME, FACT_ON_NAME, HAS_NAMES, MADE_FROM, NAME as CALLED,
    PURGED, Result, STORE, Store, TOUCHED, WITHDRAWN, Writer, key, refuse,
};
use std::collections::BTreeSet;
use std::path::Path;

/// Counter: how often a copy was brought up to date, also if that was stopped.
const ROUND: &str = "round";

/// Where a page's file was that has been taken out.
#[derive(Clone, Debug, PartialEq)]
pub struct Was {
    pub source: String,
    pub path: String,
}

impl Store {
    /// A whole copy that nobody has used yet, or one that `load_more` began to change.
    pub fn open_copied(dir: &Path, cache_bytes: usize) -> Result<Self> {
        let store = Self::open_any(dir, cache_bytes, std::sync::Arc::default(), None)?;
        let v = store.snapshot()?;
        let is_begun = v.unchecked().get::<Loading>(STORE, 0)?.is_some();
        drop(v);
        let (mut copied, mut round) = (0, 0);
        store.write(redb::Durability::None, |w| {
            (copied, round) = (w.counter(COPIED_TO)?, w.counter(ROUND)?);
            Ok(())
        })?;
        match (is_begun, copied, round) {
            (true, _, 0) => refuse("copy_not_finished: this copy was stopped before its end"),
            (false, 0, _) => refuse("not_a_copy: this brain isn't a copy of another one"),
            _ => Ok(store),
        }
    }
    /// Whether `load_more` began and `copied` didn't end it.
    pub fn is_changing(&self) -> Result<bool> {
        let mut round = 0;
        self.write(redb::Durability::None, |w| {
            round = w.counter(ROUND)?;
            Ok(())
        })?;
        let v = self.snapshot()?;
        Ok(round > 0 && v.unchecked().get::<Loading>(STORE, 0)?.is_some())
    }
}

impl Writer<'_> {
    /// The copy doesn't open until `copied`. What isn't on a page is gone, and has to come again. Gives the number that the indexes keep the new words
    /// under: none has been used yet.
    pub fn load_more(&mut self) -> Result<u64> {
        if !self.r.keys_under(&[TOUCHED])?.is_empty() {
            return refuse("copy_was_used: something was saved in this copy since it was made");
        }
        self.next(ROUND)?;
        self.count(COPIED_TO, 0)?;
        self.put(STORE, 0, &Loading::default())?;
        self.drop_all::<Member>()?;
        self.drop_all::<Source>()?;
        self.drop_all::<Settings>()?;
        self.drop_all::<FollowedTo>()?;
        for kind in [WITHDRAWN, PURGED] {
            for k in self.r.keys_under(&[kind])? {
                self.unnote(&k)?;
            }
        }
        self.reread_access()?;
        self.next("applied")
    }
    fn drop_all<R: Row>(&mut self) -> Result<()> {
        for (id, _) in self.r.children::<R>(STORE)? {
            self.drop_row::<R>(STORE, id)?;
        }
        Ok(())
    }
    /// Takes out a page with all that is on it, or a fact. What is on other pages and points here stays: the page comes back under its number, or those
    /// were taken out too. Gives where a page's file was. Nothing if it isn't there.
    pub fn unload(&mut self, id: u64) -> Result<Option<Was>> {
        self.is_loading()?;
        if let Some(f) = self.r.get::<Fact>(id, 0)? {
            self.unload_fact(id, &f)?;
            return Ok(None);
        }
        let Some(page) = self.r.get::<Page>(id, 0)? else {
            return Ok(None);
        };
        for f in self.r.facts_of(id)? {
            let fact = self.r.get::<Fact>(f, 0)?;
            if let Some(fact) = fact.filter(|fact| fact.page == id) {
                self.unload_fact(f, &fact)?;
            }
        }
        for name in names_of(&page) {
            let name = self.r.names.name(&page.source, name);
            self.unnote(&key(CALLED, &[&name, &id.to_be_bytes()]))?;
        }
        self.unnote(&key(HAS_NAMES, &[&id.to_be_bytes()]))?;
        self.origin_changes(id, Some(&page), None)?;
        // The store found these by a name. The other database says which page the rest is about.
        for f in self.r.facts_of(id)? {
            self.look_again(f, Some((id, &page.slug)))?;
        }
        self.look_again_for(id, &page)?;
        for (n, l) in self.r.children::<Link>(id)? {
            let note = self.link_note(id, n, &l, &page.source);
            self.unnote(&note)?;
            self.not_made_from::<Link>(id, n, l.origin)?;
        }
        for (n, e) in self.r.children::<TimelineEntry>(id)? {
            self.not_made_from::<TimelineEntry>(id, n, e.event_page)?;
        }
        self.forget_private_text(&page.source, &page.slug)?;
        self.lands(&copied_save(id))?;
        self.read_again(&page.source, &page.path)?;
        self.drop_rows(id)?;
        self.put_saved(id, None)?;
        Ok(Some(Was {
            source: page.source,
            path: page.path,
        }))
    }
    /// These saves don't wait any more.
    pub fn forget_saves(&mut self, ids: &[String]) -> Result<()> {
        ids.iter().try_for_each(|id| self.lands(id))
    }
    fn unload_fact(&mut self, id: u64, f: &Fact) -> Result<()> {
        for p in [f.page, f.about] {
            self.unnote(&fact_of(p, id))?;
        }
        for k in text_notes(&self.r.names, f, id) {
            self.unnote(&k)?;
        }
        let name = self.r.names.name(&f.source, &f.on);
        self.unnote(&key(FACT_ON_NAME, &[&name, &id.to_be_bytes()]))?;
        self.forgets_subject(id, f)?;
        self.drop_rows(id)
    }
    fn not_made_from<R: Row>(&mut self, owner: u64, id: u64, page: u64) -> Result<()> {
        let made = Made {
            kind: R::KIND,
            owner,
            id,
        };
        self.unnote(&key(MADE_FROM, &[&page.to_be_bytes(), &made.bytes()]))
    }
    /// Which page a fact is about, if only its name says that. `page`: only if it's about this one, and the other database didn't say so: that goes by
    /// the page's own name.
    fn look_again(&mut self, id: u64, page: Option<(u64, &str)>) -> Result<()> {
        let Some(mut f) = self.r.get::<Fact>(id, 0)? else {
            return Ok(());
        };
        if page.is_some_and(|(p, slug)| f.about != p || slug == f.about_whom()) {
            return Ok(());
        }
        let was = f.about;
        f.about = 0;
        self.look_for_subject(&mut f)?;
        self.forgets_subject(id, &f)?;
        if f.about == was && was != 0 {
            return Ok(());
        }
        if f.page != was {
            self.unnote(&fact_of(was, id))?;
        }
        if f.about != 0 {
            self.note(&fact_of(f.about, id), 0)?;
        }
        self.put(id, 0, &f)?;
        self.wait_for_subject(id, &f)
    }
    /// After all pages are in, for those that `unload` took out: facts of other pages that say a name of this one, and what still points at one that
    /// didn't come back.
    pub fn is_back(&mut self, id: u64) -> Result<()> {
        self.is_loading()?;
        let Some(page) = self.r.get::<Page>(id, 0)? else {
            let left = self.r.keys_under(&key(MADE_FROM, &[&id.to_be_bytes()]))?;
            if self.r.get::<Fact>(id, 0)?.is_some()
                || self.r.backlinks(id)?.is_empty()
                    && self.r.facts_of(id)?.is_empty()
                    && left.is_empty()
            {
                return Ok(());
            }
            return Err(Error::Storage(format!(
                "something still points at page {id}, which is gone"
            )));
        };
        // Those that found it by one of their names don't wait for a page of another one.
        for f in self.r.facts_of(id)? {
            self.look_again(f, Some((id, &page.slug)))?;
        }
        self.look_again_for(id, &page)
    }
    /// The facts that can mean a name which this page has or had. It can be another one's by now, or was that of two. A fact about `alice` means the
    /// first page of that name in any of the folders for names.
    fn look_again_for(&mut self, id: u64, page: &Page) -> Result<()> {
        let mut all = BTreeSet::new();
        for slug in names_of(page) {
            let bare = slug.split_once('/').map_or(&**slug, |s| s.1);
            all.extend(names_of_subject(bare));
            all.insert(slug.clone());
        }
        for slug in all {
            let name = self.r.names.name(&page.source, &slug);
            for f in self.r.under(&key(FACT_ABOUT_NAME, &[&name]))? {
                self.look_again(f, None)?;
            }
            for (other, _) in self.r.called_by(&name)? {
                if other != id
                    && let Some(p) = self.r.get::<Page>(other, 0)?
                {
                    for f in self.r.facts_of(other)? {
                        self.look_again(f, Some((other, &p.slug)))?;
                    }
                }
            }
        }
        Ok(())
    }
}

/// What waits beside this copy, but for the files of these pages. Also the saves that take deleted files out of Git, which aren't in it: they're made anew
/// each time.
pub fn waiting_without(dir: &Path, pages: &BTreeSet<u64>) -> Result<(AllWaiting, Vec<String>)> {
    let Some(there) = Beside::read(&dir.join(NAME))? else {
        return Err(Error::Storage(format!("{NAME} is missing from this copy")));
    };
    let mut waiting = there.waiting;
    let gone: BTreeSet<_> = pages.iter().map(|p| copied_save(*p)).collect();
    waiting.retain(|_, w| !gone.contains(&w.saving.save.id));
    let deletions = waiting.extract_if(.., |_, w| is_copied_deletion(&w.saving.save.id));
    let deletions = deletions.map(|(_, w)| w.saving.save.id.clone()).collect();
    Ok((waiting, deletions))
}

#[cfg(test)]
mod tests {
    use crate::rows::Change;
    use crate::load::Whole;
    use crate::rows::{
        Body, Fact, Link, OtherName, Page, Row, Settings, Source, TimelineEntry, Version,
    };
    use crate::store::{ACCESS, LOOKUP, New, ROWS, Store, unpack};
    use redb::{Durability, ReadableDatabase, ReadableTable};
    use std::collections::{BTreeMap, BTreeSet};

    /// The same numbers every time.
    struct Dice(u64);
    impl Dice {
        fn up_to(&mut self, n: u64) -> u64 {
            self.0 = self
                .0
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            (self.0 >> 33) % n
        }
        fn one_in(&mut self, n: u64) -> bool {
            self.up_to(n) == 0
        }
        fn name(&mut self) -> String {
            let folder = ["", "people/", "companies/"][self.up_to(3) as usize];
            format!("{folder}{}", self.up_to(9))
        }
    }
    const FACTS: u64 = 1000;

    #[derive(Clone, Default, PartialEq)]
    struct OnePage {
        slug: String,
        private: bool,
        deleted: bool,
        text: String,
        other_names: Vec<String>,
        /// By number: to a page or a name, and from what page's words.
        links: Vec<(u64, u64, String, u64)>,
        entry: Option<(u64, u64)>,
        versions: u64,
    }
    #[derive(Clone, Default, PartialEq)]
    struct OneFact {
        on: String,
        about: String,
        text: String,
        private: bool,
    }
    /// The other brain, with what its rules make sure of.
    #[derive(Clone, Default)]
    struct There {
        pages: BTreeMap<u64, OnePage>,
        facts: BTreeMap<u64, OneFact>,
        withdrawn: Vec<(String, String)>,
        next: u64,
    }
    impl There {
        fn at(&self, slug: &str) -> Option<u64> {
            let found = self.pages.iter().find(|p| p.1.slug == slug);
            found.map(|p| *p.0)
        }
        fn number(&mut self) -> u64 {
            self.next += 1;
            self.next
        }
        fn text(dice: &mut Dice) -> String {
            format!("Text {}.\nMore {}.", dice.up_to(6), dice.up_to(6))
        }
        fn change(&mut self, dice: &mut Dice) {
            let some = |dice: &mut Dice, of: &BTreeMap<u64, OnePage>| {
                let n = dice.up_to(of.len().max(1) as u64);
                of.keys().nth(n as usize).copied()
            };
            let id = some(dice, &self.pages);
            let (name, other) = (dice.name(), dice.name());
            let new = self.number();
            match (dice.up_to(12), id) {
                (0..=2, _) | (_, None) => {
                    if self.at(&name).is_none() {
                        let page = OnePage {
                            slug: name,
                            private: dice.one_in(3),
                            deleted: dice.one_in(6),
                            text: Self::text(dice),
                            versions: dice.up_to(3),
                            ..OnePage::default()
                        };
                        self.pages.insert(new, page);
                    }
                }
                (3, Some(id)) => {
                    self.pages.remove(&id);
                    for p in self.pages.values_mut() {
                        p.links.retain(|l| l.1 != id);
                        p.links
                            .iter_mut()
                            .filter(|l| l.3 == id)
                            .for_each(|l| l.3 = 0);
                        p.entry = p.entry.filter(|e| e.1 != id);
                    }
                }
                (4, Some(id)) => {
                    if self.at(&name).is_none() {
                        let page = self.pages.get_mut(&id).unwrap();
                        let was = std::mem::replace(&mut page.slug, name);
                        if dice.one_in(2) {
                            page.other_names.push(was);
                        }
                    }
                }
                (5, Some(id)) => {
                    let page = self.pages.get_mut(&id).unwrap();
                    page.private = !page.private;
                }
                (6, Some(id)) => {
                    let page = self.pages.get_mut(&id).unwrap();
                    page.deleted = !page.deleted;
                }
                (7, Some(id)) => self.pages.get_mut(&id).unwrap().text = Self::text(dice),
                (8, Some(id)) => {
                    let to = some(dice, &self.pages).unwrap();
                    let from = some(dice, &self.pages).unwrap();
                    let page = self.pages.get_mut(&id).unwrap();
                    if dice.one_in(3) {
                        page.entry = Some((new, from));
                    } else {
                        let from = if dice.one_in(2) { from } else { 0 };
                        page.links.push((new, to, name, from));
                    }
                }
                (9, Some(_)) => {
                    let n = dice.up_to(1 + self.facts.len() as u64);
                    let n = self.facts.keys().nth(n as usize).copied();
                    if let Some(n) = n {
                        self.facts.remove(&n);
                    }
                }
                (10, Some(_)) if dice.one_in(3) => {
                    let one = (other, crate::facts::fingerprint(&Self::text(dice)));
                    self.withdrawn.push(one);
                }
                _ => {
                    let fact = OneFact {
                        on: name,
                        about: other,
                        text: Self::text(dice),
                        private: dice.one_in(3),
                    };
                    self.facts.insert(FACTS + new, fact);
                }
            }
        }
        fn whole(&self, id: u64) -> Whole {
            let p = &self.pages[&id];
            let mut fields = serde_json::json!({});
            if p.private {
                fields["visibility"] = "private".into();
            }
            let link = |(n, to, name, from): &(u64, u64, String, u64)| {
                let link = Link {
                    to: *to,
                    to_slug: name.clone(),
                    kind: "k".into(),
                    origin: *from,
                    ..Link::default()
                };
                (*n, link)
            };
            Whole {
                page: Page {
                    source: "s".into(),
                    slug: p.slug.clone(),
                    title: p.slug.clone(),
                    frontmatter: fields,
                    deleted_at: p.deleted.then(|| "2026-01-01".into()),
                    other_names: (p.other_names.iter())
                        .map(|slug| OtherName {
                            slug: slug.clone(),
                            ..OtherName::default()
                        })
                        .collect(),
                    ..Page::default()
                },
                body: Body {
                    truth: p.text.clone(),
                    ..Body::default()
                },
                links: p.links.iter().map(link).collect(),
                entries: (p.entry.iter())
                    .map(|(n, from)| {
                        let entry = TimelineEntry {
                            event_page: *from,
                            ..TimelineEntry::default()
                        };
                        (*n, entry)
                    })
                    .collect(),
                versions: (0..p.versions)
                    .map(|n| (id * 100 + n, Version::default()))
                    .collect(),
                ..Whole::default()
            }
        }
        fn fact(&self, id: u64) -> Fact {
            let f = &self.facts[&id];
            Fact {
                source: "s".into(),
                page: self.at(&f.on).unwrap_or(0),
                about: self.at(&f.about).unwrap_or(0),
                on: f.on.clone(),
                subject: f.about.clone(),
                text: f.text.clone(),
                visibility: if f.private { "private" } else { "world" }.into(),
                ..Fact::default()
            }
        }
        /// What a page or a fact that is on none is there, with the facts on it.
        fn all(&self) -> BTreeMap<u64, String> {
            let mut all: BTreeMap<u64, String> = (self.pages.keys())
                .map(|id| (*id, format!("true{:?}{}", self.whole(*id), self.facts_on(*id))))
                .collect();
            for (id, f) in self.facts.keys().map(|id| (*id, self.fact(*id))) {
                if f.page == 0 {
                    all.insert(id, format!("{f:?}"));
                }
            }
            all
        }
        fn facts_on(&self, page: u64) -> String {
            let all = self.facts.keys().map(|id| (id, self.fact(*id)));
            all.filter(|(_, f)| f.page == page)
                .map(|(id, f)| format!("{id} {f:?}"))
                .collect()
        }
        /// The pages, and the facts by the page that they are on.
        fn load(
            &self,
            store: &Store,
            which: impl Fn(u64) -> bool,
            facts: impl Fn(u64) -> bool,
            text: u64,
            all: &BTreeSet<u64>,
        ) {
            let done = store.write(Durability::None, |w| {
                let settings = Settings {
                    owner: "alice".into(),
                };
                w.apply(&Change::PutSettings(settings), 1, 0)?;
                let source = Source {
                    id: "s".into(),
                    ..Source::default()
                };
                w.apply(&Change::PutSource(source), 1, 0)?;
                for id in self.pages.keys().filter(|id| which(**id)) {
                    w.load_page_at(*id, &self.whole(*id), text)?;
                }
                for id in self.facts.keys() {
                    let f = self.fact(*id);
                    if facts(if f.page == 0 { *id } else { f.page }) {
                        w.load_fact(*id, &f)?;
                    }
                }
                for (subject, print) in &self.withdrawn {
                    w.load_withdrawn("s", subject, print)?;
                }
                all.iter().try_for_each(|id| w.is_back(*id))?;
                w.copied()
            });
            done.unwrap();
        }
    }

    fn new_store(name: &str) -> (std::path::PathBuf, Store) {
        let dir = std::env::temp_dir().join(format!("reload-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let new = New {
            brain: 7,
            salt: [3; 32],
            applied: 1,
        };
        let store = Store::rebuild(&dir, 1 << 20, Default::default(), &new).unwrap();
        (dir, store)
    }
    /// Everything in it, but for the number that its words have in the indexes.
    fn all_of(store: &Store) -> BTreeMap<String, String> {
        let tx = store.db.begin_read().unwrap();
        let mut all = BTreeMap::new();
        for row in tx.open_table(ROWS).unwrap().iter().unwrap() {
            let (k, v) = row.unwrap();
            let v = if k.value()[9] == Page::KIND {
                let page: Page = unpack(v.value()).unwrap();
                format!("{:?}", Page { text_lsn: 0, ..page })
            } else {
                format!("{:?}", v.value())
            };
            all.insert(format!("row {:?}", k.value()), v);
        }
        for row in tx.open_table(LOOKUP).unwrap().iter().unwrap() {
            let (k, v) = row.unwrap();
            all.insert(format!("lookup {:?}", k.value()), v.value().to_string());
        }
        for row in tx.open_table(ACCESS).unwrap().iter().unwrap() {
            let (k, v) = row.unwrap();
            // Without that number and the checksum.
            let mut row = v.value()[..v.value().len() - 4].to_vec();
            row[9..17].fill(0);
            all.insert(format!("access {}", k.value()), format!("{row:?}"));
        }
        all
    }

    #[test]
    fn a_copy_that_was_brought_up_to_date_is_as_one_that_is_made_then() {
        for seed in 0..150 {
            let mut dice = Dice(seed);
            let mut there = There::default();
            for _ in 0..40 {
                there.change(&mut dice);
            }
            let (dir, store) = new_store("again");
            let mut was;
            if dice.one_in(2) {
                // The first copy was stopped, and what came after that is as it was when it went on.
                let last = dice.up_to(there.next);
                let mut old = there.clone();
                there.load(&store, |id| id <= last, |_| false, 1, &BTreeSet::new());
                for _ in 0..dice.up_to(12) {
                    there.change(&mut dice);
                }
                let mut text = 0;
                let done = store.write(Durability::None, |w| {
                    text = w.load_more()?;
                    Ok(())
                });
                done.unwrap();
                there.load(&store, |id| id > last, |_| true, text, &BTreeSet::new());
                // One that came or changed meanwhile can have the name of one that is already here, so it comes once more.
                let then = old.all();
                was = there.all();
                was.retain(|id, _| *id > last);
                for (id, one) in &mut was {
                    if then.get(id) != Some(one) {
                        one.clear();
                    }
                }
                old.pages.retain(|id, _| *id <= last);
                for (id, page) in old.pages.keys().map(|id| (*id, old.whole(*id))) {
                    let facts = there.facts_on(id);
                    let same = facts == old.facts_on(id);
                    was.insert(id, format!("{same}{page:?}{facts}"));
                }
            } else {
                there.load(&store, |_| true, |_| true, 1, &BTreeSet::new());
                was = there.all();
            }
            for round in 0..4 {
                for _ in 0..dice.up_to(12) {
                    there.change(&mut dice);
                }
                let is = there.all();
                let ids: BTreeSet<u64> = was.keys().chain(is.keys()).copied().collect();
                let ids: BTreeSet<u64> =
                    (ids.into_iter().filter(|id| was.get(id) != is.get(id))).collect();
                let mut text = 0;
                let count = |store: &Store| {
                    let now = store.snapshot().unwrap();
                    let (all, some) = (now.unchecked().counted(), now.unchecked().counted_of(&ids));
                    (all.unwrap(), some.unwrap())
                };
                let (all_before, some_before) = count(&store);
                let done = store.write(Durability::None, |w| {
                    text = w.load_more()?;
                    ids.iter().try_for_each(|id| w.unload(*id).map(drop))
                });
                done.unwrap();
                // Stopped, and once more from the start.
                if dice.one_in(3) {
                    let done = store.write(Durability::None, |w| {
                        for id in ids.iter().filter(|id| there.pages.contains_key(id)) {
                            w.load_page_at(*id, &there.whole(*id), text)?;
                        }
                        text = w.load_more()?;
                        ids.iter().try_for_each(|id| w.unload(*id).map(drop))
                    });
                    done.unwrap();
                }
                let which = |id| ids.contains(&id);
                there.load(&store, which, which, text, &ids);
                was = is;
                let (all, some) = count(&store);
                for (kind, n) in some {
                    let before = all_before[kind] - some_before.get(kind).unwrap_or(&0);
                    assert_eq!(all[kind], before + n, "seed {seed}, round {round}: {kind}");
                }

                let (fresh_dir, fresh) = new_store("fresh");
                there.load(&fresh, |_| true, |_| true, 1, &BTreeSet::new());
                let (is, wanted) = (all_of(&store), all_of(&fresh));
                let other: Vec<_> = (is.iter())
                    .filter(|(k, v)| wanted.get(*k) != Some(v))
                    .map(|r| ("only here", r))
                    .chain(
                        (wanted.iter())
                            .filter(|(k, v)| is.get(*k) != Some(v))
                            .map(|r| ("only there", r)),
                    )
                    .collect();
                assert!(other.is_empty(), "seed {seed}, round {round}: {other:#?}");
                drop(fresh);
                std::fs::remove_dir_all(fresh_dir).unwrap();
            }
            drop(store);
            std::fs::remove_dir_all(dir).unwrap();
        }
    }
}
