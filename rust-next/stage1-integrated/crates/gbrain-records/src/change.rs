//! What each change does to pages and to who is in.
//!
//! Every refusal comes before the first write, so a refused change leaves the transaction as it was. The same change on the same state always gives
//! the same rows, so a log can be replayed.

use crate::access::is_id;
use crate::facts::{Made, withdrawn};
use crate::rows::{
    Body, Change, Chunk, Fact, Link, Loading, Origin, OtherName, Page, Row, Settings, Take,
    TimelineEntry, Version,
};
use crate::saved::{self, Saved};
use crate::store::{
    Called, LINK_TO_NAME, MADE_FROM, Moved, NAME, Name, Names, PURGED, Reader, Result, STORE,
    Tables, WITHDRAWN, Writer, brain_name, hex, key, link_key, number, refuse,
};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};

/// What isn't a map would hide that the page is private.
fn has_fields(page: &Page) -> Result<()> {
    if page.frontmatter.is_object() || page.frontmatter.is_null() {
        Ok(())
    } else {
        refuse("frontmatter_not_a_map")
    }
}

/// A text as an import compares it with purged ones: the same with other spaces and line breaks.
fn words(title: &str, truth: &str, timeline: &str) -> Option<String> {
    let all = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
    let (truth, timeline) = (all(truth), all(timeline));
    (!truth.is_empty() || !timeline.is_empty())
        .then(|| format!("{}\n{truth}\n{timeline}", all(title)))
}

/// A save can make a page private and never lifts it.
fn stay_private(new: &mut Page) {
    if !new.is_private() {
        let mut fields = std::mem::take(&mut new.frontmatter);
        if !fields.is_object() {
            fields = json!({});
        }
        fields["visibility"] = "private".into();
        new.frontmatter = fields;
    }
}

/// What an import compares a text with.
pub(crate) fn purged_text(names: &Names, page: &Page, truth: &str, timeline: &str) -> Vec<Vec<u8>> {
    let h = |how, text: &str| key(PURGED, &[&names.hash(&[how, &page.source, text])]);
    let mut out = Vec::new();
    if !page.content_hash.is_empty() {
        out.push(h("content hash", &page.content_hash));
    }
    out.extend(words(&page.title, truth, timeline).map(|w| h("words", &w)));
    out
}

impl<T: Tables> Reader<T> {
    /// The number of a row that the store itself owns.
    pub(crate) fn id_of(&self, parts: &[&str]) -> u64 {
        number(&self.names.hash(parts)[..8])
    }
    /// Whether an import of a page with this hash is refused.
    pub fn is_purged(&self, source: &str, content_hash: &str) -> Result<bool> {
        let hash = self.names.hash(&["content hash", source, content_hash]);
        Ok(self.found(&key(PURGED, &[&hash]))?.is_some())
    }
    /// Whether `load_withdrawn` or a withdrawal here has noted these words for this subject. `*` is everybody.
    pub fn is_noted_withdrawn(&self, source: &str, subject: &str, print: &str) -> Result<bool> {
        let at = withdrawn(&self.names, source, subject, print);
        Ok(self.found(&at)?.is_some())
    }
}

impl Writer<'_> {
    /// Applies one change as number `lsn`, asked for at `at` (seconds since 1970).
    #[allow(clippy::too_many_lines)]
    pub fn apply(&mut self, change: &Change, lsn: u64, at: u64) -> Result<Value> {
        self.saving = true;
        let page_done = |id: u64| Ok(json!({ "page": id, "lsn": lsn }));
        let imported = matches!(change, Change::Import(_));
        match change.plain() {
            Change::PutPage { .. } => self.put_page(change.plain(), imported, lsn),
            Change::Save(s) if !imported => match self.pages.clone() {
                Some(pages) => self.save_files(s, &*pages, lsn, at),
                None => refuse("no_files_here: this brain doesn't follow Git"),
            },
            _ if imported => refuse("not_a_page"),
            Change::Rename { source, from, to } => {
                let (id, old) = self.existing(source, from)?;
                if self.r.page_at(source, to)?.is_some() {
                    return refuse("slug_taken");
                }
                let mut new = Page {
                    slug: to.clone(),
                    updated_lsn: lsn,
                    ..old.clone()
                };
                new.other_names.retain(|n| n.slug != *from && n.slug != *to);
                new.other_names.push(OtherName {
                    slug: from.clone(),
                    moved: true,
                });
                self.save_page(id, Some(&old), &new)?;
                page_done(id)
            }
            Change::SetFields {
                source,
                slug,
                fields,
            } => {
                let (id, old) = self.existing(source, slug)?;
                let mut map = match &old.frontmatter {
                    Value::Object(m) => m.clone(),
                    _ => Map::new(),
                };
                for (k, v) in fields {
                    if v.is_null() {
                        map.remove(k);
                    } else {
                        map.insert(k.clone(), v.clone());
                    }
                }
                let mut new = Page {
                    updated_lsn: lsn,
                    frontmatter: map.into(),
                    ..old.clone()
                };
                if old.is_private() {
                    stay_private(&mut new);
                }
                self.save_page(id, Some(&old), &new)?;
                page_done(id)
            }
            Change::AddAlias {
                source,
                slug,
                alias,
            } => {
                let (id, old) = self.existing(source, slug)?;
                if !self.r.called(source, alias)?.is_empty() {
                    return refuse("slug_taken");
                }
                let mut new = Page {
                    updated_lsn: lsn,
                    ..old.clone()
                };
                new.other_names.push(OtherName {
                    slug: alias.clone(),
                    moved: false,
                });
                self.save_page(id, Some(&old), &new)?;
                page_done(id)
            }
            Change::DeletePage { source, slug, at } => {
                let (id, old) = self.existing(source, slug)?;
                let new = Page {
                    deleted_at: Some(at.clone()),
                    updated_lsn: lsn,
                    ..old.clone()
                };
                self.save_page(id, Some(&old), &new)?;
                page_done(id)
            }
            Change::LiftPrivate { number } => {
                if let Some(old) = self.r.get::<Page>(*number, 0)? {
                    let mut new = Page {
                        updated_lsn: lsn,
                        ..old.clone()
                    };
                    if old.is_private() {
                        new.frontmatter["visibility"] = "world".into();
                    }
                    self.save_page(*number, Some(&old), &new)?;
                } else if let Some(old) = self.r.get::<Fact>(*number, 0)? {
                    let new = Fact {
                        visibility: "world".into(),
                        updated_lsn: lsn,
                        ..old
                    };
                    self.put(*number, 0, &new)?;
                    self.file_waits(new.page, lsn)?;
                } else {
                    return refuse(format!("no_such_page_or_fact: {number}"));
                }
                Ok(json!({ "number": number, "lsn": lsn }))
            }
            Change::RestorePage { page: id } => {
                let old = self.r.get::<Page>(*id, 0)?;
                let Some(old) = old.filter(|p| p.deleted_at.is_some()) else {
                    return refuse("not_deleted");
                };
                if old.words_purged {
                    return refuse("made_from_a_purged_page");
                }
                if self.r.page_at(&old.source, &old.slug)?.is_some() {
                    return refuse("slug_taken");
                }
                let new = Page {
                    deleted_at: None,
                    updated_lsn: lsn,
                    ..old.clone()
                };
                self.save_page(*id, Some(&old), &new)?;
                page_done(*id)
            }
            Change::PurgePage { page } => {
                let deleted = self.purge_page(*page, lsn, at)?;
                Ok(json!({ "purged": page, "deleted": deleted, "lsn": lsn }))
            }
            Change::PutTakes {
                source,
                slug,
                takes,
            } => {
                let (id, page) = self.existing(source, slug)?;
                self.put_takes(id, &page, takes, lsn)?;
                page_done(id)
            }
            Change::PutFact { fact, page, about } => {
                let page = self.now_at(&fact.source, page.as_deref())?;
                let fact = self.as_saved(fact, page, about.as_deref())?;
                let id = self.save_fact(0, &fact, page, about.as_deref(), &[], lsn)?;
                Ok(json!({ "fact": id, "lsn": lsn }))
            }
            Change::ReplaceFact {
                fact,
                page,
                about,
                replaces,
                at,
            } => {
                let page = self.now_at(&fact.source, page.as_deref())?;
                let fact = self.as_saved(fact, page, about.as_deref())?;
                let id = self.save_fact(0, &fact, page, about.as_deref(), replaces, lsn)?;
                for old in replaces {
                    self.end_fact(*old, (id, &fact.valid_from), at, lsn)?;
                }
                Ok(json!({ "fact": id, "lsn": lsn }))
            }
            Change::EndFact { fact, at } => {
                self.believed(*fact)?;
                self.end_fact(*fact, (0, ""), at, lsn)?;
                Ok(json!({ "fact": fact, "lsn": lsn }))
            }
            Change::WithdrawFact {
                source,
                subject,
                text,
            } => {
                let n = self.withdraw_facts(source, subject, text, None, lsn)?;
                Ok(json!({ "facts": n, "lsn": lsn }))
            }
            Change::PurgeFact {
                source,
                subject,
                text,
            } => {
                let n = self.withdraw_facts(source, subject, text, Some(at), lsn)?;
                Ok(json!({ "facts": n, "lsn": lsn }))
            }
            c => {
                self.put_access(c)?;
                Ok(json!({ "lsn": lsn }))
            }
        }
    }

    fn existing(&self, source: &str, slug: &str) -> Result<(u64, Page)> {
        let page = self.r.page_at(source, slug)?;
        let row = page.map_or(Ok(None), |id| self.r.get::<Page>(id, 0))?;
        match (page, row) {
            (Some(id), Some(p)) => Ok((id, p)),
            _ => refuse(format!("no_such_page: {slug}")),
        }
    }
    /// Names a page or fact on lists of purges, in every brain that has it from a backup.
    pub(crate) fn uid(&self, number: u64) -> String {
        let parts = ["uid", &brain_name(self.instance), &number.to_string()];
        hex(&self.r.names.hash(&parts))
    }

    fn put_page(&mut self, change: &Change, imported: bool, lsn: u64) -> Result<Value> {
        let Change::PutPage {
            page: new,
            body,
            chunks,
            links,
            entries,
            expected_revision,
            at,
        } = change
        else {
            return refuse("not_a_page");
        };
        let found = self.r.page_at(&new.source, &new.slug)?;
        let old = found.map_or(Ok(None), |id| self.r.get::<Page>(id, 0))?;
        let revision = old.as_ref().map(|p| p.revision.clone());
        if expected_revision.is_some() && *expected_revision != revision {
            return refuse("revision_conflict");
        }
        if imported {
            for k in purged_text(&self.r.names, new, &body.truth, &body.timeline) {
                if self.r.found(&k)?.is_some() {
                    return refuse("page_purged");
                }
            }
        }
        let new = Page {
            other_names: old.as_ref().map_or(Vec::new(), |o| o.other_names.clone()),
            ..new.clone()
        };
        let (page, new) = self.put_text(found.zip(old), &new, body, chunks, at, lsn)?;
        self.put_links(page, &new, links)?;
        self.put_entries(page, &new, entries)?;
        Ok(
            json!({ "page": page, "revision": new.revision, "private": new.is_private(), "lsn": lsn }),
        )
    }
    /// A page's row, text and chunks. The replaced text becomes a version.
    pub(crate) fn put_text(
        &mut self,
        old: Option<(u64, Page)>,
        new: &Page,
        body: &Body,
        chunks: &[Chunk],
        at: &str,
        lsn: u64,
    ) -> Result<(u64, Page)> {
        has_fields(new)?;
        let (page, old) = match old {
            Some((id, old)) => (id, Some(old)),
            None => (self.next("number")?, None),
        };
        let mut new = Page {
            updated_lsn: lsn,
            deleted_at: None,
            versions: 0,
            words_purged: false,
            uid: self.uid(page),
            ..new.clone()
        };
        let mut text = old.is_none();
        // Saved again after it was deleted, or under a name it had, it's a new page, but no more open than that one.
        let was_private = match &old {
            Some(o) => o.is_private(),
            None => self.r.was_private(&new.source, &new.slug)?,
        };
        if was_private {
            stay_private(&mut new);
        }
        if let Some(o) = &old {
            new.uid.clone_from(&o.uid);
            if new.kept.is_null() {
                new.kept.clone_from(&o.kept);
            }
            new.versions = o.versions + 1;
            let was = self.r.get::<Body>(page, 0)?.unwrap_or_default();
            if was != *body {
                let v = Version {
                    revision: o.revision.clone(),
                    title: o.title.clone(),
                    kind: o.kind.clone(),
                    frontmatter: o.frontmatter.clone(),
                    content_hash: o.content_hash.clone(),
                    at: at.into(),
                    reason: String::new(),
                    truth: was.truth,
                    timeline: was.timeline,
                    private: o.is_private(),
                    kept: Value::Null,
                };
                let n = self.next("row")?;
                self.put(page, n, &v)?;
                text = true;
            }
        }
        if text {
            self.put(page, 0, body)?;
        }
        let had_chunks = self.r.children::<Chunk>(page)?;
        for (i, c) in (0..).zip(chunks) {
            if had_chunks.iter().all(|(n, h)| *n != i || h != c) {
                self.put(page, i, c)?;
                text = true;
            }
        }
        for (n, _) in had_chunks.iter().skip(chunks.len()) {
            self.drop_row::<Chunk>(page, *n)?;
            text = true;
        }
        text |= old.as_ref().is_some_and(|o| o.title != new.title);
        new.text_lsn = match &old {
            Some(o) if !text => o.text_lsn,
            _ => lsn,
        };
        self.save_page(page, old.as_ref(), &new)?;
        Ok((page, new))
    }

    pub(crate) fn put_links(
        &mut self,
        page: u64,
        new: &Page,
        links: &[(String, Link)],
    ) -> Result<()> {
        let plain = |l: &Link| Link {
            origin: 0,
            kept: Value::Null,
            ..l.clone()
        };
        let had = self.r.children::<Link>(page)?;
        let mut wanted = Vec::new();
        for (slug, link) in links {
            let to = match self.r.page_meant(&new.source, slug, false)? {
                // A link to a page that is deleted stays, and is read again once that page is restored.
                None => (self.r.called(&new.source, slug)?.into_iter())
                    .filter(|c| c.1 == Called::Deleted)
                    .find(|c| had.iter().any(|(_, h)| h.to == c.0))
                    .map(|c| c.0),
                to => to,
            };
            wanted.push(Link {
                to: to.unwrap_or(0),
                to_slug: to.map_or(slug.clone(), |_| String::new()),
                origin: 0,
                ..link.clone()
            });
        }
        let (add, had) = compare(had, wanted, plain, |l| &l.kept);
        for (id, l) in had {
            // A save can't name a page in another source, so it doesn't drop a link to one.
            let to = self.r.get::<Page>(l.to, 0)?;
            if to.is_none_or(|p| p.source == new.source) {
                self.drop_link(page, id, &l)?;
            }
        }
        for link in add {
            self.add_link(page, new, link)?;
        }
        Ok(())
    }
    fn add_link(&mut self, page: u64, row: &Page, mut link: Link) -> Result<()> {
        if link.origin == 0 && !link.stated_on.is_empty() {
            let origin = (self.r).page_meant(&row.source, &link.stated_on, true)?;
            link.origin = origin.unwrap_or(0);
        }
        let id = self.next("row")?;
        self.put(page, id, &link)?;
        let made = Made {
            kind: Link::KIND,
            owner: page,
            id,
        };
        if link.origin != 0 {
            self.made_from_page(made, link.origin)?;
        } else if !link.stated_on.is_empty() {
            // That page may come later. Then this goes with it.
            let page = Origin {
                source: row.source.clone(),
                slug: link.stated_on.clone(),
                stays: false,
            };
            self.made_from(made, [&page])?;
        }
        let at = self.link_note(page, id, &link, &row.source);
        self.note(&at, 0)
    }
    /// By which it's found from where it points at.
    fn link_note(&self, page: u64, id: u64, link: &Link, source: &str) -> Vec<u8> {
        if link.to != 0 {
            return link_key(link.to, page, id);
        }
        let name = self.r.names.name(source, &link.to_slug);
        key(
            LINK_TO_NAME,
            &[&name, &page.to_be_bytes(), &id.to_be_bytes()],
        )
    }
    fn drop_link(&mut self, page: u64, id: u64, link: &Link) -> Result<()> {
        self.drop_row::<Link>(page, id)?;
        let source = self.r.saved(page)?.unwrap_or_default().source;
        let at = self.link_note(page, id, link, &source);
        self.unnote(&at)
    }
    pub(crate) fn put_entries(
        &mut self,
        page: u64,
        new: &Page,
        entries: &[TimelineEntry],
    ) -> Result<()> {
        let plain = |e: &TimelineEntry| TimelineEntry {
            event_page: 0,
            kept: Value::Null,
            ..e.clone()
        };
        let had = self.r.children::<TimelineEntry>(page)?;
        let (add, had) = compare(had, entries.to_vec(), plain, |e| &e.kept);
        for (id, _) in had {
            self.drop_row::<TimelineEntry>(page, id)?;
        }
        for mut e in add {
            e.event_page = 0;
            self.add_entry(page, &new.source, &e)?;
        }
        Ok(())
    }
    pub(crate) fn put_takes(
        &mut self,
        page: u64,
        row: &Page,
        takes: &[Take],
        lsn: u64,
    ) -> Result<()> {
        let had = self.r.children::<Take>(page)?;
        let (add, had) = compare(
            had,
            takes.to_vec(),
            |t: &Take| Take {
                kept: Value::Null,
                ..t.clone()
            },
            |t| &t.kept,
        );
        if add.is_empty() && had.is_empty() {
            return Ok(());
        }
        for (id, _) in had {
            self.drop_row::<Take>(page, id)?;
        }
        for t in add {
            self.add_take(page, &t)?;
        }
        self.touch(page, row, lsn)
    }
    /// Something on the page has changed.
    fn touch(&mut self, page: u64, row: &Page, lsn: u64) -> Result<()> {
        let mut row = Page {
            updated_lsn: lsn,
            ..row.clone()
        };
        if self.saving {
            row.waits = lsn;
        }
        self.put(page, 0, &row)
    }

    /// Saves a page's row and its names, and notes what it was made from. A name stands for the page that has it now, so what the row said before is
    /// noted again only with a new text. Nothing takes an earlier one away.
    pub(crate) fn save_page(&mut self, id: u64, old: Option<&Page>, new: &Page) -> Result<()> {
        let names_of = |p: &Page| -> BTreeMap<Name, Called> {
            let how = if p.deleted_at.is_none() {
                Called::Now
            } else {
                Called::Deleted
            };
            let other = p.other_names.iter().map(|o| (&o.slug, Called::Also));
            // Its own name last, in case it was given that one as well.
            let all = other.chain([(&p.slug, how)]);
            all.map(|(n, how)| (self.r.names.name(&p.source, n), how))
                .collect()
        };
        let had = old.map(names_of).unwrap_or_default();
        let has = names_of(new);
        for n in had.keys().filter(|n| !has.contains_key(*n)) {
            self.unnote(&key(NAME, &[n, &id.to_be_bytes()]))?;
        }
        let mut row = new.clone();
        if self.saving {
            row.waits = new.updated_lsn;
        }
        self.put(id, 0, &row)?;
        for (n, how) in has.iter().filter(|(n, how)| had.get(*n) != Some(how)) {
            self.note(&key(NAME, &[n, &id.to_be_bytes()]), *how as u64)?;
            self.named(id, n, *how == Called::Now)?;
        }
        let same_text = old.filter(|o| o.text_lsn == new.text_lsn);
        let from = new.taken_from.iter();
        let from = from.filter(|o| !same_text.is_some_and(|s| s.taken_from.contains(o)));
        self.made_from(Made::page(id), from)?;
        self.put_saved(id, Some(Saved::of(new)))
    }
    fn put_saved(&mut self, id: u64, now: Option<Saved>) -> Result<()> {
        let was = self.r.saved(id)?;
        if was == now {
            return Ok(());
        }
        self.wrote = true;
        match &now {
            Some(s) => self.r.t.access.insert(id, &saved::encode(s)[..])?,
            None => self.r.t.access.remove(id)?,
        };
        self.moved.push(Moved { page: id, was, now });
        Ok(())
    }

    /// No import brings back a text that this page has or had.
    fn note_purged(&mut self, id: u64, page: &Page, lsn: u64) -> Result<()> {
        let body = self.r.get::<Body>(id, 0)?.unwrap_or_default();
        let mut texts = purged_text(&self.r.names, page, &body.truth, &body.timeline);
        for (_, v) in self.r.children::<Version>(id)? {
            let was = Page {
                source: page.source.clone(),
                title: v.title,
                content_hash: v.content_hash,
                ..Page::default()
            };
            texts.extend(purged_text(&self.r.names, &was, &v.truth, &v.timeline));
        }
        texts.iter().try_for_each(|k| self.note(k, lsn))
    }

    /// Removes a page's text, versions, links, entries, takes and facts, and what the brain made from its words elsewhere. Pages it made are deleted for
    /// good, and it gives their numbers.
    pub(crate) fn purge_page(&mut self, id: u64, lsn: u64, at: u64) -> Result<Vec<u64>> {
        let Some(old) = self.r.get::<Page>(id, 0)? else {
            return Ok(Vec::new());
        };
        self.note_purged(id, &old, lsn)?;
        for slug in std::iter::once(&old.slug).chain(old.other_names.iter().map(|o| &o.slug)) {
            let name = self.r.names.name(&old.source, slug);
            self.unnote(&key(NAME, &[&name, &id.to_be_bytes()]))?;
        }
        for (link, l) in self.r.children::<Link>(id)? {
            let at = self.link_note(id, link, &l, &old.source);
            self.unnote(&at)?;
        }
        for (from, link) in self.r.backlinks(id)? {
            if let Some(l) = self.r.get::<Link>(from, link)? {
                self.drop_link(from, link, &l)?;
            }
        }
        self.drop_rows(id)?;
        self.put_saved(id, None)?;
        self.purge_facts_of(id)?;
        let deleted = self.purge_made_from(id, lsn, at)?;
        self.list_purge(&old.uid, at)?;
        Ok(deleted)
    }
    /// A page is purged. Links it stated, and facts, entries and takes that the brain made from its words, go, wherever they are, and so does what it made from those pages it
    /// made from it, however far. The pages may hold what a person wrote as well, so they are only deleted, and can't be restored.
    fn purge_made_from(&mut self, page: u64, lsn: u64, at: u64) -> Result<Vec<u64>> {
        let (mut deleted, mut seen, mut todo) = (Vec::new(), BTreeSet::from([page]), vec![page]);
        while let Some(p) = todo.pop() {
            for k in self.r.keys_under(&key(MADE_FROM, &[&p.to_be_bytes()]))? {
                let made = Made::at_end_of(&k);
                if made.kind == Link::KIND && p != page {
                    // It's hidden with the page that states it, and goes when that one is purged.
                    continue;
                }
                self.unnote(&k)?;
                if made.kind == Fact::KIND {
                    self.drop_fact(made.owner)?;
                    continue;
                }
                let Some(row) = self.r.get::<Page>(made.owner, 0)? else {
                    continue;
                };
                if made.kind == Link::KIND {
                    if let Some(l) = self.r.get::<Link>(made.owner, made.id)? {
                        self.drop_link(made.owner, made.id, &l)?;
                        self.touch(made.owner, &row, lsn)?;
                    }
                } else if made.kind != Page::KIND {
                    let was_there = if made.kind == Take::KIND {
                        self.drop_row::<Take>(made.owner, made.id)?
                    } else {
                        self.drop_row::<TimelineEntry>(made.owner, made.id)?
                    };
                    if was_there {
                        self.touch(made.owner, &row, lsn)?;
                    }
                } else if seen.insert(made.owner) {
                    todo.push(made.owner);
                    if !row.words_purged {
                        deleted.push(made.owner);
                        self.note_purged(made.owner, &row, lsn)?;
                    }
                    let when = row.deleted_at.clone();
                    let new = Page {
                        deleted_at: when.or_else(|| Some(date_and_time(at))),
                        words_purged: true,
                        updated_lsn: lsn,
                        ..row.clone()
                    };
                    self.save_page(made.owner, Some(&row), &new)?;
                }
            }
        }
        Ok(deleted)
    }
    /// Puts a purge on this brain's list, for backups that are restored later.
    pub(crate) fn list_purge(&mut self, uid: &str, at: u64) -> Result<()> {
        let n = self.next("purges")?;
        self.purges.insert(n, (uid, at))?;
        Ok(())
    }

    fn put_access(&mut self, change: &Change) -> Result<()> {
        match change {
            Change::PutMember(m) => {
                if !is_id(&m.id) || !m.groups.iter().all(|g| is_id(g)) {
                    return refuse("invalid_member");
                }
                self.put(STORE, self.r.id_of(&["member", &m.id]), m)?;
            }
            Change::PutSource(x) => self.put(STORE, self.r.id_of(&["source", &x.id]), x)?,
            Change::PutSettings(x) => self.put::<Settings>(STORE, 0, x)?,
            _ => return refuse("unknown_change"),
        }
        self.reread_access()
    }
    /// For an import that chooses the numbers itself: a page's row, without the rest of `PutPage`.
    pub fn load_page(&mut self, id: u64, page: &Page) -> Result<()> {
        has_fields(page)?;
        let new = Page {
            uid: self.uid(id),
            // As far as the store knows, Git doesn't have it.
            waits: page.waits.max(1),
            ..page.clone()
        };
        if id == 0 {
            return refuse("no_number");
        }
        self.number_for(id)?;
        self.save_page(id, None, &new)
    }
    /// For an import: an older text of a page.
    pub fn load_version(&mut self, page: u64, version: &Version) -> Result<()> {
        self.loaded(page)?;
        let id = self.next("row")?;
        self.put(page, id, version)
    }
    /// For an import: puts one more link on a page, without a new version of it.
    pub fn load_link(&mut self, page: u64, link: &Link) -> Result<()> {
        let row = self.loaded(page)?;
        self.add_link(page, &row, link.clone())
    }
    pub fn load_entry(&mut self, page: u64, entry: &TimelineEntry) -> Result<()> {
        let row = self.loaded(page)?;
        self.add_entry(page, &row.source, entry)
    }
    pub fn load_take(&mut self, page: u64, take: &Take) -> Result<()> {
        self.loaded(page)?;
        self.add_take(page, take)
    }
    /// For an import: a fact as it is, mark included. `fact.page` is the number of the page it is on, also a deleted one. If that's 0, `fact.on` is the
    /// name it was said on, or empty. If `fact.about` is 0, `about` is looked up by name. `id` is a number nothing has yet, or 0 for the next one.
    pub fn load_fact(&mut self, id: u64, fact: &Fact, about: Option<&str>) -> Result<u64> {
        let on = if fact.page != 0 {
            let row = self.loaded(fact.page)?;
            if fact.source != row.source {
                return refuse("another_source");
            }
            row.slug
        } else {
            fact.on.clone()
        };
        let page = (!on.is_empty()).then_some((&*on, fact.page));
        self.save_fact(id, fact, page, about, &[], fact.updated_lsn)
    }
    /// The next number for a page or fact, or this one if nothing has it.
    pub(crate) fn number_for(&mut self, id: u64) -> Result<u64> {
        if id == 0 {
            return self.next("number");
        }
        if self.r.get::<Page>(id, 0)?.is_some() || self.r.get::<Fact>(id, 0)?.is_some() {
            return refuse(format!("number_taken: {id}"));
        }
        if id > self.counter("number")? {
            self.count("number", id)?;
        }
        Ok(id)
    }
    /// What `Reader::refused` gave.
    pub fn refuse_again(&mut self, all: &[Vec<u8>]) -> Result<()> {
        let lsn = self.applied()?.max(1);
        for k in all {
            if k.len() != 17 || ![PURGED, WITHDRAWN].contains(&k[0]) {
                return refuse("not_from_refused");
            }
            self.note(k, lsn)?;
        }
        Ok(())
    }
    /// For an import: a page with this text was purged before. No import brings it back.
    pub fn load_purged(&mut self, source: &str, content_hash: &str) -> Result<()> {
        let page = Page {
            source: source.into(),
            content_hash: content_hash.into(),
            ..Page::default()
        };
        for k in purged_text(&self.r.names, &page, "", "") {
            self.note(&k, 1)?;
        }
        Ok(())
    }
    /// For an import: facts whose words have this fingerprint were withdrawn or purged before, for this subject, or for all if it's `*`.
    pub fn load_withdrawn(&mut self, source: &str, subject: &str, fingerprint: &str) -> Result<()> {
        let subject = self.r.subject(source, subject)?;
        for k in self.r.withdrawn(source, &subject, fingerprint) {
            self.note(&k, 1)?;
        }
        Ok(())
    }
    /// For an import that takes several transactions. What it loads can say it's from save 1. While this says how far it is, only `Store::open_loading` opens the brain.
    pub fn loading(&mut self, text: Option<String>) -> Result<()> {
        match text {
            Some(text) => {
                // Rows say which save they are from, and the next save may not have the same number.
                if self.counter("applied")? == 0 {
                    self.count("applied", 1)?;
                }
                self.put(STORE, 0, &Loading { text })
            }
            None => self.drop_row::<Loading>(STORE, 0).map(|_| ()),
        }
    }
    /// A page's text or a chunk of it, as it is.
    pub fn load<R: Row>(&mut self, page: u64, id: u64, row: &R) -> Result<()> {
        self.put(page, id, row)
    }
    /// A name to write a fact on, with the number of the page that is meant, or 0.
    fn now_at<'a>(&self, source: &str, slug: Option<&'a str>) -> Result<Option<(&'a str, u64)>> {
        let Some(slug) = slug else {
            return Ok(None);
        };
        let page = self.r.page_meant(source, slug, false)?;
        Ok(Some((slug, page.unwrap_or(0))))
    }
    pub(crate) fn loaded(&self, page: u64) -> Result<Page> {
        match self.r.get(page, 0)? {
            Some(p) => Ok(p),
            None => refuse(format!("no_such_page: {page}")),
        }
    }
}

/// Seconds since 1970, as the time of a delete is written.
pub fn date_and_time(at: u64) -> String {
    let (days, s) = (at / 86_400, at % 86_400);
    // Counted from 1 March of the year 0, so a leap day is the last of its year.
    let d = days + 719_468;
    let of_era = d % 146_097;
    let year = (of_era - of_era / 1_460 + of_era / 36_524 - of_era / 146_096) / 365;
    let day = of_era - (365 * year + year / 4 - year / 100);
    let m = (5 * day + 2) / 153;
    let (day, month) = (
        day - (153 * m + 2) / 5 + 1,
        if m < 10 { m + 3 } else { m - 9 },
    );
    let year = year + d / 146_097 * 400 + u64::from(month <= 2);
    let (h, min) = (s / 3600, s / 60 % 60);
    format!(
        "{year:04}-{month:02}-{day:02}T{h:02}:{min:02}:{:02}Z",
        s % 60
    )
}

/// Leaves what a save doesn't change. Gives what it adds and what it drops.
#[allow(clippy::type_complexity)]
pub(crate) fn compare<T: Clone + PartialEq>(
    mut had: Vec<(u64, T)>,
    wanted: Vec<T>,
    plain: impl Fn(&T) -> T,
    kept: impl Fn(&T) -> &Value,
) -> (Vec<T>, Vec<(u64, T)>) {
    let mut add = Vec::new();
    for w in wanted {
        match had
            .iter()
            .position(|(_, h)| plain(h) == plain(&w) && (kept(&w).is_null() || kept(&w) == kept(h)))
        {
            Some(i) => drop(had.remove(i)),
            None => add.push(w),
        }
    }
    (add, had)
}
#[cfg(test)]
mod tests {
    #[test]
    fn a_time_is_written_as_the_calendar_has_it() {
        for (at, written) in [
            (0, "1970-01-01T00:00:00Z"),
            (951_782_400, "2000-02-29T00:00:00Z"),
            (1_709_251_199, "2024-02-29T23:59:59Z"),
            (1_735_689_599, "2024-12-31T23:59:59Z"),
            (1_772_323_200, "2026-03-01T00:00:00Z"),
            (4_107_542_400, "2100-03-01T00:00:00Z"),
        ] {
            assert_eq!(super::date_and_time(at), written);
        }
    }
}
