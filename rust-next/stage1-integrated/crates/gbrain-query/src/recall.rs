//! What is remembered: saved facts, the newest first, about one page, or those that share the most words with a question.
//!
//! `Facts` holds the words, names and times of all facts, so nothing it says may go to a caller. It only says which facts to read, and in which
//! order. `Snapshot::read_remembered` decides which of them the caller gets.

use crate::brain::Brain;
use gbrain_records::access::{Access, Caller, Rights};
use gbrain_records::rows::Fact;
use gbrain_records::store::{Error, Remembered, Result};
use gbrain_save::facts::without_row_numbers;
use gbrain_save::memory::{fact_id, number_of};
use gbrain_save::time::instant;
use gbrain_search::{Pages, words};
use gbrain_steps::day::Day;
use gbrain_steps::name_key;
use gbrain_steps::words::{is_common, words as split};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, PoisonError, RwLock};
use std::time::UNIX_EPOCH;

pub const LIMIT_MOST: usize = 100;
/// A question with more words than this is a whole message, and no fact has a third of them.
const WORDS_MOST: usize = 12;
/// A fact has to have this share of the question's words, as in today's GBrain.
const SHARE_LEAST: f64 = 0.34;
/// A fact with more than this many times the question's words is a long one that shares some with every question.
const LONG: usize = 3;

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Recall {
    /// A page's name, or what a person or thing is called.
    pub entity: Option<String>,
    pub question: Option<String>,
    /// Seconds since 1970. Only facts from then on.
    pub since: Option<i64>,
    /// With `since`: also facts that say no day, if they were saved then.
    pub include_undated: bool,
    /// Also facts that no longer hold.
    pub include_expired: bool,
    /// Only facts that have this in their text.
    pub grep: Option<String>,
    pub limit: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Recalled {
    pub facts: Vec<Told>,
    /// The entity could be any of these. Then there are no facts: they would be about different people.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub could_be: Vec<Name>,
    /// The question has no word to look for.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub no_words: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct Name {
    pub source_id: String,
    pub entity_slug: String,
}

/// A fact as the caller gets it.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Told {
    pub fact_id: String,
    pub fact: String,
    pub kind: String,
    pub source_id: String,
    pub entity_slug: Option<String>,
    /// The page it is written on.
    pub page: Option<String>,
    pub visibility: &'static str,
    pub confidence: f32,
    pub trust_tier: String,
    pub valid_from: Option<String>,
    pub valid_until: Option<String>,
    pub expired_at: Option<String>,
    pub created_at: Option<String>,
    pub superseded_by: Option<String>,
    /// What it says about where it is from: `source`, `context`, `notability` and `attributed_to`.
    pub said: Value,
    /// The share of the question's words that it has.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relevance: Option<f64>,
}

#[derive(Default)]
pub struct Facts(RwLock<Held>);

#[derive(Default)]
struct Held {
    of: HashMap<u32, Item>,
    by_time: BTreeSet<(i64, u32)>,
    by_source: HashMap<Arc<str>, Pages>,
    by_word: HashMap<u64, Pages>,
    /// By every way to call what a fact is about. Whether it has a page is for the caller to know: for some it's a name without one.
    by_name: HashMap<String, Pages>,
    by_page: HashMap<u32, Pages>,
    private: Pages,
    over: Pages,
    undated: Pages,
}

/// What `Held` has of a fact, also to take it out again. Making it takes most of the time, and nobody has to wait for it.
pub struct Item {
    source: Arc<str>,
    at: i64,
    /// When it was saved.
    saved: i64,
    words: Box<[u64]>,
    names: Vec<String>,
    page: u32,
    private: bool,
    over: bool,
    undated: bool,
}
impl Item {
    pub fn new(f: &Fact) -> Self {
        Self {
            source: f.source.as_str().into(),
            at: time(f),
            saved: instant(&f.created_at).unwrap_or(i64::MIN),
            words: hashes(&[&*f.text, &f.subject, &f.about_name].join(" ")),
            names: names(f),
            page: u32::try_from(f.about).unwrap_or_default(),
            private: f.is_private(),
            over: is_over(f),
            undated: instant(&f.valid_from).is_none(),
        }
    }
}

fn hashes(text: &str) -> Box<[u64]> {
    words::count(text).1.into_iter().map(|(hash, _)| hash).collect()
}

/// When it began to hold, or else when it was saved.
fn time(f: &Fact) -> i64 {
    instant(&f.valid_from).or_else(|| instant(&f.created_at)).unwrap_or(i64::MIN)
}

/// Every way to call what it is about.
fn names(f: &Fact) -> Vec<String> {
    let mut all: Vec<String> = f.could_be_about().iter().map(|n| name_key(n)).collect();
    all.push(name_key(ending(f.about_whom())));
    all.retain(|n| !n.is_empty());
    all.sort_unstable();
    all.dedup();
    all
}
fn ending(name: &str) -> &str {
    name.rsplit('/').next().unwrap_or_default()
}

fn take<K: std::hash::Hash + Eq>(all: &mut HashMap<K, Pages>, key: &K, fact: u32) {
    if let Some(facts) = all.get_mut(key) {
        facts.remove(fact);
        if facts.is_empty() {
            all.remove(key);
        }
    }
}

impl Facts {
    pub fn put(&self, id: u32, f: &Fact) {
        self.fill([(id, Item::new(f))]);
    }
    pub fn fill(&self, facts: impl IntoIterator<Item = (u32, Item)>) {
        let mut held = self.0.write().unwrap_or_else(PoisonError::into_inner);
        facts.into_iter().for_each(|(id, fact)| held.put(id, fact));
    }

    pub fn forget(&self, id: u32) {
        self.0.write().unwrap_or_else(PoisonError::into_inner).forget(id);
    }

    fn held(&self) -> std::sync::RwLockReadGuard<'_, Held> {
        self.0.read().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Something says that it no longer holds, whatever the day is.
fn is_over(f: &Fact) -> bool {
    !f.expired_at.is_empty() || f.superseded_by != 0
}

impl Held {
    fn put(&mut self, id: u32, item: Item) {
        self.forget(id);
        self.by_time.insert((item.at, id));
        self.by_source.entry(item.source.clone()).or_default().insert(id);
        for word in &item.words {
            self.by_word.entry(*word).or_default().insert(id);
        }
        for name in &item.names {
            self.by_name.entry(name.clone()).or_default().insert(id);
        }
        if item.page != 0 {
            self.by_page.entry(item.page).or_default().insert(id);
        }
        for (set, is_in) in [(&mut self.private, item.private), (&mut self.over, item.over), (&mut self.undated, item.undated)] {
            if is_in {
                set.insert(id);
            }
        }
        self.of.insert(id, item);
    }

    fn forget(&mut self, id: u32) {
        let Some(item) = self.of.remove(&id) else { return };
        self.by_time.remove(&(item.at, id));
        take(&mut self.by_source, &item.source, id);
        item.words.iter().for_each(|w| take(&mut self.by_word, w, id));
        item.names.iter().for_each(|n| take(&mut self.by_name, n, id));
        take(&mut self.by_page, &item.page, id);
        for set in [&mut self.private, &mut self.over, &mut self.undated] {
            set.remove(id);
        }
    }

    /// Those that may be for this caller, so that not every fact is read to find that it isn't.
    fn open_to(&self, access: &Access, rights: &Rights) -> Pages {
        let mut all = Pages::new();
        for (source, facts) in self.by_source.iter().filter(|(s, _)| !access.is_archived(s)) {
            if access.reads_private(rights, source) {
                all |= facts;
            } else if access.reads(rights, source) {
                all |= facts - &self.private;
            }
        }
        all
    }

    /// The newest first. Of two from the same moment, the one that was saved later.
    fn newest<'a>(&'a self, within: &'a Pages) -> Box<dyn Iterator<Item = u32> + 'a> {
        // A few are sorted faster than all are gone through.
        if within.len() < self.by_time.len() as u64 / 16 {
            let mut some: Vec<(i64, u32)> = within.iter().filter_map(|id| Some((self.of.get(&id)?.at, id))).collect();
            some.sort_unstable();
            return Box::new(some.into_iter().rev().map(|(_, id)| id));
        }
        Box::new(self.by_time.iter().rev().map(|(_, id)| *id).filter(|id| within.contains(*id)))
    }

    /// Those that were saved after this moment, or after this fact of the same one, the oldest first.
    fn saved_after(&self, within: &Pages, at: i64, last: u32, most: usize) -> Vec<u32> {
        let saved = |id: u32| Some((self.of.get(&id)?.saved, id));
        let mut all: Vec<(i64, u32)> = within.iter().filter_map(saved).filter(|of| *of > (at, last)).collect();
        if most < all.len() {
            all.select_nth_unstable(most);
            all.truncate(most);
        }
        all.sort_unstable();
        all.into_iter().map(|(_, id)| id).collect()
    }

    /// Those that share enough words with the question, the best first and then the newest. Nothing here goes by how many other facts have a
    /// word: that would tell of facts the caller may not read.
    fn ranked(&self, asked: &[u64], within: &Pages) -> Vec<(u32, f64)> {
        let mut hits: HashMap<u32, usize> = HashMap::new();
        for facts in asked.iter().filter_map(|word| self.by_word.get(word)) {
            for id in facts & within {
                *hits.entry(id).or_default() += 1;
            }
        }
        let share = |(id, hits): (u32, usize)| {
            let item = self.of.get(&id)?;
            let of = asked.len().min(WORDS_MOST).max(item.words.len() / LONG);
            Some((hits as f64 / of as f64, item.at, id)).filter(|(share, ..)| *share >= SHARE_LEAST)
        };
        let mut all: Vec<_> = hits.into_iter().filter_map(share).collect();
        all.sort_unstable_by(|a, b| b.0.total_cmp(&a.0).then_with(|| (b.1, b.2).cmp(&(a.1, a.2))));
        all.into_iter().map(|(share, _, id)| (id, share.min(1.0))).collect()
    }
}

/// The words of a question that say what it is about. A day or a year says when, unless there is nothing else.
fn asked(question: &str) -> Vec<u64> {
    let is_when = |w: &str| Day::parse(w).is_some() || w.len() == 4 && w.bytes().all(|b| b.is_ascii_digit());
    let all = split(question);
    let said = |keep: &dyn Fn(&str) -> bool| {
        let kept: Vec<&str> = all.iter().map(|w| w.text.as_str()).filter(|w| keep(w)).collect();
        hashes(&kept.join(" ")).into_vec()
    };
    let about = said(&|w| !is_common(w) && !is_when(w));
    if about.is_empty() { said(&|_| true) } else { about }
}

/// Facts that are about one page, or about one name without a page.
struct About {
    name: Name,
    facts: Pages,
}

impl Brain {
    /// Answers whoever `who` says is asking. Everything is read twice, at two moments, and only what is the same both times leaves: a fact that was
    /// forgotten or closed meanwhile isn't told.
    pub fn recall(&self, who: impl Fn() -> Caller, ask: &Recall) -> Result<(Caller, Recalled)> {
        if ask.limit == 0 || ask.limit > LIMIT_MOST {
            return Err(Error::Refused("limit_out_of_range".into()));
        }
        self.twice(who, |caller| self.recall_once(caller, ask))
    }

    fn recall_once(&self, caller: &Caller, ask: &Recall) -> Result<Recalled> {
        let access = self.records.store().newest().access.clone();
        let Some(rights) = access.rights(caller) else { return Ok(Recalled::default()) };
        let now = UNIX_EPOCH.elapsed().map_or(0, |t| t.as_secs() as i64);
        let held = self.facts.held();
        let mut within = held.open_to(&access, &rights);
        if !ask.include_expired {
            within -= &held.over;
        }
        if let Some(since) = ask.since {
            within &= held.by_time.range((since, 0)..).map(|(_, id)| *id).collect::<Pages>();
            if !ask.include_undated {
                within -= &held.undated;
            }
        }
        let grep = ask.grep.as_ref().map(|g| g.to_lowercase());
        let is_wanted = |f: &Fact| {
            let holds = !is_over(f) && instant(&f.valid_until).is_none_or(|end| end > now);
            (ask.include_expired || holds) && grep.as_ref().is_none_or(|g| f.text.to_lowercase().contains(g))
        };
        let snapshot = self.records.store().snapshot()?;
        let read = |ids: &mut dyn Iterator<Item = u32>, most| snapshot.read_remembered(caller, ids.map(u64::from), most, is_wanted);

        let mut out = Recalled::default();
        if let Some(entity) = ask.entity.as_deref().filter(|e| !e.trim().is_empty()) {
            let mut all = self.about(&held, &access, caller, entity, &within)?;
            let mut has_some = Vec::new();
            for about in &all {
                has_some.push(!read(&mut about.facts.iter(), 1)?.is_empty());
            }
            let mut has_some = has_some.into_iter();
            all.retain(|_| has_some.next() == Some(true));
            if all.len() > 1 && !is_one(&access, &all) {
                out.could_be = all.into_iter().map(|a| a.name).collect();
                out.could_be.sort_unstable();
                return Ok(out);
            }
            within = all.into_iter().fold(Pages::new(), |some, a| some | a.facts);
        }
        let mut shares = HashMap::new();
        let found = if let Some(question) = &ask.question {
            let asked = asked(question);
            out.no_words = asked.is_empty();
            let ranked = held.ranked(&asked, &within);
            let found = read(&mut ranked.iter().map(|r| r.0), ask.limit)?;
            shares.extend(ranked.into_iter().map(|(id, share)| (u64::from(id), share)));
            found
        } else {
            read(&mut held.newest(&within), ask.limit)?
        };
        for r in found {
            let relevance = shares.get(&r.id).map(|s| (s * 1e4).round() / 1e4);
            out.facts.push(self.told(&access, caller, r, relevance)?);
        }
        Ok(out)
    }

    /// The facts that hold and were saved after this moment, the oldest first. `after` is one of that same moment that he has already. If that one is gone, he
    /// gets those of its moment again.
    pub(crate) fn saved_since(&self, caller: &Caller, at: i64, after: Option<&str>, limit: usize, now: u64) -> Result<Vec<Told>> {
        let access = self.records.store().newest().access.clone();
        let Some(rights) = access.rights(caller) else { return Ok(Vec::new()) };
        let now = i64::try_from(now).unwrap_or(i64::MAX);
        let store = self.records.store();
        let snapshot = store.snapshot()?;
        let last = match after.map(|id| (id, number_of(store, id))) {
            None => u32::MAX,
            Some((id, Some(n))) if snapshot.read_remembered(caller, [u64::from(n)], 1, |f| fact_id(store, n.into(), f) == id)?.len() == 1 => n,
            Some(_) => 0,
        };
        let held = self.facts.held();
        let mut within = held.open_to(&access, &rights);
        within -= &held.over;
        let holds = |f: &Fact| !is_over(f) && instant(&f.valid_until).is_none_or(|end| end > now);
        let (mut out, mut last, mut at) = (Vec::new(), last, at);
        // Some of them may not be for him, or have ended.
        while out.len() < limit {
            let some = held.saved_after(&within, at, last, limit);
            let Some(end) = some.last().copied() else { break };
            (at, last) = (held.of[&end].saved, end);
            for r in snapshot.read_remembered(caller, some.iter().map(|n| u64::from(*n)), limit - out.len(), holds)? {
                out.push(self.told(&access, caller, r, None)?);
            }
        }
        Ok(out)
    }

    /// What is remembered about this page, the newest first, with what he has of his own about the same one. `over`: also what no longer holds. Empty
    /// for a name that is only in facts, unless they are from this source.
    pub(crate) fn remembered_of(&self, caller: &Caller, of: &Name, over: bool, now: u64) -> Result<Vec<Remembered>> {
        let access = self.records.store().newest().access.clone();
        let Some(rights) = access.rights(caller) else { return Ok(Vec::new()) };
        let now = i64::try_from(now).unwrap_or(i64::MAX);
        let held = self.facts.held();
        let mut within = held.open_to(&access, &rights);
        if !over {
            within -= &held.over;
        }
        let mut all = self.about(&held, &access, caller, &of.entity_slug, &within)?;
        if !is_one(&access, &all) {
            all.retain(|a| a.name == *of);
        }
        let within = all.into_iter().fold(Pages::new(), |some, a| some | a.facts);
        let holds = |f: &Fact| over || !is_over(f) && instant(&f.valid_until).is_none_or(|end| end > now);
        self.records.store().snapshot()?.read_remembered(caller, held.newest(&within).map(u64::from), usize::MAX, holds)
    }
    /// The sources in which facts are about this name, page or not.
    pub(crate) fn sources_with(&self, caller: &Caller, slug: &str) -> Result<Vec<Name>> {
        let access = self.records.store().newest().access.clone();
        let Some(rights) = access.rights(caller) else { return Ok(Vec::new()) };
        let held = self.facts.held();
        let within = held.open_to(&access, &rights);
        let all = self.about(&held, &access, caller, slug, &within)?;
        Ok(all.into_iter().filter(|a| a.name.entity_slug == slug && !a.facts.is_empty()).map(|a| a.name).collect())
    }

    /// Whom the caller can mean by this name: a page that has it as its slug, or else every page that is called so, and what facts are about that have no page.
    fn about(&self, held: &Held, access: &Access, caller: &Caller, entity: &str, within: &Pages) -> Result<Vec<About>> {
        let key = name_key(entity);
        let readable = self.records.store().newest().readable(caller);
        let snapshot = self.records.store().snapshot()?;
        let mut pages = Vec::new();
        for page in &self.lookup.named(&key, &readable) {
            if let Some(row) = snapshot.read_page(caller, u64::from(page))? {
                pages.push((page, Name { source_id: row.source, entity_slug: row.slug }));
            }
        }
        if pages.iter().any(|(_, n)| n.entity_slug == entity) {
            pages.retain(|(_, n)| n.entity_slug == entity);
        }
        let mut all: Vec<About> = pages
            .into_iter()
            .map(|(page, name)| About { name, facts: held.by_page.get(&page).map_or_else(Pages::new, |f| f & within) })
            .collect();
        // What he has of his own about the same one is under its slug, whatever he calls it now.
        if let [one] = &all[..] {
            let slug = one.name.entity_slug.clone();
            let own = |source: &str| access.is_everybodys(source) != access.is_everybodys(&one.name.source_id);
            let mut same = Vec::new();
            for page in &self.lookup.named(&name_key(&slug), &readable) {
                if let Some(row) = snapshot.read_page(caller, u64::from(page))?.filter(|r| r.slug == slug && own(&r.source)) {
                    let facts = held.by_page.get(&page).map_or_else(Pages::new, |f| f & within);
                    same.push(About { name: Name { source_id: row.source, entity_slug: row.slug }, facts });
                }
            }
            all.append(&mut same);
        }
        let slugs: BTreeSet<String> = all.iter().map(|a| a.name.entity_slug.clone()).collect();
        let mut others: BTreeMap<Name, Pages> = BTreeMap::new();
        for called in slugs.iter().map(|s| name_key(s)).chain([key.clone()]).collect::<BTreeSet<_>>() {
            for fact in held.by_name.get(&called).into_iter().flat_map(|f| f & within) {
                // Whoever can't read its page hears the same as if there were none.
                if held.of.get(&fact).is_none_or(|f| readable.contains(f.page)) {
                    continue;
                }
                let Some(r) = snapshot.read_remembered(caller, [u64::from(fact)], 1, |_| true)?.pop() else { continue };
                let name = Name { source_id: r.fact.source.clone(), entity_slug: r.fact.about_whom().into() };
                if called == key || slugs.contains(&name.entity_slug) {
                    others.entry(name).or_default().insert(fact);
                }
            }
        }
        for (name, facts) in others {
            // Its page is there by now under another name.
            let mut here = all.iter_mut().filter(|a| a.name.source_id == name.source_id);
            match (here.next(), here.next()) {
                (Some(one), None) => one.facts |= facts,
                _ => all.push(About { name, facts }),
            }
        }
        Ok(all)
    }

    pub(crate) fn told(&self, access: &Access, caller: &Caller, r: Remembered, relevance: Option<f64>) -> Result<Told> {
        let snapshot = self.records.store().snapshot()?;
        let some = |text: &str| Some(text.to_owned()).filter(|t| !t.is_empty());
        let f = &r.fact;
        let about = if f.about == 0 { None } else { snapshot.read_page(caller, f.about)? };
        let on = if f.page == 0 { None } else { snapshot.read_page(caller, f.page)? };
        let is_private = f.is_private() || on.as_ref().is_some_and(|p| p.is_private()) || access.private_to(&f.source).is_some();
        let mut said = f.kept.clone();
        if let Some(Value::String(context)) = said.get_mut("context") {
            *context = without_row_numbers(context);
        }
        let store = self.records.store();
        Ok(Told {
            fact_id: fact_id(store, r.id, f),
            fact: f.text.clone(),
            kind: f.kind.clone(),
            source_id: f.source.clone(),
            entity_slug: about.map(|p| p.slug).or_else(|| some(f.about_whom())),
            page: on.map(|p| p.slug),
            visibility: if is_private { "private" } else { "world" },
            confidence: f.confidence,
            trust_tier: if f.trust.is_empty() { "unknown".into() } else { f.trust.clone() },
            valid_from: some(&f.valid_from),
            valid_until: some(&f.valid_until),
            expired_at: some(&f.expired_at),
            created_at: some(&f.created_at),
            superseded_by: r.by.map(|(id, f)| fact_id(store, id, &f)),
            said,
            relevance,
        })
    }
}

/// Somebody's own source has what only he knows of the people and projects that the shared one is about, so the same name in both is one of them.
fn is_one(access: &Access, all: &[About]) -> bool {
    let end = |a: &About| name_key(ending(&a.name.entity_slug));
    let is_bare = |a: &About| !a.name.entity_slug.contains('/');
    let (shared, own): (Vec<_>, Vec<_>) = all.iter().partition(|a| access.is_everybodys(&a.name.source_id));
    let [shared] = shared[..] else { return false };
    let sources: BTreeSet<&str> = own.iter().map(|a| &*a.name.source_id).collect();
    sources.len() == own.len()
        && own.iter().all(|a| a.name.entity_slug == shared.name.entity_slug || (is_bare(a) || is_bare(shared)) && end(a) == end(shared))
}
