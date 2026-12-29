//! Puts `gbrain-steps` on the real store. `Seen` is what it sees, and it reads only through the `Gate`.

use crate::gate::Gate;
use crate::lookup::{self, Lookup};
use crate::never_searched;
use gbrain_records::rows;
use gbrain_records::store::{Error, Result};
use gbrain_steps::{Name, Page, View, name_key};
use std::cell::RefCell;
use std::collections::HashMap;
use std::io;

/// What may run besides the search itself: `names` also looks for notes that use another name.
pub const STAGES: [&str; 1] = ["names"];

/// Whether other names are searched. A name that isn't a stage is refused, so nobody believes to have turned something on or off.
pub fn names(stages: Option<&[String]>) -> Result<bool> {
    if let Some(name) = stages.unwrap_or_default().iter().find(|n| !STAGES.contains(&n.as_str())) {
        return Err(Error::Refused(format!("no_such_stage: {name}")));
    }
    Ok(stages.is_none_or(|s| !s.is_empty()))
}

pub struct Seen<'a> {
    gate: &'a Gate<'a>,
    lookup: &'a Lookup,
    pages: RefCell<HashMap<u32, Option<rows::Page>>>,
}

impl<'a> Seen<'a> {
    pub fn new(gate: &'a Gate<'a>, lookup: &'a Lookup) -> Self {
        Self { gate, lookup, pages: RefCell::default() }
    }

    pub fn row(&self, page: u32) -> io::Result<Option<rows::Page>> {
        if let Some(row) = self.pages.borrow().get(&page) {
            return Ok(row.clone());
        }
        let row = self.gate.page(page).map_err(into_io)?.filter(|p| !never_searched(p));
        self.pages.borrow_mut().insert(page, row.clone());
        Ok(row)
    }
}

fn into_io(e: Error) -> io::Error {
    match e {
        Error::Io(e) => e,
        Error::Storage(what) | Error::Refused(what) => io::Error::other(what),
    }
}

impl View for Seen<'_> {
    fn page(&self, page: u32) -> io::Result<Option<Page>> {
        Ok(self.row(page)?.map(|p| Page { number: page, aliases: lookup::aliases(&p), source: p.source, slug: p.slug, title: p.title }))
    }

    fn named(&self, key: &str) -> io::Result<Vec<Name>> {
        let mut out = Vec::new();
        for page in self.lookup.named(key, self.gate.within()) {
            let Some(row) = self.row(page)? else { continue };
            for (text, alias) in lookup::names(&row).into_iter().filter(|(n, _)| name_key(n) == key) {
                out.push(Name { page, source: row.source.clone(), slug: row.slug.clone(), text, alias });
            }
        }
        Ok(out)
    }
}
