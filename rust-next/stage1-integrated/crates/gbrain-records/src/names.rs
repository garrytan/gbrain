//! The names that pages had before or were given. No file says them, and a store that is made again has to know them: a claim can be withdrawn, and a
//! link lead somewhere, by a name that its page no longer has.

use crate::rows::{Fact, OtherName, OtherNames, Page};
use crate::store::{HAS_NAMES, Result, STORE, Writer};

impl Writer<'_> {
    /// What `Reader::other_names` gave, before the first file. A page gets its names once it's there.
    pub fn names_again(&mut self, all: &[OtherNames]) -> Result<()> {
        for n in all {
            let at = self.r.names_at(&n.source, &n.slug);
            let mut row = self.r.get::<OtherNames>(STORE, at)?.unwrap_or_default();
            (row.source, row.slug) = (n.source.clone(), n.slug.clone());
            for name in &n.names {
                if name.slug != n.slug && row.names.iter().all(|o| o.slug != name.slug) {
                    row.names.push(name.clone());
                }
            }
            self.put(STORE, at, &row)?;
        }
        Ok(())
    }
    /// The page `name` is, or will be, the one that is called `other` too.
    pub(crate) fn has_names_of(&mut self, source: &str, name: &str, other: &str) -> Result<()> {
        let of = self.r.names_at(source, other);
        let mut row = self.r.get::<OtherNames>(STORE, of)?.unwrap_or_default();
        row.names.push(OtherName {
            slug: other.into(),
            moved: true,
        });
        (row.source, row.slug) = (source.into(), name.into());
        self.names_again(&[row])
    }
    pub(crate) fn may_open(&mut self, source: &str, name: &str) -> Result<()> {
        self.unnote(&self.r.private_name(source, name))
    }
    /// For a page that is about to be made.
    pub(crate) fn take_names(&mut self, page: &mut Page) -> Result<bool> {
        let at = self.r.names_at(&page.source, &page.slug);
        let Some(row) = self.r.get::<OtherNames>(STORE, at)? else {
            return Ok(false);
        };
        for n in row.names {
            if n.slug != page.slug && page.other_names.iter().all(|o| o.slug != n.slug) {
                page.other_names.push(n);
            }
        }
        self.drop_row::<OtherNames>(STORE, at)
    }
    /// Every file is there. Links and facts that say an earlier name of a page find it now, and what was withdrawn or is private under one is known for
    /// all of them.
    pub(crate) fn names_are_back(&mut self) -> Result<()> {
        for (at, n) in self.r.children::<OtherNames>(STORE)? {
            if let Some(id) = self.r.page_at(&n.source, &n.slug)? {
                let old = self.loaded(id)?;
                let mut new = old.clone();
                self.take_names(&mut new)?;
                self.save_page(id, Some(&old), &new)?;
            } else if self.r.page_meant(&n.source, &n.slug, false)?.is_some() {
                // It was moved, and the commit with that was there already.
                self.drop_row::<OtherNames>(STORE, at)?;
            }
        }
        for id in self.r.under(&[HAS_NAMES])? {
            let page = self.loaded(id)?;
            for n in &page.other_names {
                if self.r.page_meant(&page.source, &n.slug, false)? == Some(id) {
                    let name = self.r.names.name(&page.source, &n.slug);
                    self.named(id, &name, true)?;
                }
            }
            for fact in self.r.facts_of(id)? {
                let Some(f) = self.r.get::<Fact>(fact, 0)? else {
                    continue;
                };
                if self.r.is_withdrawn(&f)? {
                    self.drop_fact(fact)?;
                } else if !f.is_private() && self.r.stays_private(&f, &self.r.subject_of(&f)?)? {
                    let new = Fact {
                        visibility: "private".into(),
                        ..f
                    };
                    self.put(fact, 0, &new)?;
                }
            }
        }
        Ok(())
    }
}
