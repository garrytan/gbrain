//! The names that pages had before or were given. No file says them, and a store that is made again has to know them: a claim can be withdrawn, and a
//! link lead somewhere, by a name that its page no longer has.

use crate::facts::Subject;
use crate::files::{Pages, Went};
use crate::rows::{Body, Fact, OtherName, OtherNames, Page, PrivateTexts, Saving};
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
    /// The page `name` is, or will be, the one that is called `other` too, and all that this one was called.
    pub(crate) fn has_names_of(&mut self, source: &str, name: &str, other: &str) -> Result<()> {
        let of = self.r.names_at(source, other);
        let mut row = self.r.get::<OtherNames>(STORE, of)?.unwrap_or_default();
        if let Some(p) = self.r.page_meant(source, other, true)?
            && let Some(p) = self.r.get::<Page>(p, 0)?
        {
            row.names.extend(p.other_names);
        }
        row.names.push(OtherName {
            slug: other.into(),
            moved: true,
        });
        (row.source, row.slug) = (source.into(), name.into());
        self.names_again(&[row])
    }
    /// See `Reader::withdrawn_from_nobody`.
    pub(crate) fn were_called(
        &mut self,
        source: &str,
        all: &[(String, String)],
        lsn: u64,
    ) -> Result<()> {
        for (now, was) in all {
            self.has_names_of(source, now, was)?;
        }
        self.names_are_back(lsn)?;
        self.only_here()
    }
    /// The text of one page is in the file of another now, or will be, whatever else becomes of the two. What is private or withdrawn there is so here
    /// as well.
    pub(crate) fn text_went(&mut self, source: &str, all: &[Went], lsn: u64) -> Result<()> {
        for w in all {
            // Its own file may have said so until now.
            let page = self.r.page_meant(source, &w.from, true)?;
            for fact in page.map_or(Ok(Vec::new()), |p| self.r.facts_of(p))? {
                let f = self.r.get::<Fact>(fact, 0)?;
                if let Some(f) = f.filter(|f| f.is_private() && Some(f.page) == page) {
                    let subject = self.r.subject_of(&f)?;
                    self.keep_private(source, &subject, &f.text, lsn)?;
                }
            }
            let subject = self.r.subject(source, &w.from)?;
            for claim in &w.private {
                self.keep_private(source, &subject, claim, lsn)?;
            }
            self.has_names_of(source, &w.to, &w.from)?;
            if let Some(id) = self.r.page_at(source, &w.to)? {
                let old = self.loaded(id)?;
                let mut new = old.clone();
                self.take_names(&mut new)?;
                self.save_page(id, Some(&old), &new)?;
                self.knows_its_names(id, lsn)?;
            }
        }
        self.only_here()
    }
    fn keep_private(&mut self, source: &str, about: &Subject, text: &str, lsn: u64) -> Result<()> {
        for k in self.r.private_words(source, about, text) {
            self.note_once(&k, lsn)?;
        }
        Ok(())
    }
    pub(crate) fn may_open(&mut self, source: &str, name: &str) -> Result<()> {
        self.unnote(&self.r.private_name(source, name))
    }
    /// Git's files say what the save that opened these pages said.
    pub(crate) fn opens_again(
        &mut self,
        s: &Saving,
        pages: &dyn Pages,
        opened: &[PrivateTexts],
    ) -> Result<()> {
        // Otherwise the page is in another source, and its name stays as it was.
        let source = &s.source;
        for path in s.opens.iter().filter(|_| s.after.is_empty()) {
            let Some(name) = &pages.slug(path) else {
                continue;
            };
            let page = self.r.page_at(source, name)?;
            // Without what Git's files have added since.
            let was = opened
                .iter()
                .find(|t| (&t.source, &t.slug) == (source, name));
            self.private_texts_again(was.as_slice())?;
            // Somebody can have put back what is still private.
            if let Some(id) = page {
                let (row, body) = (self.loaded(id)?, self.r.get::<Body>(id, 0)?);
                let body = body.unwrap_or_default();
                if self.r.is_private_text(source, name, &row, &body)? {
                    self.said_in_private(source, name, &row, &body)?;
                    continue;
                }
            }
            // Git's file can say by now that it's private again.
            if page.is_some() && !self.stays_no_more(source, path)? {
                if let Some(id) = page {
                    let (row, body) = (self.loaded(id)?, self.r.get::<Body>(id, 0)?);
                    if row.is_private() {
                        self.said_in_private(source, name, &row, &body.unwrap_or_default())?;
                    }
                }
                continue;
            }
            let row = page.map_or(Ok(None), |p| self.r.get::<Page>(p, 0))?;
            if self.access.is_closed(source, name) {
                continue;
            }
            if let (Some(id), Some(old)) = (page, row.filter(Page::is_private)) {
                let mut new = old.clone();
                new.frontmatter["visibility"] = "world".into();
                self.save_page(id, Some(&old), &new)?;
                self.hide_kept(id, old.text_lsn)?;
            }
            self.may_open(source, name)?;
        }
        Ok(())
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
    pub(crate) fn names_are_back(&mut self, lsn: u64) -> Result<()> {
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
            self.knows_its_names(id, lsn)?;
        }
        Ok(())
    }
    fn knows_its_names(&mut self, id: u64, lsn: u64) -> Result<()> {
        let page = self.loaded(id)?;
        if page.is_private() {
            // As if it had got its names just now.
            let old = Page {
                other_names: Vec::new(),
                ..page.clone()
            };
            self.save_page(id, Some(&old), &page)?;
        }
        for n in &page.other_names {
            if self.r.page_meant(&page.source, &n.slug, false)? == Some(id) {
                let name = self.r.names.name(&page.source, &n.slug);
                self.named(id, &name, true)?;
            }
        }
        let mut hides = false;
        for fact in self.r.facts_of(id)? {
            let Some(f) = self.r.get::<Fact>(fact, 0)? else {
                continue;
            };
            if self.r.is_withdrawn(&f)? {
                self.drop_fact(fact)?;
            } else if !f.is_private() && self.r.stays_private(&f, &self.r.subject_of(&f)?)? {
                let new = Fact {
                    visibility: "private".into(),
                    updated_lsn: lsn,
                    ..f
                };
                hides |= new.page == id;
                self.put(fact, 0, &new)?;
            }
        }
        if hides {
            self.hide_kept(id, lsn)?;
        }
        Ok(())
    }
}
