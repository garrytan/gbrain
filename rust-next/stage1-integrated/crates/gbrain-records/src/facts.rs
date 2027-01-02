//! How facts are saved and removed, and what is kept for a purge: which rows the brain made from the words of which page.

use crate::made_from::is_input;
use crate::rows::{Fact, Link, Origin, OtherNames, Page, Row, Take, TimelineEntry, Withdrawal};
use crate::store::{
    Called, Error, FACT_ABOUT_NAME, FACT_OF_PAGE, FACT_ON_NAME, FACT_TEXT, KEPT_PRIVATE,
    LINK_TO_NAME, MADE_FROM, MADE_FROM_NAME, Names, Reader, Result, STORE, Tables, WITHDRAWN,
    Writer, hex, key, link_key, number, refuse,
};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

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
impl Fact {
    /// Every name of a page that it would be about.
    pub fn could_be_about(&self) -> Vec<String> {
        names_of_subject(self.about_whom())
    }
    /// The name that says which page it is about.
    pub fn about_whom(&self) -> &str {
        if self.about_name.is_empty() {
            &self.subject
        } else {
            &self.about_name
        }
    }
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
/// What is destroyed says this and not only something like it: -5% isn't 5%. Capitals, spaces and a full stop at the end don't count. It's never one of
/// the fingerprints, which an import refuses words by.
pub(crate) fn exactly(text: &str) -> String {
    let text = text.trim_end_matches(is_space);
    let print = first_fingerprint(text.strip_suffix('.').unwrap_or(text));
    format!("exactly {print}")
}
/// Its `gbrain_fact_fingerprint_v1`. Older withdrawals carry that.
pub(crate) fn first_fingerprint(text: &str) -> String {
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
pub(crate) fn sha256(text: &str) -> String {
    hex(&Sha256::digest(text))
}

/// Stands for the note that it was for somebody. No page or person is called that.
const SOMEBODY: &str = "\0";
/// `subject` is one it was withdrawn for, or `*` if that's all.
pub(crate) fn withdrawn(names: &Names, source: &str, subject: &str, fingerprint: &str) -> Vec<u8> {
    let hash = names.hash(&["withdrawn", source, subject, fingerprint]);
    key(WITHDRAWN, &[&hash])
}
fn fact_text(names: &Names, source: &str, text: &str) -> Vec<u8> {
    fact_print(names, source, &fingerprint(text))
}
fn fact_print(names: &Names, source: &str, fingerprint: &str) -> Vec<u8> {
    let hash = names.hash(&["fact", source, fingerprint]);
    key(FACT_TEXT, &[&hash])
}
/// A withdrawal in a file can have the newer print of the words or the older one.
pub(crate) fn text_notes(names: &Names, f: &Fact, id: u64) -> BTreeSet<Vec<u8>> {
    let both = [fingerprint(&f.text), first_fingerprint(&f.text)];
    let note = |print: &String| {
        let text = fact_print(names, &f.source, print);
        key(text[0], &[&text[1..], &id.to_be_bytes()])
    };
    both.iter().map(note).collect()
}
/// What a fact is about: a page, by its number, and all names of it.
pub(crate) struct Subject {
    /// Also deleted ones of the same name.
    pages: BTreeSet<u64>,
    pub(crate) names: BTreeSet<String>,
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
    /// The live page that a subject stands for, and which of its names that has. One that has the name comes before one that had it.
    fn page_about(&self, source: &str, subject: &str) -> Result<Option<(u64, String)>> {
        let names = names_of_subject(subject);
        for name in &names {
            if let Some(p) = self.page_at(source, name)? {
                return Ok(Some((p, name.clone())));
            }
        }
        for name in names {
            if let Some(p) = self.page_meant(source, &name, false)? {
                return Ok(Some((p, name)));
            }
        }
        Ok(None)
    }
    /// The page of its own source that a fact is about.
    pub(crate) fn subject_page(&self, f: &Fact) -> Result<Option<u64>> {
        Ok(self.page_about(&f.source, f.about_whom())?.map(|p| p.0))
    }
    /// The page that a subject stands for, and all names of it, so that `carol`, `people/carol` and the name that page has since are one.
    pub(crate) fn subject(&self, source: &str, subject: &str) -> Result<Subject> {
        self.subject_or(source, subject, false)
    }
    /// The same with every page that the name can mean or had the name earlier. Whoever uses it may not know that it's another page's now.
    fn may_be(&self, source: &str, subject: &str) -> Result<Subject> {
        self.subject_or(source, subject, true)
    }
    fn subject_or(&self, source: &str, subject: &str, earlier: bool) -> Result<Subject> {
        let page = self.page_about(source, subject)?;
        let mut all = Vec::new();
        for name in names_of_subject(subject) {
            // A deleted page of another name is somebody else.
            if earlier || page.as_ref().is_none_or(|p| p.1 == name) {
                let called = self.called(source, &name)?.into_iter();
                let called = called.filter(|c| c.1 == Called::Deleted || earlier);
                all.extend(called.map(|c| c.0));
            }
        }
        all.extend(page.map(|p| p.0));
        self.subject_and(source, &[subject], &all)
    }
    /// Everybody a fact that isn't saved yet may be about: also the page that the row the caller took names.
    pub(crate) fn subject_said(&self, f: &Fact, about: Option<&str>) -> Result<Subject> {
        let mut all = self.may_be(&f.source, about.unwrap_or(&f.subject))?;
        if !f.about_name.is_empty() {
            let of_row = self.may_be(&f.source, &f.about_name)?;
            all.names.extend(of_row.names);
            all.pages.extend(of_row.pages);
        }
        if !f.subject.is_empty() {
            all.names.insert(f.subject.clone());
        }
        Ok(all)
    }
    pub(crate) fn subject_of(&self, f: &Fact) -> Result<Subject> {
        self.subject_and(&f.source, &[&f.subject, f.about_whom()], &[f.about])
    }
    fn subject_and(&self, source: &str, subjects: &[&str], pages: &[u64]) -> Result<Subject> {
        let mut all = Subject {
            pages: BTreeSet::new(),
            names: subjects.iter().map(|s| (*s).to_owned()).collect(),
        };
        for p in pages {
            if let Some(row) = self.get::<Page>(*p, 0)? {
                all.pages.insert(*p);
                all.names.insert(row.slug);
                all.names
                    .extend(row.other_names.into_iter().map(|n| n.slug));
            }
        }
        if all.pages.is_empty() {
            for name in subjects.iter().flat_map(|s| names_of_subject(s)) {
                let known = self.get::<OtherNames>(STORE, self.names_at(source, &name))?;
                all.names
                    .extend(known.into_iter().flat_map(|k| k.names).map(|n| n.slug));
                all.names.insert(name);
            }
        }
        Ok(all)
    }
    /// The notes that say that these words were withdrawn. An import has another print of them.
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
    pub(crate) fn is_withdrawn(&self, f: &Fact) -> Result<bool> {
        let text = &f.text;
        let (now, first) = (fingerprint(text), first_fingerprint(text));
        let is_bare = f.about == 0 && !f.about_whom().contains('/');
        // A file withdraws a claim only for those who could see it, and has the older of the two prints if it's old.
        for print in [&now, &first] {
            for w in self.withdrawn_with(&f.source, &f.visibility, print)? {
                let is = |s: &Subject| {
                    names_of_subject(&w.subject)
                        .iter()
                        .any(|n| s.names.contains(n))
                };
                if is_bare || w.subject == "*" || is(&self.subject_of(f)?) {
                    return Ok(true);
                }
            }
        }
        for print in [exactly(text), now, first] {
            let is = |s: &str| {
                let at = withdrawn(&self.names, &f.source, s, &print);
                Ok::<_, Error>(self.found(&at)?.is_some())
            };
            if !is(SOMEBODY)? {
                continue;
            }
            if is_bare || is("*")? {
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
    /// Whether a claim about `subject`, or about nobody, would be left out here, because somebody withdrew it.
    pub fn would_be_withdrawn(
        &self,
        source: &str,
        subject: &str,
        visibility: &str,
        claim: &str,
    ) -> Result<bool> {
        self.is_withdrawn(&Fact {
            source: source.into(),
            subject: subject.into(),
            about: self.page_about(source, subject)?.map_or(0, |p| p.0),
            visibility: visibility.into(),
            text: claim.into(),
            ..Fact::default()
        })
    }
    /// The facts that this takes away.
    pub fn facts_withdrawn_by(&self, w: &Withdrawal) -> Result<Vec<(u64, Fact)>> {
        let subject = self.subject(&w.source, &w.subject)?;
        let mut all = Vec::new();
        for id in self.under(&fact_print(&self.names, &w.source, &w.fingerprint))? {
            if let Some(f) = self.get::<Fact>(id, 0)?
                && f.visibility == w.visibility
                && (w.subject == "*" || self.subject_of(&f)?.is(&subject))
            {
                all.push((id, f));
            }
        }
        Ok(all)
    }
    /// The notes that say that these words stay private.
    pub(crate) fn private_words(
        &self,
        source: &str,
        subject: &Subject,
        text: &str,
    ) -> Vec<Vec<u8>> {
        let print = fingerprint(text);
        let at = |s| self.names.hash(&["private fact", source, s, &print]);
        let names = subject.names.iter();
        names.map(|s| key(KEPT_PRIVATE, &[&at(s)])).collect()
    }
    pub(crate) fn stays_private(&self, f: &Fact, subject: &Subject) -> Result<bool> {
        for k in self.private_words(&f.source, subject, &f.text) {
            if self.found(&k)?.is_some() {
                return Ok(true);
            }
        }
        Ok(false)
    }
    fn called_now(&self, f: &Fact) -> Result<String> {
        Ok(self.get::<Page>(f.about, 0)?.map_or_else(|| f.about_whom().to_owned(), |p| p.slug))
    }
    pub(crate) fn is_on_private(&self, f: &Fact) -> Result<bool> {
        Ok(self.get::<Page>(f.page, 0)?.is_some_and(|p| p.is_private()))
    }
    /// Facts with these words about this, whatever their punctuation. `*` is everything.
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
}

/// An older state of a brain, and a newer one of the same.
pub(crate) struct Since<'a, A, B> {
    pub was: &'a Reader<A>,
    pub now: &'a Reader<B>,
    /// A number up to this one is the same page or fact in both. A store that was made again from Git has other numbers, and then this is 0.
    pub same_to: u64,
}
/// What the newer one says about a fact of the older one that it doesn't have any more.
pub enum Gone {
    Forgotten,
    /// Somebody asked to forget these words. It isn't known whether he meant this fact.
    Perhaps,
}
impl<A: Tables, B: Tables> Since<'_, A, B> {
    /// What a fact of the older one is about, with the pages whose numbers count. Without one, every name counts that either of them knows.
    fn about(&self, was: &Fact) -> Result<Subject> {
        let mut subject = self.was.subject_of(was)?;
        subject.pages.retain(|p| *p <= self.same_to);
        Ok(subject)
    }
    /// A fact of the older one as the newer one has it: under its number, or else those that say it about the same in the same source, on pages that as many can
    /// read as its own.
    pub fn as_now(&self, id: u64, was: &Fact) -> Result<Vec<(u64, Fact)>> {
        let words = exactly(&was.text);
        if let Some(f) = self.now.get::<Fact>(id, 0)?.filter(|f| id <= self.same_to && exactly(&f.text) == words) {
            return Ok(vec![(id, f)]);
        }
        let everybody = Subject { pages: BTreeSet::new(), names: ["*".to_owned()].into() };
        let (subject, on_private) = (self.about(was)?, self.was.is_on_private(was)?);
        let mut all = Vec::new();
        for (n, f) in self.now.facts_saying(&was.source, &was.text, &everybody)? {
            let page = self.now.get::<Page>(f.page, 0)?;
            let is_as_open = page.is_none_or(|p| p.deleted_at.is_none() && p.is_private() == on_private);
            if is_as_open && exactly(&f.text) == words && subject.is(&self.now.subject_of(&f)?) {
                all.push((n, f));
            }
        }
        Ok(all)
    }
    /// Whether one that is closed in both was forgotten in between: its row says so, or a withdrawal that is new. If that was for others, nobody can say.
    fn was_forgotten_closed(&self, was: &Fact, now: &Fact, about_it: &[&Withdrawal]) -> Result<Option<Gone>> {
        match (was.says_forgotten(), now.says_forgotten()) {
            (true, _) => return Ok(None),
            (false, true) => return Ok(Some(Gone::Forgotten)),
            (false, false) => {}
        }
        let readers = if now.is_private() || self.now.is_on_private(now)? { "private" } else { &now.visibility };
        let mut how = None;
        for w in about_it {
            if !self.was.is_withdrawn_in_file(w)? {
                if w.source == now.source && w.visibility == readers {
                    return Ok(Some(Gone::Forgotten));
                }
                how = Some(Gone::Perhaps);
            }
        }
        Ok(how)
    }
    /// The facts that the newer one doesn't have, and whose words somebody asked to forget, wherever they were then and whoever could read them.
    pub fn gone(&self) -> Result<Vec<(u64, Fact, Gone)>> {
        let mut withdrawn = BTreeMap::<_, Vec<_>>::new();
        for w in self.now.all_withdrawals()? {
            withdrawn.entry(w.fingerprint.clone()).or_default().push(w);
        }
        let mut all = Vec::new();
        self.was.scan::<Fact>((0, 0), None, |id, _, f| {
            let asked: Vec<_> = [fingerprint(&f.text), first_fingerprint(&f.text)].iter().filter_map(|p| withdrawn.get(p)).flatten().collect();
            let mut is_meant = self.was.is_withdrawn(&f)?;
            if !is_meant && asked.is_empty() {
                return Ok(true);
            }
            let (subject, mut about_it) = (self.about(&f)?, Vec::new());
            for w in asked {
                let (now, was) = (self.now.subject(&w.source, &w.subject)?, self.was.subject(&w.source, &w.subject)?);
                if w.subject == "*" || !subject.pages.is_disjoint(&now.pages) || [now, was].iter().any(|s| !s.names.is_disjoint(&subject.names)) {
                    is_meant = true;
                    about_it.push(w);
                }
            }
            let mut there = Vec::new();
            for (n, now) in self.as_now(id, &f)? {
                let is_closed = !now.expired_at.is_empty();
                if now.is_private() != f.is_private() || is_closed && f.expired_at.is_empty() {
                    continue;
                }
                let how = if is_closed { self.was_forgotten_closed(&f, &now, &about_it)? } else { None };
                if !matches!(how, Some(Gone::Forgotten)) {
                    there.push((n, now, how.is_none()));
                }
            }
            let name = self.was.called_now(&f)?;
            for (n, now, is_sure) in &there {
                if *is_sure && (*n == id && id <= self.same_to || self.now.called_now(now)? == name) {
                    return Ok(true);
                }
            }
            // Whoever has it there can also be somebody else who has that name now, or had it.
            all.push((id, f, if is_meant && there.is_empty() { Gone::Forgotten } else { Gone::Perhaps }));
            Ok(true)
        })?;
        Ok(all)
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
            if made.kind == Link::KIND
                && let Some(mut l) = self.r.get::<Link>(made.owner, made.id)?
            {
                l.origin = page;
                self.put(made.owner, made.id, &l)?;
            }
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
        // Links say a name. One to a deleted page is about the page that has the name now, but no concept was made from that one.
        for (was, how) in self.r.called_by(name)? {
            if how != Called::Deleted {
                continue;
            }
            for (from, id) in self.r.backlinks(was)? {
                if let Some(mut l) = self.r.get::<Link>(from, id)?.filter(|l| !is_input(l)) {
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
        let page = self.end_fact_alone(id, by, at, lsn)?;
        self.file_waits(page, lsn)
    }
    /// The same for a fact that its page's file doesn't have, so that file goes on as it was. Gives the page.
    pub(crate) fn end_fact_alone(
        &mut self,
        id: u64,
        by: (u64, &str),
        at: &str,
        lsn: u64,
    ) -> Result<u64> {
        let mut f = self.believed(id)?;
        (f.expired_at, f.superseded_by, f.updated_lsn) = (at.into(), by.0, lsn);
        end_by(&mut f, at);
        end_by(&mut f, by.1);
        self.put(id, 0, &f)?;
        Ok(f.page)
    }

    /// The fact as a save gives it. What it is on and about goes by the names the save gives, also if the caller took the row of another fact. A save doesn't lift the mark, neither of the same words about the same subject, nor of the page whose earlier name this one is on. `is_it` says which of them this one can be. Any other is a fact of its own: whoever says the same for everybody may not know of the private one, and must not find out.
    pub(crate) fn as_saved(
        &self,
        fact: &Fact,
        page: Option<(&str, u64)>,
        about: Option<&str>,
        is_it: &dyn Fn(u64, &Fact) -> bool,
    ) -> Result<Fact> {
        let subject = self.r.subject_said(fact, about)?;
        let mut same = self.r.facts_saying(&fact.source, &fact.text, &subject)?;
        same.retain(|s| is_it(s.0, &s.1));
        let was = page.map_or(Ok(false), |p| self.r.was_private(&fact.source, p.0))?;
        let mut f = Fact {
            about: 0,
            about_name: String::new(),
            on: String::new(),
            ..fact.clone()
        };
        if was || same.iter().any(|s| s.1.is_private()) || self.r.stays_private(fact, &subject)? {
            f.visibility = "private".into();
        }
        Ok(f)
    }
    /// `page` is the name it is written on and the page of that name, or 0.
    pub(crate) fn save_fact(
        &mut self,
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
        if let Some(about) = about {
            if f.subject.is_empty() {
                f.subject = about.into();
            }
            f.about_name = if f.subject == about { "" } else { about }.into();
        }
        for (i, id) in replaces.iter().enumerate() {
            let old = self.believed(*id)?;
            // Its page or its source can be what kept it closed.
            let left = page.is_none_or(|p| p.1 != old.page);
            let was = left && self.r.saved(old.page)?.is_some_and(|s| s.is_for_its_owner());
            let left = old.source != f.source;
            let was = was || left && self.access.read_by_one(&old.source).is_some();
            if was || old.is_private() {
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
        self.look_for_subject(&mut f)?;
        if self.r.is_withdrawn(&f)? {
            return refuse("fact_withdrawn");
        }

        let id = self.next("number")?;
        self.file_waits(f.page, lsn)?;
        self.fact_is_there(id, f)?;
        Ok(id)
    }
    /// Saves its row, and notes by what it's found.
    pub(crate) fn fact_is_there(&mut self, id: u64, mut f: Fact) -> Result<()> {
        self.look_for_subject(&mut f)?;
        self.put(id, 0, &f)?;
        for p in [f.page, f.about].into_iter().filter(|p| *p != 0) {
            self.note(&fact_of(p, id), 0)?;
        }
        for k in text_notes(&self.r.names, &f, id) {
            self.note(&k, 0)?;
        }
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
        self.made_from(made, &f.taken_from)
    }
    pub(crate) fn made_from_row<R: Row>(&mut self, owner: u64, id: u64, page: u64) -> Result<()> {
        let made = Made {
            kind: R::KIND,
            owner,
            id,
        };
        self.made_from_page(made, page)
    }
    pub(crate) fn look_for_subject(&self, f: &mut Fact) -> Result<()> {
        if f.about == 0 {
            let page = self.r.page_about(&f.source, f.about_whom())?;
            f.about = page.map_or(0, |p| p.0);
        }
        Ok(())
    }
    pub(crate) fn wait_for_subject(&mut self, id: u64, f: &Fact) -> Result<()> {
        if f.about == 0 {
            for name in names_of_subject(f.about_whom()) {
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
            for k in text_notes(&self.r.names, &f, id) {
                self.unnote(&k)?;
            }
            for p in [f.page, f.about] {
                self.unnote(&fact_of(p, id))?;
            }
        }
        self.drop_rows(id)
    }
    /// The page is purged. The facts on it go, and those that are only about it stay.
    pub(crate) fn purge_facts_of(&mut self, page: u64) -> Result<()> {
        for id in self.r.facts_of(page)? {
            let Some(f) = self.r.get::<Fact>(id, 0)? else {
                continue;
            };
            if f.page == page {
                self.drop_fact(id)?;
            }
        }
        self.leaves_facts_about(page)
    }
    /// Facts on other pages that are about this one aren't about it any more, but about whoever has its name.
    pub(crate) fn leaves_facts_about(&mut self, page: u64) -> Result<()> {
        for id in self.r.facts_of(page)? {
            let Some(mut f) = self.r.get::<Fact>(id, 0)?.filter(|f| f.page != page) else {
                continue;
            };
            self.unnote(&fact_of(page, id))?;
            f.about = 0;
            self.look_for_subject(&mut f)?;
            if f.about != 0 {
                self.note(&fact_of(f.about, id), 0)?;
            }
            self.put(id, 0, &f)?;
            self.wait_for_subject(id, &f)?;
        }
        Ok(())
    }
    /// A page that gets a name of its subject isn't what it's about.
    pub(crate) fn forgets_subject(&mut self, id: u64, f: &Fact) -> Result<()> {
        for name in names_of_subject(f.about_whom()) {
            let name = self.r.names.name(&f.source, &name);
            self.unnote(&key(FACT_ABOUT_NAME, &[&name, &id.to_be_bytes()]))?;
        }
        Ok(())
    }
    /// Removes every fact with these words, and refuses them from now on.
    pub(crate) fn withdraw_facts(
        &mut self,
        source: &str,
        subject: &str,
        text: &str,
        lsn: u64,
    ) -> Result<usize> {
        let subject = self.r.subject(source, subject)?;
        let print = exactly(text);
        let mut facts = self.r.facts_saying(source, text, &subject)?;
        facts.retain(|(_, f)| exactly(&f.text) == print);
        let notes = self.r.withdrawn(source, &subject, &print);
        for k in &notes {
            self.note(k, lsn)?;
        }
        for (id, f) in &facts {
            self.drop_fact(*id)?;
            self.file_waits(f.page, lsn)?;
        }
        Ok(facts.len())
    }
    /// What was withdrawn in the brain this is a copy of has no file. So the notes of these words go where their page goes.
    pub(crate) fn stay_withdrawn(
        &mut self,
        f: &Fact,
        whom: &Subject,
        to: &str,
        lsn: u64,
    ) -> Result<()> {
        let text = &f.text;
        for print in [exactly(text), fingerprint(text), first_fingerprint(text)] {
            for whom in (whom.names.iter().map(String::as_str)).chain(["*", SOMEBODY]) {
                let was = withdrawn(&self.r.names, &f.source, whom, &print);
                if self.r.found(&was)?.is_some() {
                    self.note_once(&withdrawn(&self.r.names, to, whom, &print), lsn.max(1))?;
                }
            }
        }
        Ok(())
    }
    /// A file says so, from a save or from Git.
    pub(crate) fn withdrawn_in_file(&mut self, w: &Withdrawal) -> Result<()> {
        for (id, _) in self.r.facts_withdrawn_by(w)? {
            self.drop_fact(id)?;
        }
        let at = self.r.withdrawal_at(&w.source, &w.path());
        self.note(&self.r.withdrawn_key(w, at), 0)?;
        self.put(STORE, at, w)
    }
    /// The file is gone, or its save was given up.
    pub(crate) fn not_withdrawn_in_file(&mut self, source: &str, path: &str) -> Result<()> {
        let at = self.r.withdrawal_at(source, path);
        if let Some(w) = self.r.get::<Withdrawal>(STORE, at)? {
            self.unnote(&self.r.withdrawn_key(&w, at))?;
        }
        self.drop_row::<Withdrawal>(STORE, at).map(|_| ())
    }

    pub(crate) fn add_entry(
        &mut self,
        page: u64,
        source: &str,
        entry: &TimelineEntry,
    ) -> Result<()> {
        let mut from = entry.taken_from.clone();
        let mut event_page = 0;
        if !entry.event.is_empty() {
            let page = self.r.page_meant(source, &entry.event, true)?;
            event_page = page.unwrap_or(0);
            if event_page == 0 {
                from.push(Origin {
                    source: source.into(),
                    slug: entry.event.clone(),
                    stays: false,
                });
            }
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

pub(crate) fn fact_of(page: u64, fact: u64) -> Vec<u8> {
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
