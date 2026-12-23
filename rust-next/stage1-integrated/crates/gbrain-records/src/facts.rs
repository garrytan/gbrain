//! How facts are saved and removed, and what is kept for a purge: which rows the brain made from the words of which page.

use crate::rows::{Fact, Link, Origin, Page, Row, Take, TimelineEntry};
use crate::store::{
    Called, Error, FACT_ABOUT_NAME, FACT_OF_PAGE, FACT_ON_NAME, FACT_TEXT, LINK_TO_NAME, MADE_FROM,
    MADE_FROM_NAME, Names, Reader, Result, Tables, WITHDRAWN, Writer, hex, key, link_key, number,
    refuse,
};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

/// Folders where a page can be written later for a fact that was saved with a bare name.
const NAME_FOLDERS: [&str; 13] = [
    "people",
    "companies",
    "hosts",
    "projects",
    "concepts",
    "funds",
    "orgs",
    "organizations",
    "deals",
    "teams",
    "products",
    "services",
    "vendors",
];
/// The names a page can have that a fact is about. A bare name stands for the page it has, or will have, in each of these folders.
pub(crate) fn names_of_subject(subject: &str) -> Vec<String> {
    let mut all = vec![subject.to_owned()];
    if subject.is_empty() {
        all.clear();
    } else if !subject.contains('/') {
        all.extend(NAME_FOLDERS.iter().map(|d| format!("{d}/{subject}")));
    }
    all
}

/// A fact is believed until then at the latest, but never ends before it began.
fn end_by(f: &mut Fact, day: &str) {
    if !day.is_empty() && (f.valid_until.is_empty() || *day < *f.valid_until) {
        f.valid_until = day.max(f.valid_from.as_str()).into();
    }
}
/// What a fact says, however it's written: without punctuation, capitals and extra spaces. Shipped GBrain's `gbrain_fact_fingerprint`.
pub(crate) fn fingerprint(text: &str) -> String {
    const PUNCTUATION: &str = "!\"$%&'()*,-/:;<=>?@[\\]^_`{|}~‘’‚“”„«»‹›–—―…·•¡¿";
    let spaced: String = (text.chars().map(lower))
        .map(|c| {
            if PUNCTUATION.contains(c) || is_space(c) {
                ' '
            } else {
                c
            }
        })
        .collect();
    let spaced = spaced
        .split(' ')
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let mut out = String::new();
    let mut rest = spaced.chars().peekable();
    while let Some(c) = rest.next() {
        let ends = c == '.' && matches!(rest.peek(), None | Some('.' | ' '));
        out.push(if ends { ' ' } else { c });
    }
    let words = out.split(' ').filter(|w| !w.is_empty());
    sha256(&words.collect::<Vec<_>>().join(" "))
}
/// Its `gbrain_fact_fingerprint_v1`. Older withdrawals carry that.
fn first_fingerprint(text: &str) -> String {
    let mut out = String::new();
    for c in text.trim_matches(' ').chars().map(lower) {
        if !is_space(c) {
            out.push(c);
        } else if !out.ends_with(' ') {
            out.push(' ');
        }
    }
    sha256(&out)
}
/// One letter for one, as PostgreSQL does it, so a sigma at the end of a word is like any other.
fn lower(c: char) -> char {
    c.to_lowercase().next().unwrap_or(c)
}
/// What `[[:space:]]` is in PostgreSQL.
fn is_space(c: char) -> bool {
    c.is_whitespace() && !matches!(c, '\u{a0}' | '\u{2007}' | '\u{202f}')
}
fn sha256(text: &str) -> String {
    hex(&Sha256::digest(text))
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    let byte = |b: &[u8]| u8::from_str_radix(std::str::from_utf8(b).ok()?, 16).ok();
    s.as_bytes().chunks(2).map(byte).collect()
}

/// Stands for the note that it was for somebody. No page or person is called that.
const SOMEBODY: &str = "\0";
/// `subject` is one it was withdrawn for, or `*` if that's all.
pub(crate) fn withdrawn(names: &Names, source: &str, subject: &str, fingerprint: &str) -> Vec<u8> {
    let hash = names.hash(&["withdrawn", source, subject, fingerprint]);
    key(WITHDRAWN, &[&hash])
}
fn fact_text(names: &Names, source: &str, text: &str) -> Vec<u8> {
    let hash = names.hash(&["fact", source, &fingerprint(text)]);
    key(FACT_TEXT, &[&hash])
}
/// What a fact is about: a page, by its `uid`, and all names of it.
pub(crate) struct Subject {
    /// Also deleted ones of the same name.
    pages: BTreeSet<String>,
    names: BTreeSet<String>,
}
impl Subject {
    /// Two pages are two, also if one has a name that the other had.
    pub(crate) fn is(&self, other: &Self) -> bool {
        if self.pages.is_empty() || other.pages.is_empty() {
            !self.names.is_disjoint(&other.names)
        } else {
            !self.pages.is_disjoint(&other.pages)
        }
    }
}
impl<T: Tables> Reader<T> {
    /// The page that a subject stands for, and all names of it, so that `carol`, `people/carol` and the name that page has since are one.
    pub(crate) fn subject(&self, source: &str, subject: &str) -> Result<Subject> {
        let (mut page, mut all) = (None, Vec::new());
        for name in names_of_subject(subject) {
            if page.is_none() {
                page = self.page_meant(source, &name, false)?;
            }
            let called = self.called(source, &name)?;
            all.extend(
                called
                    .iter()
                    .filter(|c| c.1 == Called::Deleted)
                    .map(|c| c.0),
            );
        }
        all.extend(page);
        self.subject_and(subject, &all)
    }
    pub(crate) fn subject_of(&self, f: &Fact) -> Result<Subject> {
        self.subject_and(&f.subject, &[f.about])
    }
    fn subject_and(&self, subject: &str, pages: &[u64]) -> Result<Subject> {
        let mut all = Subject {
            pages: BTreeSet::new(),
            names: BTreeSet::from([subject.to_owned()]),
        };
        for p in pages {
            if let Some(p) = self.get::<Page>(*p, 0)? {
                all.pages.insert(p.uid);
                all.names.insert(p.slug);
                all.names.extend(p.other_names.into_iter().map(|n| n.slug));
            }
        }
        if all.pages.is_empty() {
            all.names.extend(names_of_subject(subject));
        }
        Ok(all)
    }
    /// The notes that say that these words were withdrawn.
    pub(crate) fn withdrawn(
        &self,
        source: &str,
        subject: &Subject,
        fingerprint: &str,
    ) -> Vec<Vec<u8>> {
        let subjects = subject.names.iter().map(String::as_str).chain([SOMEBODY]);
        subjects
            .map(|s| withdrawn(&self.names, source, s, fingerprint))
            .collect()
    }
    /// Whether these words were withdrawn for what this fact is about. About a bare name without a page nobody can say who that is, so then it's enough
    /// that they were for anybody.
    fn is_withdrawn(&self, f: &Fact) -> Result<bool> {
        for print in [fingerprint(&f.text), first_fingerprint(&f.text)] {
            let is = |s: &str| {
                let at = withdrawn(&self.names, &f.source, s, &print);
                Ok::<_, Error>(self.found(&at)?.is_some())
            };
            if !is(SOMEBODY)? {
                continue;
            }
            if f.about == 0 && !f.subject.contains('/') || is("*")? {
                return Ok(true);
            }
            for s in self.subject_of(f)?.names {
                if is(&s)? {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }
    /// Facts with these words about this. `*` is everything.
    fn facts_saying(
        &self,
        source: &str,
        text: &str,
        subject: &Subject,
    ) -> Result<Vec<(u64, Fact)>> {
        let mut all = Vec::new();
        for id in self.under(&fact_text(&self.names, source, text))? {
            if let Some(f) = self.get::<Fact>(id, 0)?
                && (subject.names.contains("*") || self.subject_of(&f)?.is(subject))
            {
                all.push((id, f));
            }
        }
        Ok(all)
    }
    /// A purge of facts that is on a list. What is refused from then on, and the facts there are.
    #[allow(clippy::type_complexity)]
    pub(crate) fn listed_facts(&self, uid: &str) -> Result<Option<(Vec<Vec<u8>>, Vec<u64>)>> {
        let mut parts = uid.split('-');
        let (Some(refused), Some(text), Some(pages)) = (parts.next(), parts.next(), parts.next())
        else {
            return Ok(None);
        };
        let refused: Option<Vec<_>> = refused.split('.').map(unhex).collect();
        let (Some(refused), Some(text)) = (refused, unhex(text)) else {
            return Ok(None);
        };
        let refused: Vec<_> = refused.iter().map(|k| key(WITHDRAWN, &[k])).collect();
        let pages: Vec<&str> = pages.split('.').filter(|p| !p.is_empty()).collect();
        let mut all = Vec::new();
        for id in self.under(&key(FACT_TEXT, &[&text]))? {
            let Some(f) = self.get::<Fact>(id, 0)? else {
                continue;
            };
            let print = fingerprint(&f.text);
            let subject = self.subject_of(&f)?;
            let is = |s: &str| refused.contains(&withdrawn(&self.names, &f.source, s, &print));
            let is_it = if pages.is_empty() || subject.pages.is_empty() {
                subject.names.iter().any(|s| is(s))
            } else {
                subject.pages.iter().any(|p| pages.contains(&&**p))
            };
            if is_it || is("*") {
                all.push(id);
            }
        }
        Ok(Some((refused, all)))
    }
}

/// A row that the brain made from the words of another page: a page, a fact, or an entry or take on a page. The row of one that is gone is gone too,
/// and its number is never used again, so what is noted about it needs no cleaning up.
#[derive(Clone, Copy)]
pub(crate) struct Made {
    pub kind: u8,
    pub owner: u64,
    pub id: u64,
}
impl Made {
    pub fn page(page: u64) -> Self {
        Self {
            kind: Page::KIND,
            owner: page,
            id: 0,
        }
    }
    pub fn bytes(self) -> [u8; 17] {
        let mut b = [self.kind; 17];
        b[1..9].copy_from_slice(&self.owner.to_be_bytes());
        b[9..].copy_from_slice(&self.id.to_be_bytes());
        b
    }
    pub fn at_end_of(k: &[u8]) -> Self {
        let b = &k[k.len() - 17..];
        Self {
            kind: b[0],
            owner: number(&b[1..9]),
            id: number(&b[9..]),
        }
    }
}

impl Writer<'_> {
    /// Notes what `made` was made from, for the purge of one of those. A name means the page that has it. If none has, it means every page that had
    /// it, and if there never was one, the first that gets it.
    pub(crate) fn made_from<'a>(
        &mut self,
        made: Made,
        from: impl IntoIterator<Item = &'a Origin>,
    ) -> Result<()> {
        for o in from.into_iter().filter(|o| !o.stays) {
            let mut pages = self.r.called(&o.source, &o.slug)?;
            if pages.iter().any(|p| p.1 == Called::Now) {
                pages.retain(|p| p.1 == Called::Now);
            }
            if pages.is_empty() {
                let name = self.r.names.name(&o.source, &o.slug);
                self.note(&key(MADE_FROM_NAME, &[&name, &made.bytes()]), 0)?;
            }
            for (p, _) in pages {
                self.made_from_page(made, p)?;
            }
        }
        Ok(())
    }
    pub(crate) fn made_from_page(&mut self, made: Made, page: u64) -> Result<()> {
        self.note(&key(MADE_FROM, &[&page.to_be_bytes(), &made.bytes()]), 0)
    }
    /// A page has got a name, `now` or only as one it had. What waited for a page of that name goes to this one.
    pub(crate) fn named(&mut self, page: u64, name: &[u8; 16], now: bool) -> Result<()> {
        for k in self.r.keys_under(&key(MADE_FROM_NAME, &[name]))? {
            let made = Made::at_end_of(&k);
            self.unnote(&k)?;
            self.made_from_page(made, page)?;
        }
        if !now {
            return Ok(());
        }
        for k in self.r.keys_under(&key(LINK_TO_NAME, &[name]))? {
            self.unnote(&k)?;
            let b = &k[k.len() - 16..];
            let (from, id) = (number(&b[..8]), number(&b[8..]));
            if let Some(mut l) = self.r.get::<Link>(from, id)?
                && l.to == 0
            {
                l.to = page;
                l.to_slug.clear();
                self.note(&link_key(page, from, id), 0)?;
                self.put(from, id, &l)?;
            }
        }
        // Links say a name. One to a deleted page is about the page that has the name now.
        for (was, how) in self.r.called_by(name)? {
            if how != Called::Deleted {
                continue;
            }
            for (from, id) in self.r.backlinks(was)? {
                if let Some(mut l) = self.r.get::<Link>(from, id)? {
                    l.to = page;
                    self.unnote(&link_key(was, from, id))?;
                    self.note(&link_key(page, from, id), 0)?;
                    self.put(from, id, &l)?;
                }
            }
        }
        for (kind, is_on) in [(FACT_ON_NAME, true), (FACT_ABOUT_NAME, false)] {
            let waiting = key(kind, &[name]);
            for id in self.r.under(&waiting)? {
                self.unnote(&key(waiting[0], &[&waiting[1..], &id.to_be_bytes()]))?;
                let Some(mut f) = self.r.get::<Fact>(id, 0)? else {
                    continue;
                };
                let place = if is_on { &mut f.page } else { &mut f.about };
                if *place == 0 {
                    *place = page;
                    self.note(&fact_of(page, id), 0)?;
                    self.put(id, 0, &f)?;
                }
            }
        }
        Ok(())
    }

    /// A fact that is still believed.
    pub(crate) fn believed(&self, id: u64) -> Result<Fact> {
        match self.r.get::<Fact>(id, 0)? {
            Some(f) if f.expired_at.is_empty() && f.superseded_by == 0 => Ok(f),
            _ => refuse(format!("no_such_fact: {id}")),
        }
    }
    /// `by` is what replaced it and when that began, or 0.
    pub(crate) fn end_fact(&mut self, id: u64, by: (u64, &str), at: &str, lsn: u64) -> Result<()> {
        let mut f = self.believed(id)?;
        (f.expired_at, f.superseded_by, f.updated_lsn) = (at.into(), by.0, lsn);
        end_by(&mut f, at);
        end_by(&mut f, by.1);
        self.put(id, 0, &f)?;
        self.file_waits(f.page, lsn)
    }

    /// The fact as a save gives it: what it is about goes by the name. A save doesn't lift the mark, neither of the same words about the same subject, nor of the page whose earlier name this one is on.
    pub(crate) fn as_saved(
        &self,
        fact: &Fact,
        page: Option<(&str, u64)>,
        about: Option<&str>,
    ) -> Result<Fact> {
        let subject = about.unwrap_or(&fact.subject);
        let subject = self.r.subject(&fact.source, subject)?;
        let same = self.r.facts_saying(&fact.source, &fact.text, &subject)?;
        let was = page.map_or(Ok(false), |p| self.r.was_private(&fact.source, p.0))?;
        let mut f = Fact {
            about: 0,
            ..fact.clone()
        };
        if was || same.iter().any(|s| s.1.is_private()) {
            f.visibility = "private".into();
        }
        Ok(f)
    }
    /// `page` is the name it is written on and the page of that name, or 0.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn save_fact(
        &mut self,
        id: u64,
        fact: &Fact,
        page: Option<(&str, u64)>,
        about: Option<&str>,
        replaces: &[u64],
        lsn: u64,
    ) -> Result<u64> {
        let mut f = Fact {
            page: 0,
            updated_lsn: lsn,
            ..fact.clone()
        };
        if f.subject.is_empty() {
            f.subject = about.unwrap_or_default().into();
        }
        for (i, id) in replaces.iter().enumerate() {
            if self.believed(*id)?.is_private() {
                f.visibility = "private".into();
            }
            if replaces[..i].contains(id) {
                return refuse(format!("replaced_twice: {id}"));
            }
        }
        if let Some((slug, id)) = page {
            f.page = id;
            f.on = slug.into();
        }
        self.look_for_subject(&mut f, about)?;
        if self.r.is_withdrawn(&f)? {
            return refuse("fact_withdrawn");
        }

        let id = self.number_for(id)?;
        self.put(id, 0, &f)?;
        self.file_waits(f.page, lsn)?;
        for p in [f.page, f.about].into_iter().filter(|p| *p != 0) {
            self.note(&fact_of(p, id), 0)?;
        }
        let text = fact_text(&self.r.names, &f.source, &f.text);
        self.note(&key(text[0], &[&text[1..], &id.to_be_bytes()]), 0)?;
        if f.page == 0 && !f.on.is_empty() {
            let name = self.r.names.name(&f.source, &f.on);
            self.note(&key(FACT_ON_NAME, &[&name, &id.to_be_bytes()]), 0)?;
        }
        self.wait_for_subject(id, &f)?;
        let made = Made {
            kind: Fact::KIND,
            owner: id,
            id: 0,
        };
        self.made_from(made, &f.taken_from)?;
        Ok(id)
    }
    fn look_for_subject(&self, f: &mut Fact, about: Option<&str>) -> Result<()> {
        for name in names_of_subject(about.unwrap_or(&f.subject)) {
            if f.about == 0 {
                f.about = self.r.page_meant(&f.source, &name, false)?.unwrap_or(0);
            }
        }
        Ok(())
    }
    fn wait_for_subject(&mut self, id: u64, f: &Fact) -> Result<()> {
        if f.about == 0 {
            for name in names_of_subject(&f.subject) {
                let name = self.r.names.name(&f.source, &name);
                self.note(&key(FACT_ABOUT_NAME, &[&name, &id.to_be_bytes()]), 0)?;
            }
        }
        Ok(())
    }

    /// A save changed a fact on this page. An older version of its file must not undo that.
    pub(crate) fn file_waits(&mut self, page: u64, lsn: u64) -> Result<()> {
        if self.saving
            && let Some(mut row) = self.r.get::<Page>(page, 0)?
        {
            row.waits = lsn;
            self.put(page, 0, &row)?;
        }
        Ok(())
    }
    pub(crate) fn drop_fact(&mut self, id: u64) -> Result<()> {
        if let Some(f) = self.r.get::<Fact>(id, 0)? {
            let text = fact_text(&self.r.names, &f.source, &f.text);
            self.unnote(&key(text[0], &[&text[1..], &id.to_be_bytes()]))?;
            for p in [f.page, f.about] {
                self.unnote(&fact_of(p, id))?;
            }
        }
        self.drop_rows(id)
    }
    /// The page is purged. The facts on it go, and those that are only about it stay.
    pub(crate) fn purge_facts_of(&mut self, page: u64) -> Result<()> {
        for id in self.r.facts_of(page)? {
            let Some(mut f) = self.r.get::<Fact>(id, 0)? else {
                continue;
            };
            if f.page == page {
                self.drop_fact(id)?;
            } else {
                self.unnote(&fact_of(page, id))?;
                f.about = 0;
                self.look_for_subject(&mut f, None)?;
                if f.about != 0 {
                    self.note(&fact_of(f.about, id), 0)?;
                }
                self.put(id, 0, &f)?;
                self.wait_for_subject(id, &f)?;
            }
        }
        Ok(())
    }
    /// Removes every fact with these words, and refuses them from now on. `purged`: when, if they also have to go from backups that are restored.
    pub(crate) fn withdraw_facts(
        &mut self,
        source: &str,
        subject: &str,
        text: &str,
        purged: Option<u64>,
        lsn: u64,
    ) -> Result<usize> {
        let subject = self.r.subject(source, subject)?;
        let facts = self.r.facts_saying(source, text, &subject)?;
        let notes = self.r.withdrawn(source, &subject, &fingerprint(text));
        for k in &notes {
            self.note(k, lsn)?;
        }
        for (id, f) in &facts {
            self.drop_fact(*id)?;
            self.file_waits(f.page, lsn)?;
        }
        if let Some(at) = purged {
            // By its words, because a fact that is gone here may be in a backup.
            let notes: Vec<_> = notes.iter().map(|k| hex(&k[1..])).collect();
            let text = hex(&fact_text(&self.r.names, source, text)[1..]);
            let pages: Vec<_> = subject.pages.into_iter().collect();
            let uid = format!("{}-{text}-{}", notes.join("."), pages.join("."));
            self.list_purge(&uid, at)?;
        }
        Ok(facts.len())
    }
    /// Whether there were any.
    pub(crate) fn purge_listed_facts(&mut self, uid: &str, lsn: u64) -> Result<bool> {
        let Some((refused, all)) = self.r.listed_facts(uid)? else {
            return Ok(false);
        };
        for k in &refused {
            self.note(k, lsn)?;
        }
        for id in &all {
            self.drop_fact(*id)?;
        }
        Ok(!all.is_empty())
    }

    pub(crate) fn add_entry(
        &mut self,
        page: u64,
        source: &str,
        entry: &TimelineEntry,
    ) -> Result<()> {
        let mut from = entry.taken_from.clone();
        let mut event_page = entry.event_page;
        if !entry.event.is_empty() {
            if event_page == 0 {
                let page = self.r.page_meant(source, &entry.event, true)?;
                event_page = page.unwrap_or(0);
            }
            from.push(Origin {
                source: source.into(),
                slug: entry.event.clone(),
                stays: false,
            });
        }
        let entry = TimelineEntry {
            event_page,
            ..entry.clone()
        };
        let id = self.add_made(page, &entry, &from)?;
        if event_page != 0 {
            let made = Made {
                kind: TimelineEntry::KIND,
                owner: page,
                id,
            };
            self.made_from_page(made, event_page)?;
        }
        Ok(())
    }
    pub(crate) fn add_take(&mut self, page: u64, take: &Take) -> Result<()> {
        self.add_made(page, take, &take.taken_from).map(|_| ())
    }
    fn add_made<R: Row>(&mut self, page: u64, row: &R, from: &[Origin]) -> Result<u64> {
        let id = self.next("row")?;
        self.put(page, id, row)?;
        let made = Made {
            kind: R::KIND,
            owner: page,
            id,
        };
        self.made_from(made, from)?;
        Ok(id)
    }
}

fn fact_of(page: u64, fact: u64) -> Vec<u8> {
    key(FACT_OF_PAGE, &[&page.to_be_bytes(), &fact.to_be_bytes()])
}

#[cfg(test)]
mod tests {
    use super::{fingerprint, first_fingerprint};

    // As PostgreSQL answers for shipped GBrain's functions.
    #[test]
    fn the_same_words_have_shipped_gbrains_fingerprint() {
        let cases: Vec<(String, String, String)> =
            serde_json::from_str(include_str!("../tests/data/fingerprints.json")).unwrap();
        for (text, print, first) in &cases {
            assert_eq!(fingerprint(text), *print, "{text:?}");
            assert_eq!(first_fingerprint(text), *first, "{text:?}");
        }
        assert!(cases.len() > 20);
    }
}
