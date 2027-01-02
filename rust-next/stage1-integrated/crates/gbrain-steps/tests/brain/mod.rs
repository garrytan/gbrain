//! A brain in memory, for tests of the logic. It says nothing about the real store or indexes.

use gbrain_steps::names::spelling;
use gbrain_steps::{Has, Name, Page, View, name_key};
use std::collections::{BTreeMap, BTreeSet};
use std::io;

#[derive(Default)]
pub struct Brain(BTreeMap<u32, Stored>);

struct Stored {
    page: Page,
    /// None: everyone. Otherwise only these.
    readers: Option<BTreeSet<String>>,
}

impl Brain {
    pub fn page(&mut self, slug: &str, title: &str) -> u32 {
        let number = self.0.len() as u32 + 1;
        let page = Page { number, source: "default".into(), slug: slug.into(), title: title.into(), aliases: vec![] };
        self.0.insert(number, Stored { page, readers: None });
        number
    }

    pub fn alias(&mut self, page: u32, alias: &str) {
        self.0.get_mut(&page).unwrap().page.aliases.push(alias.into());
    }

    pub fn only(&mut self, page: u32, readers: &[&str]) {
        self.0.get_mut(&page).unwrap().readers = Some(readers.iter().map(|r| (*r).to_owned()).collect());
    }

    pub fn seen_by<'a>(&'a self, caller: &'a str) -> Seen<'a> {
        Seen { brain: self, caller }
    }
}

/// The brain as one caller sees it.
pub struct Seen<'a> {
    brain: &'a Brain,
    caller: &'a str,
}

impl Seen<'_> {
    fn stored(&self, page: u32) -> Option<&Stored> {
        self.brain.0.get(&page).filter(|s| s.readers.as_ref().is_none_or(|r| r.contains(self.caller)))
    }
}

impl View for Seen<'_> {
    fn page(&self, page: u32) -> io::Result<Option<Page>> {
        Ok(self.stored(page).map(|s| s.page.clone()))
    }

    fn having(&self, key: &str) -> io::Result<Vec<Has>> {
        let mut out = Vec::new();
        for page in self.brain.0.keys() {
            out.extend(self.named(key, *page)?.iter().map(|n| Has { page: *page, alias: n.alias, spelling: spelling(&n.text) }));
        }
        Ok(out)
    }

    fn named(&self, key: &str, page: u32) -> io::Result<Vec<Name>> {
        let Some(Stored { page, .. }) = self.stored(page) else { return Ok(vec![]) };
        let ending = page.slug.rsplit('/').next().unwrap_or_default();
        let own = [&page.title, &page.slug, ending].map(|t| (t.to_owned(), false));
        let all = own.into_iter().chain(page.aliases.iter().map(|a| (a.clone(), true)));
        let name = |(text, alias)| Name { page: page.number, source: page.source.clone(), slug: page.slug.clone(), text, alias };
        Ok(all.filter(|(text, _)| name_key(text) == key).map(name).collect())
    }

    fn first(&self, mut pages: Vec<u32>, most: usize) -> io::Result<Vec<u32>> {
        pages.sort_by_key(|p| self.stored(*p).map(|s| (&s.page.source, &s.page.slug)));
        pages.truncate(most);
        Ok(pages)
    }
}
