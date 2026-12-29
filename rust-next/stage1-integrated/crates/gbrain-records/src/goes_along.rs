//! A page of a copied brain goes to another source. Its file goes as that of every page does. What came with it from the other database and isn't in its
//! file is only in this store, so all of it goes along: under the page's number, with its versions, links, entries, takes and facts.

use crate::change::stay_private;
use crate::facts::{fact_of, text_notes};
use crate::load::{OnPage, is_copied};
use crate::rows::{Fact, Link, Page, Source, Take, TimelineEntry, Version};
use crate::store::{Reader, Result, STORE, Tables, Writer, refuse};
use crate::trust::lower;
use serde_json::{Value, json};

/// Where a page is: its source, its name and its file.
#[derive(Clone, Copy)]
pub(crate) struct Place<'a> {
    pub source: &'a str,
    pub slug: &'a str,
    pub path: &'a str,
    /// Its file says so there.
    pub is_private: bool,
    /// The facts its file has.
    pub facts: &'a [(Fact, Option<String>)],
    /// Git didn't take it where it went, so nothing has changed for whoever reads it.
    pub is_back: bool,
}

impl<T: Tables> Reader<T> {
    /// Whether the page, or a fact on it, is from another database.
    pub fn is_from_a_copy(&self, id: u64, page: &Page) -> Result<bool> {
        if is_copied(&page.kept) {
            return Ok(true);
        }
        Ok(self.facts_on(id)?.iter().any(|(_, f)| is_copied(&f.kept)))
    }
    fn facts_on(&self, page: u64) -> Result<Vec<(u64, Fact)>> {
        let mut all = Vec::new();
        for id in self.facts_of(page)? {
            let fact = self.get::<Fact>(id, 0)?.filter(|f| f.page == page);
            all.extend(fact.map(|f| (id, f)));
        }
        Ok(all)
    }
}

impl Writer<'_> {
    /// What was open only because everybody in its source was one person is private from now on, unless the page's file says it.
    pub(crate) fn goes_along(&mut self, id: u64, old: &Page, to: Place, lsn: u64) -> Result<()> {
        let mut facts = Vec::new();
        for (fact, f) in self.r.facts_on(id)? {
            let counts = f.expired_at.is_empty() && f.superseded_by == 0;
            facts.push((fact, counts && !self.r.is_withdrawn(&f)?, f));
        }
        for (_, _, f) in &facts {
            self.stay_withdrawn(f, &self.r.subject_of(f)?, to.source, lsn)?;
        }
        for (f, about) in to.facts {
            let f = Fact {
                source: old.source.clone(),
                ..f.clone()
            };
            let mut whom = self.r.subject_said(&f, about.as_deref())?;
            whom.names.insert(old.slug.clone());
            self.stay_withdrawn(&f, &whom, to.source, lsn)?;
        }
        let whose = self.access.read_by_one(&old.source);
        let closes = !to.is_back && whose.is_some() && whose != self.access.read_by_one(to.source);
        self.leaves_its_names(id, old, true)?;
        self.leaves_facts_about(id)?;
        self.put_saved(id, None)?;
        let mut page = Page {
            source: to.source.into(),
            slug: to.slug.into(),
            path: to.path.into(),
            other_names: Vec::new(),
            opened: 0,
            waits: 0,
            updated_lsn: lsn,
            ..old.clone()
        };
        if to.is_private {
            // So what it says now is no version that everybody reads once it's opened.
            stay_private(&mut page);
        }
        self.take_names(&mut page)?;
        self.save_page(id, None, &page)?;
        for (link, l) in self.r.children::<Link>(id)? {
            let at = self.link_note(id, link, &l, to.source);
            self.note(&at, 0)?;
        }
        if closes {
            for (n, mut v) in self.r.children::<Version>(id)? {
                if !v.frontmatter.is_object() {
                    v.frontmatter = json!({});
                }
                v.frontmatter["visibility"] = Value::from("private");
                self.put(id, n, &v)?;
            }
            self.only_for_the_owner::<Link>(id)?;
            self.only_for_the_owner::<TimelineEntry>(id)?;
            self.only_for_the_owner::<Take>(id)?;
        }
        let cap = self
            .r
            .get::<Source>(STORE, self.r.id_of(&["source", to.source]))?
            .map(|s| s.trust)
            .unwrap_or_default();
        for (fact, counts, old) in facts {
            let mut new = Fact {
                source: to.source.into(),
                on: to.slug.into(),
                updated_lsn: lsn,
                ..old.clone()
            };
            if !cap.is_empty() {
                new.trust = lower(&new.trust, &cap).into();
            }
            if closes && !new.in_file {
                new.visibility = "private".into();
            }
            if counts && !to.is_back && !self.again && self.r.is_withdrawn(&new)? {
                return refuse(format!(
                    "fact_withdrawn: somebody withdrew a fact in {} that {} has",
                    to.source, old.on
                ));
            }
            for k in text_notes(&self.r.names, &old, fact) {
                self.unnote(&k)?;
            }
            self.forgets_subject(fact, &old)?;
            // The page it's about in the new source, if there is one. Otherwise it's still about the one it was about.
            let there = Fact {
                about: 0,
                ..new.clone()
            };
            if old.about != id
                && let Some(about) = self.r.subject_page(&there)?
            {
                self.unnote(&fact_of(old.about, fact))?;
                new.about = about;
            }
            self.fact_is_there(fact, new)?;
        }
        Ok(())
    }
    /// What the page's file doesn't say was open only there. It's as if the other database had shown it to nobody but the owner.
    fn only_for_the_owner<R: OnPage>(&mut self, page: u64) -> Result<()> {
        for (n, mut row) in self.r.children::<R>(page)? {
            if *row.stays() {
                if !row.kept_of().is_object() {
                    *row.kept_of() = json!({});
                }
                row.kept_of()["private"] = true.into();
                self.put(page, n, &row)?;
            }
        }
        Ok(())
    }
}
