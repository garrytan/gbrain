//! Which pages have a name, and which are about a day. Held in memory and built from the store at every start, so it can't disagree with it
//! for long: whoever reads it looks at the page itself before using what it says. It holds every page, so nothing here may go to a caller
//! before `Gate::within` has cut it down.

use gbrain_records::rows::Page;
use gbrain_search::Pages;
use gbrain_steps::day::{Day, Span, Zone};
use gbrain_steps::name_key;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{PoisonError, RwLock};

#[derive(Default)]
pub struct Lookup(RwLock<Held>);

#[derive(Default)]
struct Held {
    names: HashMap<String, Pages>,
    days: BTreeMap<Day, Pages>,
    /// Pages that are never to be embedded.
    words_only: Pages,
    /// Every source that has had a page.
    sources: BTreeSet<String>,
    never_searched: Pages,
    /// Each page's names, and its day with the date as written.
    of: HashMap<u32, (Vec<String>, Option<Dated>)>,
}

type Dated = (Day, String);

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

/// The day a page says it is about. The day it was saved isn't one.
pub fn date(page: &Page) -> Option<&str> {
    let field = |name| page.frontmatter.get(name).and_then(Value::as_str).filter(|d| Day::parse(d).is_some());
    let ending = page.slug.rsplit('/').next().unwrap_or_default();
    ["event_date", "date", "published"].into_iter().find_map(field).or_else(|| ending.get(..10).filter(|d| Day::parse(ending).is_some() && d.len() == 10))
}

impl Lookup {
    pub fn put(&self, number: u32, page: &Page) {
        let mut keys: Vec<String> = names(page).iter().map(|(n, _)| name_key(n)).filter(|k| !k.is_empty()).collect();
        keys.sort_unstable();
        keys.dedup();
        let day = date(page).and_then(|d| Some((Day::parse(d)?, d.to_owned())));
        let mut held = self.0.write().unwrap_or_else(PoisonError::into_inner);
        held.forget(number);
        for key in &keys {
            held.names.entry(key.clone()).or_default().insert(number);
        }
        if let Some((day, _)) = &day {
            held.days.entry(*day).or_default().insert(number);
        }
        if never_embedded(page) {
            held.words_only.insert(number);
        }
        if !held.sources.contains(&page.source) {
            held.sources.insert(page.source.clone());
        }
        if crate::never_searched(page) {
            held.never_searched.insert(number);
        }
        held.of.insert(number, (keys, day));
    }

    pub fn forget(&self, number: u32) {
        self.0.write().unwrap_or_else(PoisonError::into_inner).forget(number);
    }

    pub fn sources(&self) -> BTreeSet<String> {
        self.0.read().unwrap_or_else(PoisonError::into_inner).sources.clone()
    }

    pub fn named(&self, key: &str, within: &Pages) -> Pages {
        self.0.read().unwrap_or_else(PoisonError::into_inner).names.get(key).map_or_else(Pages::new, |p| p & within)
    }

    pub fn words_only(&self, within: &Pages) -> Pages {
        &self.0.read().unwrap_or_else(PoisonError::into_inner).words_only & within
    }

    pub fn never_searched(&self, within: &Pages) -> Pages {
        &self.0.read().unwrap_or_else(PoisonError::into_inner).never_searched & within
    }

    /// Up to `count` pages by the day they are about, the newest first. Those without a date come last, and of two alike the later page is first.
    pub fn newest(&self, within: &Pages, count: usize) -> Vec<u32> {
        let held = self.0.read().unwrap_or_else(PoisonError::into_inner);
        let (mut out, mut left) = (Vec::new(), within.clone());
        for pages in held.days.values().rev() {
            if out.len() >= count {
                break;
            }
            let pages = pages & within;
            left -= &pages;
            let mut day: Vec<(&str, u32)> = pages.iter().map(|p| (held.of[&p].1.as_ref().map_or("", |(_, d)| d), p)).collect();
            day.sort_unstable_by(|a, b| b.cmp(a));
            out.extend(day.into_iter().map(|(_, p)| p));
        }
        out.extend(left.iter().rev().take(count.saturating_sub(out.len())));
        out.truncate(count);
        out
    }

    /// Pages dated in the span, in the caller's time zone.
    pub fn dated(&self, span: &Span, zone: &Zone, within: &Pages) -> Pages {
        let held = self.0.read().unwrap_or_else(PoisonError::into_inner);
        // A moment can fall on the day before or after in another zone.
        let (from, to) = (span.from.map_or(Day(i32::MIN), |d| d.plus(-1)), span.to.map_or(Day(i32::MAX), |d| d.plus(1)));
        let mut out = Pages::new();
        if from > to {
            return out;
        }
        for (day, pages) in held.days.range(from..=to) {
            let pages = pages & within;
            if span.holds(&Span::of(day.plus(-1), day.plus(1))) {
                out |= pages;
                continue;
            }
            let here = |page: &u32| held.of.get(page).and_then(|(_, d)| zone.day(&d.as_ref()?.1)).is_some_and(|d| span.holds(&Span::of(d, d)));
            out.extend(pages.iter().filter(here));
        }
        out
    }
}

impl Held {
    fn forget(&mut self, number: u32) {
        for set in [&mut self.words_only, &mut self.never_searched] {
            set.remove(number);
        }
        let Some((keys, day)) = self.of.remove(&number) else { return };
        for key in keys {
            if let Some(pages) = self.names.get_mut(&key) {
                pages.remove(number);
                if pages.is_empty() {
                    self.names.remove(&key);
                }
            }
        }
        if let Some((day, _)) = day
            && let Some(pages) = self.days.get_mut(&day)
        {
            pages.remove(number);
            if pages.is_empty() {
                self.days.remove(&day);
            }
        }
    }
}
