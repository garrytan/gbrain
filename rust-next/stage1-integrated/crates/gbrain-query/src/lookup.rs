//! Which pages have a name, and which are about a day. Held in memory and built from the store at every start, so it can't disagree with it
//! for long: whoever reads it looks at the page itself before using what it says. It holds every page, so nothing here may go to a caller
//! before `Gate::within` has cut it down.

use gbrain_records::date_and_time;
use gbrain_records::rows::Page;
use gbrain_search::Pages;
use gbrain_steps::day::{Day, Span, Zone};
use gbrain_steps::names::{name_key, spelling};
use gbrain_steps::Has;
use serde::Deserialize;
use serde_json::Value;
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::hash::{BuildHasherDefault, DefaultHasher, Hash, Hasher};
use std::sync::{Arc, PoisonError, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Default)]
pub struct Lookup(RwLock<Held>);

#[derive(Default)]
struct Held {
    /// By a hash of each name. `Of` has the name itself.
    names: HashMap<u64, Few, BuildHasherDefault<AsItIs>>,
    days: BTreeMap<Day, Pages>,
    /// Those that don't say a day, by the one they count under instead, in UTC.
    made: BTreeMap<Day, Pages>,
    /// Pages that are never to be embedded.
    words_only: Pages,
    /// Every source that has had a page.
    sources: BTreeSet<Arc<str>>,
    never_searched: Pages,
    of: HashMap<u32, Of>,
}

struct Of {
    names: Vec<Called>,
    /// Its day, with the date as written.
    day: Option<Dated>,
    /// Without a day of its own: when it was made, in microseconds since 1970. `UNKNOWN` with one, or if nobody knows.
    stands_for: i64,
    slug: Box<str>,
    source: Arc<str>,
    /// When it was made and last changed, in microseconds since 1970. `UNKNOWN` if nobody knows.
    made: i64,
    changed: i64,
}
impl Of {
    fn day_made(&self) -> Option<Day> {
        (self.stands_for != UNKNOWN).then_some(Day((self.stands_for / DAY) as i32))
    }
}
/// One name of a page.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct Called {
    key: Box<str>,
    spelling: u32,
    alias: bool,
}
/// The pages of one name. Nearly always that's one, and in a big brain there are millions of names.
enum Few {
    One(u32),
    More(Pages),
}
impl Few {
    fn insert(&mut self, page: u32) {
        match self {
            Self::One(it) if *it == page => {}
            Self::One(it) => *self = Self::More([*it, page].into_iter().collect()),
            Self::More(all) => drop(all.insert(page)),
        }
    }
    /// Whether that was the last one.
    fn remove(&mut self, page: u32) -> bool {
        match self {
            Self::One(it) => *it == page,
            Self::More(all) => {
                all.remove(page);
                all.is_empty()
            }
        }
    }
    fn within(&self, within: &Pages) -> Pages {
        match self {
            Self::One(it) => within.contains(*it).then_some(*it).into_iter().collect(),
            Self::More(all) => all & within,
        }
    }
}
fn hash(name: &str) -> u64 {
    let mut h = DefaultHasher::new();
    name.hash(&mut h);
    h.finish()
}
/// For a key that is a hash already.
#[derive(Default)]
struct AsItIs(u64);
impl Hasher for AsItIs {
    fn write(&mut self, _: &[u8]) {
        unreachable!("only for numbers")
    }
    fn write_u64(&mut self, n: u64) {
        self.0 = n;
    }
    fn finish(&self) -> u64 {
        self.0
    }
}

/// Before every other moment, so such a page is the oldest.
pub const UNKNOWN: i64 = i64::MIN;

type Dated = (Day, String);

/// What is held of a page. Making it takes most of the time, and nobody has to wait for it.
pub struct Entry {
    of: Of,
    hashes: Vec<u64>,
    source: String,
    words_only: bool,
    never_searched: bool,
}
impl Entry {
    pub fn new(page: &Page) -> Self {
        let called = |(n, alias): (String, bool)| Called { key: name_key(&n).into(), spelling: spelling(&n), alias };
        let mut names: Vec<Called> = names(page).into_iter().map(called).filter(|n| !n.key.is_empty()).collect();
        names.sort_unstable();
        names.dedup();
        let [made, changed] = [&page.created_at, &page.updated_at].map(|t| micros(t).unwrap_or(UNKNOWN));
        let day = date(page).and_then(|d| Some((Day::parse(&d)?, d)));
        let stands_for = if day.is_some() { UNKNOWN } else { stands_for(page, made, changed) };
        Self {
            hashes: names.iter().map(|n| hash(&n.key)).collect(),
            of: Of { names, day, stands_for, slug: page.slug.as_str().into(), source: Arc::default(), made, changed },
            source: page.source.clone(),
            words_only: never_embedded(page),
            never_searched: crate::never_searched(page),
        }
    }
}

/// Every way to call a page: its title, slug and slug ending, and then its aliases and the slugs it had before.
pub fn names(page: &Page) -> Vec<(String, bool)> {
    let ending = page.slug.rsplit('/').next().unwrap_or_default();
    let own = [page.title.as_str(), &page.slug, ending].map(|n| (n.to_owned(), false));
    let other = page.other_names.iter().map(|n| n.slug.clone());
    own.into_iter().chain(aliases(page).into_iter().chain(other).map(|n| (n, true))).filter(|(n, _)| !n.is_empty()).collect()
}

pub fn aliases(page: &Page) -> Vec<String> {
    let one = |v: &Value| v.as_str().map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
    match page.frontmatter.get("aliases") {
        Some(Value::Array(all)) => all.iter().filter_map(one).collect(),
        Some(v) => one(v).into_iter().collect(),
        None => Vec::new(),
    }
}

/// The owner wants nothing of this page sent to an embedding model: not its text, and not a fact or take made from it. Whatever is built to make
/// embeddings has to ask this first. Until then such a page is found by its words alone, and nothing is missing.
pub fn never_embedded(page: &Page) -> bool {
    page.frontmatter.get("embed_skip").is_some()
}

/// The same, set by the owner and not by GBrain because the page is too long. No reranker gets its text either.
pub fn stays_here(page: &Page) -> bool {
    never_embedded(page) && page.frontmatter["embed_skip"]["reason"] != "oversized"
}

/// The day a page says it is about. The day it was saved isn't one.
pub fn date(page: &Page) -> Option<String> {
    dated(page).map(|d| d.1)
}
/// The same, with where the page says it: the order and the forms of `src/core/effective-date.ts`, so that both engines find the same pages.
pub fn dated(page: &Page) -> Option<(&'static str, String)> {
    let latest = SystemTime::now().duration_since(UNIX_EPOCH).map_or(Day(i32::MAX), |now| Day((now.as_secs() / 86_400) as i32 + 365));
    let field = |name| page.frontmatter.get(name).and_then(Value::as_str).and_then(|d| as_written(d, latest));
    let ending = page.slug.rsplit('/').next().unwrap_or_default();
    let in_name = || Some(("filename", Day::parse(ending).filter(|day| (RECENT..=latest).contains(day))?.to_string()));
    let in_field = || ["event_date", "date", "published"].into_iter().find_map(|name| Some((name, field(name)?)));
    let named = if page.slug.starts_with("daily/") || page.slug.starts_with("meetings/") { in_name().or_else(in_field) } else { in_field().or_else(in_name) };
    named.or_else(|| ["created", "created_at", "date_created", "date created"].into_iter().find_map(field).map(|d| ("created", d)))
}
/// 1990. A day before that is believed only if somebody wrote it out in a field.
const RECENT: Day = Day(7305);

/// A moment as it is, and every other date as `2025-03-04`. None for what stands for no date, or is more than a year ahead.
fn as_written(text: &str, latest: Day) -> Option<String> {
    let text = text.trim();
    let moment = Day::parse(text).filter(|_| text.contains(':') && Zone::default().day(text).is_some());
    let day = moment.or_else(|| Day::written(text)).or_else(|| Day::parse(text))?;
    if day == Day(0) || Some(day) == Day::new(1, 1, 1) || day > latest {
        return None;
    }
    // YAML reads a plain date as midnight in Greenwich, and a copied brain has it like that.
    let plain = moment.is_none() || micros(text).is_some_and(|m| m % DAY == 0);
    Some(if plain { day.to_string() } else { text.to_owned() })
}

/// When a page that doesn't say its day was made. A later save doesn't change it.
///
/// The other engine keeps that in the row, as `fallback`, and the row came along with the copy. A row without it counts there by its last change, until
/// the page is saved again.
fn stands_for(page: &Page, made: i64, changed: i64) -> i64 {
    #[derive(Deserialize)]
    struct Row<'a> {
        #[serde(borrow)]
        effective_date: Option<Cow<'a, str>>,
        #[serde(borrow)]
        effective_date_source: Option<Cow<'a, str>>,
        #[serde(borrow)]
        updated_at: Option<Cow<'a, str>>,
    }
    let of = |time: &Option<Cow<str>>| time.as_deref().and_then(micros);
    let row = page.kept.get("postgres").and_then(Value::as_str).and_then(|row| serde_json::from_str::<Row>(row).ok());
    let there = row.and_then(|row| match row.effective_date {
        Some(_) => of(&row.effective_date).filter(|_| row.effective_date_source.as_deref() == Some("fallback")),
        None => of(&row.updated_at).filter(|at| *at == changed),
    });
    let recent = |at: &i64| *at >= i64::from(RECENT.0) * DAY;
    there.into_iter().chain([made, changed]).find(recent).unwrap_or(UNKNOWN)
}
/// In microseconds.
const DAY: i64 = 86_400 * 1_000_000;

/// A moment as the store or Postgres writes it, in microseconds since 1970.
pub(crate) fn micros(text: &str) -> Option<i64> {
    let day = Day::parse(text)?;
    let (time, rest) = text.get(11..)?.split_at_checked(8)?;
    let (part, zone) = rest.split_at(rest.find(['Z', '+', '-'])?);
    let ahead = match zone.split_at(1) {
        ("Z", "") => 0,
        (sign, zone) => {
            let (hours, minutes) = zone.split_once(':').unwrap_or((zone, "0"));
            (hours.parse::<i64>().ok()? * 60 + minutes.parse::<i64>().ok()?) * if sign == "-" { -1 } else { 1 }
        }
    };
    let of = |n: usize| time.get(n..n + 2)?.parse::<i64>().ok();
    let part = format!("{:0<6.6}", part.strip_prefix('.').unwrap_or_default()).parse::<i64>().ok()?;
    Some(((i64::from(day.0) * 86_400 + of(0)? * 3600 + of(3)? * 60 + of(6)? - ahead * 60) * 1_000_000) + part)
}

/// In which order pages are listed. Of two that are alike, slug and source say which is first, so that a list can go on where it stopped.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Sort {
    #[default]
    UpdatedDesc,
    UpdatedAsc,
    CreatedDesc,
    Slug,
}
/// Only what was changed after this moment, or after this page in the order of `UpdatedAsc`.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct After {
    pub at: i64,
    pub slug: Option<String>,
    pub source: Option<String>,
}
impl After {
    fn comes_before(&self, page: &Of) -> bool {
        let same = || match (&self.slug, &self.source) {
            (Some(slug), Some(source)) => (&*page.slug, &*page.source) > (slug, source),
            (Some(slug), None) => *page.slug > **slug,
            _ => false,
        };
        page.changed > self.at || page.changed == self.at && same()
    }
}

/// The threes of characters in a name, each word with two spaces before it and one after it, as `pg_trgm` takes them. What starts alike counts more.
fn threes(key: &str, mut each: impl FnMut(u64)) {
    for word in key.split(' ').filter(|w| !w.is_empty()) {
        let (mut a, mut b) = (' ', ' ');
        for c in word.chars().chain([' ']) {
            each((a as u64) << 42 | (b as u64) << 21 | c as u64);
            (a, b) = (b, c);
        }
    }
}
/// A name that has less than this share of all threes in common with what is asked for isn't like it.
const LIKE_LEAST: f32 = 0.3;

/// What somebody remembers of a name.
struct Partial {
    key: String,
    threes: HashSet<u64>,
    /// Which threes it can have, to see fast that a name has nothing of it.
    some: Box<[u64; 1024]>,
}
impl Partial {
    fn new(key: String) -> Self {
        let (mut all, mut some) = (HashSet::new(), Box::new([0; 1024]));
        threes(&key, |t| {
            all.insert(t);
            some[Self::at(t).0] |= Self::at(t).1;
        });
        Self { key, threes: all, some }
    }
    fn at(three: u64) -> (usize, u64) {
        let n = three.wrapping_mul(0x9e37_79b9_7f4a_7c15) >> 48;
        ((n >> 6) as usize, 1 << (n & 63))
    }
    /// How much a name is like it, from 0 to 1. None if it isn't, and doesn't have it in it either.
    fn like(&self, name: &str) -> Option<f32> {
        let mut hits = 0;
        threes(name, |t| hits += usize::from(self.some[Self::at(t).0] & Self::at(t).1 != 0));
        let mut share = 0.0;
        if hits as f32 >= LIKE_LEAST * self.threes.len() as f32 {
            let mut its = HashSet::new();
            threes(name, |t| {
                its.insert(t);
            });
            let both = its.intersection(&self.threes).count();
            share = both as f32 / (its.len() + self.threes.len() - both).max(1) as f32;
        }
        (share >= LIKE_LEAST || name.contains(&self.key)).then_some(share)
    }
}

impl Lookup {
    pub fn put(&self, number: u32, page: &Page) {
        self.fill([(number, Entry::new(page))]);
    }
    pub fn fill(&self, pages: impl IntoIterator<Item = (u32, Entry)>) {
        let mut held = self.0.write().unwrap_or_else(PoisonError::into_inner);
        pages.into_iter().for_each(|(number, page)| held.put(number, page));
    }

    pub fn forget(&self, number: u32) {
        self.0.write().unwrap_or_else(PoisonError::into_inner).forget(number);
    }

    pub fn sources(&self) -> BTreeSet<String> {
        self.0.read().unwrap_or_else(PoisonError::into_inner).sources.iter().map(|s| String::from(&**s)).collect()
    }

    /// The first `most` pages in this order. With `prefixes`, only those whose slug begins with one of them.
    pub fn listed(&self, within: &Pages, sort: Sort, prefixes: &[String], after: Option<&After>, most: usize) -> Vec<u32> {
        let held = self.0.read().unwrap_or_else(PoisonError::into_inner);
        let fits = |p: &Of| (prefixes.is_empty() || prefixes.iter().any(|x| p.slug.starts_with(&**x))) && after.is_none_or(|a| a.comes_before(p));
        let mut all: Vec<(&Of, u32)> = within.iter().filter_map(|n| Some((held.of.get(&n)?, n))).filter(|(p, _)| fits(p)).collect();
        let name = |a: &Of, b: &Of| (&a.slug, &a.source).cmp(&(&b.slug, &b.source));
        let order = |(a, _): &(&Of, u32), (b, _): &(&Of, u32)| match sort {
            Sort::Slug => name(a, b),
            Sort::UpdatedAsc => a.changed.cmp(&b.changed).then_with(|| name(a, b)),
            Sort::UpdatedDesc => b.changed.cmp(&a.changed).then_with(|| name(b, a)),
            Sort::CreatedDesc => b.made.cmp(&a.made).then_with(|| name(b, a)),
        };
        if most < all.len() {
            all.select_nth_unstable_by(most, order);
            all.truncate(most);
        }
        all.sort_unstable_by(order);
        all.into_iter().map(|p| p.1).collect()
    }

    pub fn named(&self, key: &str, within: &Pages) -> Pages {
        let held = self.0.read().unwrap_or_else(PoisonError::into_inner);
        let is_named = |p: &u32| held.of.get(p).is_some_and(|of| of.names.iter().any(|n| *n.key == *key));
        held.names.get(&hash(key)).map_or_else(Pages::new, |p| p.within(within)).iter().filter(is_named).collect()
    }

    /// The names with this key, by page, without the pages that are never searched.
    pub fn having(&self, key: &str, within: &Pages) -> Vec<Has> {
        let held = self.0.read().unwrap_or_else(PoisonError::into_inner);
        let pages = held.names.get(&hash(key)).map_or_else(Pages::new, |p| p.within(within)) - &held.never_searched;
        let mut out = Vec::new();
        for page in pages {
            let names = held.of.get(&page).into_iter().flat_map(|of| &of.names).filter(|n| *n.key == *key);
            out.extend(names.map(|n| Has { page, alias: n.alias, spelling: n.spelling }));
        }
        out
    }

    /// The first `most` of these pages, by source, slug and number.
    pub fn first(&self, mut pages: Vec<u32>, most: usize) -> Vec<u32> {
        let held = self.0.read().unwrap_or_else(PoisonError::into_inner);
        pages.sort_by_cached_key(|p| (held.of.get(p).map(|of| (&of.source, &of.slug)), *p));
        pages.truncate(most);
        pages
    }

    /// The `count` pages with the names most like this one, or that have it in them, and how much alike they are. Of those that are as much alike as the
    /// last one, all are here: only a slug can say which is first.
    pub fn like(&self, partial: &str, within: &Pages, count: usize) -> Vec<(u32, f32)> {
        let asked = Partial::new(name_key(partial));
        if asked.key.is_empty() {
            return Vec::new();
        }
        let held = self.0.read().unwrap_or_else(PoisonError::into_inner);
        let best = |page: u32| held.of.get(&page)?.names.iter().filter_map(|name| asked.like(&name.key)).reduce(f32::max);
        let mut all: Vec<(u32, f32)> = within.iter().filter_map(|p| Some((p, best(p)?))).collect();
        all.sort_by(|a, b| b.1.total_cmp(&a.1));
        let last = all.get(count.saturating_sub(1)).map_or(0.0, |a| a.1);
        all.retain(|a| a.1 >= last);
        all
    }

    pub fn words_only(&self, within: &Pages) -> Pages {
        &self.0.read().unwrap_or_else(PoisonError::into_inner).words_only & within
    }

    pub fn never_searched(&self, within: &Pages) -> Pages {
        &self.0.read().unwrap_or_else(PoisonError::into_inner).never_searched & within
    }

    /// Which of these don't say their day, and count by when they were made.
    pub fn by_when_made(&self, within: &Pages) -> Pages {
        let held = self.0.read().unwrap_or_else(PoisonError::into_inner);
        held.made.values().fold(Pages::new(), |all, pages| all | (pages & within))
    }
    /// When such a page was made.
    pub fn when_made(&self, page: u32) -> Option<String> {
        let held = self.0.read().unwrap_or_else(PoisonError::into_inner);
        held.of.get(&page).filter(|of| of.stands_for != UNKNOWN).and_then(|of| u64::try_from(of.stands_for / 1_000_000).ok()).map(date_and_time)
    }

    /// Up to `count` pages by the day they are about, the newest first. After them come those that don't say one, by when they were made, and then those of
    /// which nobody knows that either. Of two alike the later page is first.
    pub fn newest(&self, within: &Pages, count: usize) -> Vec<u32> {
        let held = self.0.read().unwrap_or_else(PoisonError::into_inner);
        let (mut out, mut left) = (Vec::new(), within.clone());
        for pages in held.days.values().rev() {
            if out.len() >= count {
                break;
            }
            let pages = pages & within;
            left -= &pages;
            let mut day: Vec<(&str, u32)> = pages.iter().map(|p| (held.of[&p].day.as_ref().map_or("", |(_, d)| d), p)).collect();
            day.sort_unstable_by(|a, b| b.cmp(a));
            out.extend(day.into_iter().map(|(_, p)| p));
        }
        for pages in held.made.values().rev() {
            if out.len() >= count {
                break;
            }
            let pages = pages & within;
            left -= &pages;
            let mut day: Vec<(i64, u32)> = pages.iter().map(|p| (held.of[&p].stands_for, p)).collect();
            day.sort_unstable_by(|a, b| b.cmp(a));
            out.extend(day.into_iter().map(|(_, p)| p));
        }
        out.extend(left.iter().rev().take(count.saturating_sub(out.len())));
        out.truncate(count);
        out
    }

    /// Pages dated in the span, in the caller's time zone. One that doesn't say its day has the one it was made on.
    pub fn dated(&self, span: &Span, zone: &Zone, within: &Pages) -> Pages {
        let held = self.0.read().unwrap_or_else(PoisonError::into_inner);
        // A moment can fall on the day before or after in another zone.
        let (from, to) = (span.from.map_or(Day(i32::MIN), |d| d.plus(-1)), span.to.map_or(Day(i32::MAX), |d| d.plus(1)));
        let mut out = Pages::new();
        if from > to {
            return out;
        }
        for (day, pages) in held.days.range(from..=to).chain(held.made.range(from..=to)) {
            let pages = pages & within;
            if span.holds(&Span::of(day.plus(-1), day.plus(1))) {
                out |= pages;
                continue;
            }
            let its = |p: &Of| p.day.as_ref().map_or_else(|| zone.day_of(p.stands_for.div_euclid(1_000_000)), |d| zone.day(&d.1));
            let here = |page: &u32| held.of.get(page).and_then(its).is_some_and(|d| span.holds(&Span::of(d, d)));
            out.extend(pages.iter().filter(here));
        }
        out
    }
}

impl Held {
    fn put(&mut self, number: u32, Entry { mut of, hashes, source, words_only, never_searched }: Entry) {
        self.forget(number);
        for name in hashes {
            self.names.entry(name).or_insert(Few::One(number)).insert(number);
        }
        if let Some((day, _)) = &of.day {
            self.days.entry(*day).or_default().insert(number);
        } else if let Some(day) = of.day_made() {
            self.made.entry(day).or_default().insert(number);
        }
        for (set, is_in) in [(&mut self.words_only, words_only), (&mut self.never_searched, never_searched)] {
            if is_in {
                set.insert(number);
            }
        }
        of.source = self.sources.get(&*source).cloned().unwrap_or_else(|| source.into());
        self.sources.insert(of.source.clone());
        self.of.insert(number, of);
    }

    fn forget(&mut self, number: u32) {
        for set in [&mut self.words_only, &mut self.never_searched] {
            set.remove(number);
        }
        let Some(of) = self.of.remove(&number) else { return };
        for name in of.names.iter().map(|n| hash(&n.key)) {
            if self.names.get_mut(&name).is_some_and(|pages| pages.remove(number)) {
                self.names.remove(&name);
            }
        }
        for (days, day) in [(&mut self.days, of.day.as_ref().map(|d| d.0)), (&mut self.made, of.day_made())] {
            if let Some(day) = day
                && let Some(pages) = days.get_mut(&day)
            {
                pages.remove(number);
                if pages.is_empty() {
                    days.remove(&day);
                }
            }
        }
    }
}
