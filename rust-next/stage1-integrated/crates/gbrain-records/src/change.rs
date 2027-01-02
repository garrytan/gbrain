//! What each change does to pages and to who is in.
//!
//! Every refusal comes before the first write, so a refused change leaves the transaction as it was. The same change on the same state always gives
//! the same rows, so a log can be replayed.

use crate::access::is_id;
use crate::facts::{Made, exactly, sha256, withdrawn};
use crate::load::{is_copied, with_copied};
use crate::rows::{
    Body, Change, Chunk, Fact, Link, Loading, Origin, OtherName, Page, Row, Settings, Source, Take,
    TimelineEntry, Version,
};
use crate::saved::{self, Saved};
use crate::store::{
    Called, HAS_NAMES, KEPT_PRIVATE, LINK_TO_NAME, MADE_FROM, Moved, NAME, Name, Names, PURGED,
    Reader, Result, STORE, Tables, WITHDRAWN, Writer, key, link_key, number, refuse, small,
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
pub(crate) fn stay_private(new: &mut Page) {
    if !new.is_private() {
        let mut fields = std::mem::take(&mut new.frontmatter);
        if !fields.is_object() {
            fields = json!({});
        }
        fields["visibility"] = "private".into();
        new.frontmatter = fields;
    }
}

/// What an import or a file is compared with: its text under each name of the page. Another page may say the same.
pub(crate) fn purged_text(names: &Names, page: &Page, truth: &str, timeline: &str) -> Vec<Vec<u8>> {
    let words = words(&page.title, truth, timeline);
    let mut out = Vec::new();
    for slug in names_of(page) {
        let h = |how, text: &str| key(PURGED, &[&names.hash(&[how, &page.source, slug, text])]);
        if !page.content_hash.is_empty() {
            out.push(h("content hash", &page.content_hash));
        }
        out.extend(words.as_ref().map(|w| h("words", w)));
    }
    out
}
/// A text that was purged in the database the brain comes from, which doesn't say from which page.
pub(crate) fn purged_there(names: &Names, source: &str, content_hash: &str) -> Vec<u8> {
    let hash = names.hash(&["content hash", source, content_hash]);
    key(PURGED, &[&hash])
}
/// The mail thread, contact or event that a service made this page for, as the other engines note it when they purge one (`purgedItemMarks`). Its text is
/// another one with its next message. A page of somebody's own that only names the item isn't its page. `was`: the headers it had before, the newest first,
/// for a page that an agent saved without its own.
fn items_of<'a>(page: &'a Page, was: impl Iterator<Item = &'a Value>) -> Vec<String> {
    let end = page.slug.rsplit('-').next().unwrap_or_default();
    let mark = |key: &str, id: &str| format!("item:{}", sha256(&json!({ key: id }).to_string()));
    let of = |key: &str| {
        let id = page.frontmatter.get(key)?.as_str()?;
        let is_its = (8..=10).contains(&end.len()) && sha256(id).starts_with(end) || key == "google_contact_id" && page.kind == "person";
        is_its.then(|| mark(key, id))
    };
    let collected = std::iter::once(&page.frontmatter).chain(was).find_map(collector_item);
    (["google_contact_id", "event_id", "thread_id"].into_iter().filter_map(of))
        .chain(collected.map(|id| mark("collector_item", id)))
        .collect()
}
/// The item that a collector made the page for, if its header says so.
fn collector_item(frontmatter: &Value) -> Option<&str> {
    let by_connector = frontmatter["ingested_via"].as_str()?.starts_with("connector:");
    frontmatter["collector_item"].as_str().filter(|_| by_connector)
}
pub(crate) fn names_of(page: &Page) -> impl Iterator<Item = &String> {
    std::iter::once(&page.slug).chain(page.other_names.iter().map(|n| &n.slug))
}

impl<T: Tables> Reader<T> {
    /// The number of a row that the store itself owns.
    pub(crate) fn id_of(&self, parts: &[&str]) -> u64 {
        number(&self.names.hash(parts)[..8])
    }
    /// Whether an import of a page with this hash is refused.
    pub fn is_purged(&self, source: &str, content_hash: &str) -> Result<bool> {
        let at = purged_there(&self.names, source, content_hash);
        Ok(self.found(&at)?.is_some())
    }
    /// The notes that keep this text from coming back as this page.
    pub(crate) fn purged_as(&self, page: &Page, body: &Body) -> Result<Vec<Vec<u8>>> {
        let mut all = purged_text(&self.names, page, &body.truth, &body.timeline);
        if !page.content_hash.is_empty() {
            all.push(purged_there(&self.names, &page.source, &page.content_hash));
        }
        let mut out = Vec::new();
        for k in all {
            if self.found(&k)?.is_some() {
                out.push(k);
            }
        }
        Ok(out)
    }
    /// What a purge would note of the text that the page of this name has, unless it's `except`. Of a page made from another one, the other can have that
    /// one's first name and text. `also_deleted`: the same of those that had the name when they were deleted, since they can still be restored.
    pub fn said_by_others(
        &self,
        source: &str,
        slug: &str,
        except: u64,
        also_deleted: bool,
    ) -> Result<Vec<Vec<u8>>> {
        let mut out = Vec::new();
        for (id, how) in self.called(source, slug)? {
            if id != except && (how == Called::Now || also_deleted && how == Called::Deleted) {
                let page = self.get::<Page>(id, 0)?.unwrap_or_default();
                let body = self.get::<Body>(id, 0)?.unwrap_or_default();
                let said = purged_text(&self.names, &page, &body.truth, &body.timeline);
                out.extend(said);
            }
        }
        Ok(out)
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
                    let subject = self.r.subject_of(&old)?;
                    for k in self.r.private_words(&old.source, &subject, &old.text) {
                        self.unnote(&k)?;
                    }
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
                let fact = self.as_saved(fact, page, about.as_deref(), &|_, _| true)?;
                let id = self.save_fact(&fact, page, about.as_deref(), &[], lsn)?;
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
                let fact = self.as_saved(fact, page, about.as_deref(), &|_, _| true)?;
                let id = self.save_fact(&fact, page, about.as_deref(), replaces, lsn)?;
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
            }
            | Change::PurgeFact {
                source,
                subject,
                text,
            } => {
                let n = self.withdraw_facts(source, subject, text, lsn)?;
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
        if imported && !self.r.purged_as(new, body)?.is_empty() {
            return refuse("page_purged");
        }
        let new = Page {
            other_names: old.as_ref().map_or(Vec::new(), |o| o.other_names.clone()),
            ..new.clone()
        };
        let there = match found {
            Some(id) => (id, old),
            None => (self.next("number")?, None),
        };
        let (page, new) = self.put_text(there, &new, body, chunks, at, lsn)?;
        self.put_links(page, &new, links)?;
        self.put_entries(page, &new, entries)?;
        Ok(
            json!({ "page": page, "revision": new.revision, "private": new.is_private(), "lsn": lsn }),
        )
    }
    /// A page's row, text and chunks. The replaced text becomes a version. `old` is `None` for a new page.
    pub(crate) fn put_text(
        &mut self,
        (page, old): (u64, Option<Page>),
        new: &Page,
        body: &Body,
        chunks: &[Chunk],
        at: &str,
        lsn: u64,
    ) -> Result<(u64, Page)> {
        has_fields(new)?;
        let mut new = Page {
            updated_lsn: lsn,
            deleted_at: None,
            versions: 0,
            words_purged: false,
            ..new.clone()
        };
        times(&mut new, old.as_ref(), at);
        let mut text = old.is_none();
        // What a private page of this name has said is private, also on a page that is open or new.
        let is_named = (old.as_ref()).is_some_and(|o| o.slug == new.slug && o.deleted_at.is_none());
        if old.as_ref().is_some_and(Page::is_private)
            || !new.is_private() && (self.r).was_private_text(&new.source, &new.slug, &new, body)?
        {
            stay_private(&mut new);
        }
        if !is_named {
            self.take_names(&mut new)?;
        }
        if let Some(o) = &old {
            if new.kept.is_null() {
                new.kept.clone_from(&o.kept);
            }
            new.versions = o.versions + 1;
            if self.saving {
                new.opened = o.opened;
            }
            let was = self.r.get::<Body>(page, 0)?.unwrap_or_default();
            text = was != *body;
            // On an open page the time is for all who read it, so a line that they don't see doesn't move it.
            let is_open = !o.is_private() && !new.is_private();
            let shown = |b: &Body| b.open.clone().filter(|_| is_open).unwrap_or_else(|| (b.truth.clone(), b.timeline.clone()));
            // A file can call open what is private here, and that isn't shown either.
            let private = if is_open { self.r.private_on(page)? } else { Default::default() };
            let now = if private.is_empty() || self.pages.is_none() {
                shown(body)
            } else {
                self.still_open(&new, body, &|c| private.contains(&exactly(c))).open
            };
            let says = |p: &Page| (p.title.clone(), p.kind.clone(), p.frontmatter.clone(), p.slug.clone());
            if shown(&was) == now && says(o) == says(&new) {
                new.updated_at.clone_from(&o.updated_at);
            }
            if !o.is_private() && new.is_private() {
                for slug in names_of(o) {
                    self.said_in_private(&o.source, slug, o, &was)?;
                }
                self.only_here()?;
            }
            // Without the item in its header, only a version still says whose page it is, and that it was deleted since.
            let is_another = o.deleted_at.is_some() && (&o.title, &o.frontmatter) != (&new.title, &new.frontmatter);
            if !was.says(body) || is_another || collector_item(&o.frontmatter) != collector_item(&new.frontmatter) {
                let v = Version {
                    revision: o.revision.clone(),
                    title: o.title.clone(),
                    kind: o.kind.clone(),
                    frontmatter: o.frontmatter.clone(),
                    content_hash: o.content_hash.clone(),
                    at: at.into(),
                    reason: if o.deleted_at.is_some() { crate::rows::DELETED.into() } else { String::new() },
                    truth: was.truth,
                    timeline: was.timeline,
                    open: was.open,
                    kept: Value::Null,
                };
                let n = self.next("row")?;
                self.put(page, n, &v)?;
            }
        }
        if text {
            self.put(page, 0, body)?;
        }
        text |= self.put_chunks(page, chunks)?;
        text |= old.as_ref().is_some_and(|o| o.title != new.title);
        new.text_lsn = match &old {
            Some(o) if !text => o.text_lsn,
            _ => lsn,
        };
        self.save_page(page, old.as_ref(), &new)?;
        Ok((page, new))
    }

    /// Whether they are others than before.
    pub(crate) fn put_chunks(&mut self, page: u64, chunks: &[Chunk]) -> Result<bool> {
        let (had, mut other) = (self.r.children::<Chunk>(page)?, false);
        for (i, c) in (0..).zip(chunks) {
            if had.iter().all(|(n, h)| *n != i || h != c) {
                self.put(page, i, c)?;
                other = true;
            }
        }
        for (n, _) in had.iter().skip(chunks.len()) {
            self.drop_row::<Chunk>(page, *n)?;
            other = true;
        }
        Ok(other)
    }
    /// A copied page that came from another source has links to pages there. The same name in its text still means those.
    fn links_elsewhere(
        &self,
        had: &[(u64, Link)],
        source: &str,
        slug: &str,
    ) -> Result<Option<u64>> {
        for (_, l) in had.iter().filter(|(_, l)| l.to != 0 && is_copied(&l.kept)) {
            let to = self.r.get::<Page>(l.to, 0)?;
            if to.is_some_and(|p| p.source != source && names_of(&p).any(|n| n == slug)) {
                return Ok(Some(l.to));
            }
        }
        Ok(None)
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
        let mut wanted: Vec<Link> = Vec::new();
        for (slug, link) in links {
            let to = match self.links_elsewhere(&had, &new.source, slug)? {
                None => self.r.page_meant(&new.source, slug, false)?,
                to => to,
            };
            let to = match to {
                // A link that is there stays, also to a page that is deleted, or else to one that had this name before.
                None => (self.r.called(&new.source, slug)?.into_iter())
                    .filter(|c| had.iter().any(|(_, h)| h.to == c.0))
                    .max_by_key(|c| c.1 == Called::Deleted)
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
        let (had, wanted) = with_copied(had, wanted)?;
        let (add, had) = compare(had, wanted, plain, |l| &l.kept);
        for (id, l) in had {
            self.drop_link(page, id, &l)?;
        }
        for link in add {
            self.add_link(page, new, link)?;
        }
        Ok(())
    }
    fn add_link(&mut self, page: u64, row: &Page, mut link: Link) -> Result<()> {
        if !link.stated_on.is_empty() {
            let origin = (self.r).page_meant(&row.source, &link.stated_on, true)?;
            link.origin = origin.unwrap_or(0);
        }
        let id = self.next("row")?;
        self.put(page, id, &link)?;
        self.link_is_there(page, id, &link, &row.source)
    }
    /// Notes by what it's found, and what it was made from.
    pub(crate) fn link_is_there(
        &mut self,
        page: u64,
        id: u64,
        link: &Link,
        source: &str,
    ) -> Result<()> {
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
                source: source.into(),
                slug: link.stated_on.clone(),
                stays: false,
            };
            self.made_from(made, [&page])?;
        }
        let at = self.link_note(page, id, link, source);
        self.note(&at, 0)
    }
    /// By which it's found from where it points at.
    pub(crate) fn link_note(&self, page: u64, id: u64, link: &Link, source: &str) -> Vec<u8> {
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
        let (had, wanted) = with_copied(had, entries.to_vec())?;
        let (add, had) = compare(had, wanted, plain, |e| &e.kept);
        for (id, _) in had {
            self.drop_row::<TimelineEntry>(page, id)?;
        }
        for e in add {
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
        let (had, wanted) = with_copied(had, takes.to_vec())?;
        let (add, had) = compare(
            had,
            wanted,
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
        let how_named = |p: &Page| -> BTreeMap<Name, Called> {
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
        let had = old.map(how_named).unwrap_or_default();
        let has = how_named(new);
        for n in had.keys().filter(|n| !has.contains_key(*n)) {
            self.unnote(&key(NAME, &[n, &id.to_be_bytes()]))?;
        }
        let mut row = new.clone();
        if self.saving {
            row.waits = new.updated_lsn;
        }
        self.put(id, 0, &row)?;
        self.changed.insert(small(id));
        if new.is_private() {
            // For a new page, `names_are_back` looks at the others once all pages are there.
            let all = if old.is_some() { usize::MAX } else { 1 };
            let was = old.filter(|o| o.is_private() && had.keys().eq(has.keys()));
            let is_new = new.deleted_at.is_none() && was.is_none_or(|o| o.text_lsn != new.text_lsn);
            for slug in names_of(new).take(all) {
                // Another page has it by now, and that one is as open as it is.
                let has = self.r.page_at(&new.source, slug)?.filter(|p| *p != id);
                if has
                    .map_or(Ok(None), |p| self.r.get::<Page>(p, 0))?
                    .is_some_and(|p| !p.is_private())
                {
                    continue;
                }
                let at = self.r.private_name(&new.source, slug);
                self.note_once(&at, new.updated_lsn.max(1))?;
                if is_new {
                    if let Some(o) = old.filter(|o| o.is_private() && o.slug != *slug) {
                        self.private_texts_go((&o.source, &o.slug), (&new.source, slug))?;
                    }
                    let body = self.r.get::<Body>(id, 0)?.unwrap_or_default();
                    self.said_in_private(&new.source, slug, new, &body)?;
                }
            }
            // One made again can have had all of its names before it's called this.
            if is_new || new.deleted_at.is_none() && old.is_some_and(|o| o.slug != new.slug) {
                self.has_come(&new.source, &new.slug)?;
            }
        } else if let Some(old) = old.filter(|o| o.is_private()) {
            // Whoever owns it has opened it.
            let body = self.r.get::<Body>(id, 0)?.unwrap_or_default();
            for slug in names_of(old).chain(names_of(new)) {
                self.not_private(&new.source, slug, id)?;
                self.opened_text(&new.source, slug, new, &body)?;
            }
        }
        let has_names = key(HAS_NAMES, &[&id.to_be_bytes()]);
        let had_names = old.is_some_and(|o| !o.other_names.is_empty());
        match (had_names, !new.other_names.is_empty()) {
            (false, true) => self.note(&has_names, 0)?,
            (true, false) => self.unnote(&has_names)?,
            _ => {}
        }
        for (n, how) in has.iter().filter(|(n, how)| had.get(*n) != Some(how)) {
            self.note(&key(NAME, &[n, &id.to_be_bytes()]), *how as u64)?;
            self.named(id, n, *how == Called::Now)?;
        }
        let same_text = old.filter(|o| o.text_lsn == new.text_lsn);
        let from = new.taken_from.iter();
        let from = from.filter(|o| !same_text.is_some_and(|s| s.taken_from.contains(o)));
        self.made_from(Made::page(id), from)?;
        self.origin_changes(id, old, Some(new))?;
        let closed = self.r.saved(id)?.is_some_and(|s| s.closed);
        self.put_saved(id, Some(Saved { closed, ..Saved::of(new) }))
    }
    /// This page isn't the reason any more that its name is private. An older one of that name can be.
    fn not_private(&mut self, source: &str, slug: &str, page: u64) -> Result<()> {
        let all = self.r.called(source, slug)?;
        let is_its_own = all.contains(&(page, Called::Now));
        for (p, how) in all {
            let counts = p != page && !(is_its_own && how == Called::Also);
            if counts && self.r.saved(p)?.is_some_and(|s| s.private) {
                return Ok(());
            }
        }
        self.unnote(&self.r.private_name(source, slug))
    }
    pub(crate) fn put_saved(&mut self, id: u64, now: Option<Saved>) -> Result<()> {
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
        let versions = self.r.children::<Version>(id)?;
        for (_, v) in &versions {
            let was = Page {
                title: v.title.clone(),
                content_hash: v.content_hash.clone(),
                ..page.clone()
            };
            texts.extend(purged_text(&self.r.names, &was, &v.truth, &v.timeline));
        }
        for slug in names_of(page) {
            let said = self.r.said_by_others(&page.source, slug, id, false)?;
            texts.retain(|k| !said.contains(k));
        }
        for item in items_of(page, versions.iter().rev().map(|(_, v)| &v.frontmatter)) {
            texts.push(purged_there(&self.r.names, &page.source, &item));
        }
        texts.extend(self.purged_itself(id, page));
        texts.iter().try_for_each(|k| self.note(k, lsn))
    }
    /// What says that this page itself was purged, whatever it was called and said before. For a backup of this store that still has it. After a restore
    /// another page can get its number, but it's made at another time.
    pub(crate) fn purged_itself(&self, id: u64, page: &Page) -> Option<Vec<u8>> {
        let it = [&*format!("{:x}", self.made), &id.to_string(), &page.created_at];
        (!page.created_at.is_empty()).then(|| key(PURGED, &[&self.r.names.hash(&[&["purged itself"], &it[..]].concat())]))
    }

    /// Removes a page's text, versions, links, entries, takes and facts, and what the brain made from its words elsewhere. Pages it made are deleted for
    /// good, and it gives their numbers.
    pub(crate) fn purge_page(&mut self, id: u64, lsn: u64, at: u64) -> Result<Vec<u64>> {
        let Some(old) = self.r.get::<Page>(id, 0)? else {
            return Ok(Vec::new());
        };
        self.note_purged(id, &old, lsn)?;
        self.forget_private(id, &old)?;
        self.take_out(id, &old, false)?;
        self.purge_made_from(id, lsn, at)
    }
    /// The words that never come back are noted in another way. Whoever says others under this name opens nothing with that.
    fn forget_private(&mut self, id: u64, page: &Page) -> Result<()> {
        if !page.is_private() {
            return Ok(());
        }
        let body = self.r.get::<Body>(id, 0)?.unwrap_or_default();
        let mut all = vec![(page.clone(), body)];
        for (_, v) in self.r.children::<Version>(id)? {
            let body = Body {
                truth: v.truth,
                timeline: v.timeline,
                open: None,
            };
            let was = Page {
                frontmatter: v.frontmatter,
                ..page.clone()
            };
            all.push((was, body));
        }
        for slug in names_of(page) {
            for (was, body) in &all {
                self.purged_text_of(&page.source, slug, was, body)?;
            }
        }
        Ok(())
    }
    /// Its names, its text and what is on it. A link to it goes to the page that has its name now. If there is none, it stays as a name, or goes too.
    pub(crate) fn take_out(&mut self, id: u64, old: &Page, links_stay: bool) -> Result<()> {
        self.leaves_its_names(id, old, links_stay)?;
        self.drop_rows(id)?;
        self.changed.insert(small(id));
        self.put_saved(id, None)?;
        self.purge_facts_of(id)
    }
    /// Nothing finds it by its names any more.
    pub(crate) fn leaves_its_names(&mut self, id: u64, old: &Page, links_stay: bool) -> Result<()> {
        self.origin_changes(id, Some(old), None)?;
        for slug in names_of(old) {
            let name = self.r.names.name(&old.source, slug);
            self.unnote(&key(NAME, &[&name, &id.to_be_bytes()]))?;
            if !links_stay && old.is_private() {
                self.not_private(&old.source, slug, id)?;
            }
        }
        self.unnote(&key(HAS_NAMES, &[&id.to_be_bytes()]))?;
        for (link, l) in self.r.children::<Link>(id)? {
            let at = self.link_note(id, link, &l, &old.source);
            self.unnote(&at)?;
        }
        // They say a name. Another page may have it.
        let others = self.r.called(&old.source, &old.slug)?;
        let next = others.iter().find(|c| c.1 != Called::Also).map(|c| c.0);
        for (from, link) in self.r.backlinks(id)? {
            if let Some(mut l) = self.r.get::<Link>(from, link)? {
                self.drop_link(from, link, &l)?;
                if next.is_some() || links_stay {
                    l.to = next.unwrap_or(0);
                    if l.to == 0 {
                        l.to_slug.clone_from(&old.slug);
                    }
                    self.put(from, link, &l)?;
                    let source = self.r.saved(from)?.unwrap_or_default().source;
                    let at = self.link_note(from, link, &l, &source);
                    self.note(&at, 0)?;
                }
            }
        }
        Ok(())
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
    fn put_access(&mut self, change: &Change) -> Result<()> {
        match change {
            Change::PutMember(m) => {
                if !is_id(&m.id) || !m.groups.iter().all(|g| is_id(g)) {
                    return refuse("invalid_member");
                }
                self.put(STORE, self.r.id_of(&["member", &m.id]), m)?;
            }
            Change::PutSource(x) => {
                let id = self.r.id_of(&["source", &x.id]);
                let mut new = x.clone();
                if !x.trust.is_empty() && !crate::trust::is_known(&x.trust) {
                    return refuse("invalid_trust");
                }
                if let Some(old) = self.r.get::<Source>(STORE, id)?
                    && !old.private_to.is_empty()
                {
                    if !["", &*old.private_to].contains(&&*x.private_to) {
                        return refuse("private_to_somebody_else");
                    }
                    new.private_to = old.private_to;
                }
                self.put(STORE, id, &new)?;
            }
            Change::OpenPrivateSource { source } => {
                let id = self.r.id_of(&["source", source]);
                let old = self.r.get::<Source>(STORE, id)?;
                let Some(old) = old.filter(|s| !s.private_to.is_empty()) else {
                    return refuse("not_a_private_source");
                };
                let new = Source {
                    private_to: String::new(),
                    ..old
                };
                self.put(STORE, id, &new)?;
            }
            Change::PutSettings(x) => self.put::<Settings>(STORE, 0, x)?,
            _ => return refuse("unknown_change"),
        }
        self.reread_access()
    }
    /// The next number for a page, or this one if nothing has it.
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
            if k.len() != 17 || ![PURGED, WITHDRAWN, KEPT_PRIVATE].contains(&k[0]) {
                return refuse("not_from_refused");
            }
            self.note(k, lsn)?;
        }
        Ok(())
    }
    /// A page with this text was purged in the database the brain comes from. No file and no import brings it back.
    pub fn load_purged(&mut self, source: &str, content_hash: &str) -> Result<()> {
        if content_hash.is_empty() {
            return Ok(());
        }
        self.note(&purged_there(&self.r.names, source, content_hash), 1)
    }
    /// Facts whose words have this fingerprint were withdrawn or purged in the database the brain comes from, for this subject, or for all if it's `*`.
    pub fn load_withdrawn(&mut self, source: &str, subject: &str, fingerprint: &str) -> Result<()> {
        let subject = self.r.subject(source, subject)?;
        for k in self.r.withdrawn(source, &subject, fingerprint) {
            self.note(&k, 1)?;
        }
        Ok(())
    }
    /// Everything is in the brain that `Store::rebuild` began. From now on it opens.
    pub fn whole(&mut self) -> Result<()> {
        let lsn = self.applied()?.max(1);
        self.names_are_back(lsn)?;
        self.drop_row::<Loading>(STORE, 0).map(|_| ())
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

/// When a page was made and last changed. One that is there keeps the first, and nothing makes the last earlier. A page from a time when the store didn't keep
/// them says nothing of when it was made.
fn times(new: &mut Page, old: Option<&Page>, at: &str) {
    for t in [&mut new.created_at, &mut new.updated_at] {
        if t.is_empty() {
            *t = at.into();
        }
    }
    if let Some(o) = old {
        if new.created_at > o.created_at {
            new.created_at.clone_from(&o.created_at);
        }
        if new.updated_at < o.updated_at {
            new.updated_at.clone_from(&o.updated_at);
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
