//! Pages that say which pages they were made from: an atom in `source_slug`, an event of the chronicle in `event.depth`, any page in `derived_from`, and a
//! concept by its links to atoms. While one of those is marked private, only its owner reads what was made from it. Nothing is written into the page:
//! `Saved::closed` says it, so it's readable again once the mark is gone. The same goes for atoms, questions and concepts that don't say who may read them.
//! Shipped GBrain works the same out in `src/core/search/private-visibility.ts`.

use crate::change::{names_of, stay_private};
use crate::rows::{Link, Loading, Page};
use crate::saved::Saved;
use crate::slug::{slug, space, without_ending};
use crate::store::{Name, Names, NAMED_ORIGIN, Reader, Result, STORE, Tables, Writer, key};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

/// Pages that have to be looked at before the change is done.
#[derive(Default)]
pub(crate) struct Unsettled {
    made: BTreeSet<u64>,
    origins: BTreeMap<u64, Was>,
}
/// Every name that an origin had since the change began, and the concepts that linked to it.
#[derive(Default)]
struct Was {
    is_private: bool,
    is_closed: bool,
    names: BTreeSet<Name>,
    concepts: BTreeSet<u64>,
}

struct Origins {
    names: Vec<String>,
    /// The last one is where an event of the chronicle was read. If that isn't there or is only closed, it closes the event too.
    is_event: bool,
    /// An event that doesn't say where it was read.
    is_lost: bool,
}
/// What YAML makes of a name without quotes: a number, or in a brain that was copied a date with the time.
const MIDNIGHT: &str = "T00:00:00.000Z";
fn word(v: &Value) -> Option<String> {
    v.as_str().map(|s| s.strip_suffix(MIDNIGHT).unwrap_or(s).into()).or_else(|| v.as_number().map(ToString::to_string))
}
/// `path` with its percent codes read. One that is no good UTF-8, or a zero, stays as it is.
fn decoded(path: &str) -> String {
    let (mut out, mut rest) = (String::new(), path);
    while let Some(at) = rest.find('%') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        let mut bytes = Vec::new();
        while let Some(b) = rest.strip_prefix('%').and_then(|r| r.get(..2)).filter(|r| r.bytes().all(|b| b.is_ascii_hexdigit())).and_then(|r| u8::from_str_radix(r, 16).ok()).filter(|b| *b != 0) {
            bytes.push(b);
            rest = &rest[3..];
        }
        for part in bytes.utf8_chunks() {
            out.push_str(part.valid());
            out.extend(part.invalid().iter().map(|b| format!("%{b:02x}")));
        }
        if let Some(more) = rest.strip_prefix('%') {
            out.push('%');
            rest = more;
        }
    }
    out + rest
}
/// The paths that a link says which is all of `entry`, as Obsidian and Markdown editors write one: `[[page|Title]]`, which YAML reads as a list in a list if it has no
/// quotes, or `[Title](../folder/page.md)`. Without what comes after the page. There are two if a Markdown link starts with a folder's name: from the page's own folder and
/// from the top. Shipped GBrain reads the same in `src/core/search/declared-origins.ts`.
fn linked(page: &Page, entry: &Value) -> Vec<String> {
    read_link(page, entry).unwrap_or_default()
}
fn read_link(page: &Page, entry: &Value) -> Option<Vec<String>> {
    let bare = |mut v: &Value| {
        while let Some([one @ Value::Array(_)]) = v.as_array().map(|a| &a[..]) {
            v = one;
        }
        Some(v.as_array()?.iter().map(word).collect::<Option<Vec<_>>>()?.join(", "))
    };
    let text = entry.as_str().map(|s| s.trim_matches(space)).unwrap_or_default();
    let quoted = text.strip_prefix("[[").and_then(|t| t.strip_suffix("]]")).filter(|t| !t.contains(['[', ']']));
    let wiki = quoted.map(String::from).or_else(|| bare(entry));
    let (target, is_near) = if let Some(inner) = wiki {
        (inner.split(['|', '#']).next()?.trim_end_matches('\\').to_owned(), false)
    } else {
        let (_, to) = text.strip_prefix('[')?.strip_suffix(')')?.rsplit_once("](")?;
        let to = to.trim_start_matches(space);
        let to = to.strip_prefix('<').map_or_else(|| to.split(space).next(), |t| t.split_once('>').map(|t| t.0))?;
        (decoded(to.split(['#', '?']).next()?), true)
    };
    let target = target.trim_matches(space);
    let own = target.strip_prefix(&*page.source).and_then(|t| t.strip_prefix(':')).unwrap_or(target);
    let file = without_ending(own).unwrap_or(own);
    let (mut rest, mut up, mut is_here) = (file, 0, is_near && !file.contains('/'));
    while let Some((n, more)) = ["../", "./", "/"].iter().enumerate().find_map(|(n, p)| Some((n, rest.strip_prefix(p)?))) {
        is_here |= n < 2;
        up += usize::from(n == 0);
        rest = more;
    }
    if rest.is_empty() || rest.contains(':') {
        return None;
    }
    let mut folders: Vec<&str> = page.slug.split('/').collect();
    folders.truncate(folders.len().saturating_sub(1 + up));
    folders.push(rest);
    let near = folders.join("/");
    let top = || rest.to_owned();
    Some(if is_here { vec![near] } else if is_near && !file.starts_with('/') { vec![top(), near] } else { vec![top()] })
}
fn origins_of(page: &Page) -> Origins {
    let f = &page.frontmatter;
    let declared = match &f["derived_from"] {
        Value::Array(all) => &all[..],
        one => std::slice::from_ref(one),
    };
    let mut names: Vec<String> = declared.iter().filter_map(word).collect();
    if page.kind == "atom" {
        names.extend(f["source_slug"].as_str().map(String::from));
    }
    let mut names: Vec<String> = names.into_iter().map(|n| n.strip_suffix(".md").map(String::from).unwrap_or(n)).collect();
    for path in declared.iter().flat_map(|e| linked(page, e)) {
        names.extend([path.to_lowercase(), slug(&path)]);
    }
    let depth = f["event"]["depth"].as_str();
    let by_chronicle = || f["captured_via"].as_str().is_some_and(|v| v.starts_with("life-chronicle:"));
    let is_chronicle = page.kind == "event" && by_chronicle();
    names.extend(depth.filter(|_| is_chronicle).map(String::from));
    Origins { names, is_event: is_chronicle && depth.is_some(), is_lost: is_chronicle && depth.is_none() }
}
fn notes_of(names: &Names, page: &Page) -> BTreeSet<Name> {
    origins_of(page).names.iter().map(|n| names.name(&page.source, n)).collect()
}
fn is_concept(page: &Page) -> bool {
    page.kind == "concept" && !page.frontmatter["synthesized_by"].is_null()
}
/// GBrain makes these from other pages. One that doesn't say who may read it is read by its owner alone, because nobody knows what is in it.
fn says_nothing(page: &Page) -> bool {
    is_for_owner_unsaid(&page.kind, &page.frontmatter)
}
/// The same of what a page said before.
pub(crate) fn is_for_owner_unsaid(kind: &str, fields: &Value) -> bool {
    let is_made = ["atom", "question"].contains(&kind) || kind == "concept" && !fields["synthesized_by"].is_null();
    is_made && fields["visibility"].is_null()
}
pub(crate) fn is_input(l: &Link) -> bool {
    l.source == "concept-provenance" && l.kind == "synthesized_from"
}

impl<T: Tables> Reader<T> {
    fn is_closed_by_names(&self, id: u64, page: &Page, deep: bool) -> Result<bool> {
        let Origins { names, is_event, is_lost } = origins_of(page);
        if is_lost {
            return Ok(true);
        }
        for (n, slug) in names.iter().enumerate() {
            let is_depth = is_event && n + 1 == names.len();
            // All that had the name, also deleted ones and those that were renamed since: it can be made from any of them.
            let all = self.called(&page.source, slug)?;
            if all.is_empty() && (is_depth || self.was_private(&page.source, slug)?) {
                return Ok(true);
            }
            for (p, _) in all.into_iter().filter(|p| p.0 != id) {
                let Some(origin) = self.get::<Page>(p, 0)? else { continue };
                if origin.is_private() || deep && is_depth && (says_nothing(&origin) || self.is_closed_by_names(p, &origin, false)?) {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }
    /// Whether only its owner reads it, although it has no mark of its own.
    pub fn is_closed_with_another(&self, id: u64) -> Result<bool> {
        Ok(self.saved(id)?.is_some_and(|s| s.closed && !s.private))
    }
    /// The same of a text that this page has or had. The number is 0 if the page is known no more.
    pub fn is_closed(&self, id: u64, page: &Page) -> Result<bool> {
        if says_nothing(page) || self.is_closed_by_names(id, page, true)? {
            return Ok(true);
        }
        if id != 0 && is_concept(page) {
            for (_, l) in self.children::<Link>(id)?.into_iter().filter(|l| is_input(&l.1)) {
                if let Some(input) = self.get::<Page>(l.to, 0)?
                    && (input.is_private() || input.kind == "atom" && says_nothing(&input) || self.is_closed_by_names(l.to, &input, false)?)
                {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }
    /// It and all pages it was made from, and what those were made from, whether they close it or not. While none of them changes, nothing about who reads this page does.
    pub fn lineage(&self, id: u64) -> Result<BTreeSet<u64>> {
        let (mut all, mut left) = (BTreeSet::from([id]), vec![id]);
        while let Some(at) = left.pop() {
            let Some(page) = self.get::<Page>(at, 0)? else { continue };
            let mut found: Vec<u64> = (self.children::<Link>(at)?.iter()).filter(|(_, l)| is_input(l)).map(|(_, l)| l.to).collect();
            for slug in origins_of(&page).names {
                found.extend(self.called(&page.source, &slug)?.iter().map(|c| c.0));
            }
            left.extend(found.into_iter().filter(|p| all.insert(*p)));
        }
        Ok(all)
    }
    fn concepts_from(&self, atom: u64) -> Result<BTreeSet<u64>> {
        let mut all = BTreeSet::new();
        for (from, id) in self.backlinks(atom)? {
            if self.get::<Link>(from, id)?.is_some_and(|l| is_input(&l)) {
                all.insert(from);
            }
        }
        Ok(all)
    }
}

impl Writer<'_> {
    /// Before the page's row in `Saved` and its links go. `None` is no page.
    pub(crate) fn origin_changes(&mut self, id: u64, old: Option<&Page>, new: Option<&Page>) -> Result<()> {
        let had = old.map(|p| notes_of(&self.r.names, p)).unwrap_or_default();
        let has = new.map(|p| notes_of(&self.r.names, p)).unwrap_or_default();
        for n in had.difference(&has) {
            self.unnote(&key(NAMED_ORIGIN, &[n, &id.to_be_bytes()]))?;
        }
        for n in has.difference(&had) {
            self.note(&key(NAMED_ORIGIN, &[n, &id.to_be_bytes()]), 0)?;
        }
        let was_closed = self.r.saved(id)?.is_some_and(|s| s.closed);
        if new.is_some_and(|p| is_concept(p) || says_nothing(p) || origins_of(p).is_lost) || !has.is_empty() || was_closed {
            self.unsettled.made.insert(id);
        }
        let names = |p: &Page| names_of(p).map(|n| self.r.names.name(&p.source, n)).collect::<BTreeSet<_>>();
        let says = |p: &Page| (p.is_private(), p.deleted_at.is_some(), names(p));
        let (old_says, new_says) = (old.map(says), new.map(says));
        if old_says == new_says {
            return Ok(());
        }
        let is_atom = [old, new].iter().flatten().any(|p| p.kind == "atom");
        let concepts = if is_atom { self.r.concepts_from(id)? } else { BTreeSet::new() };
        let was = self.unsettled.origins.entry(id).or_default();
        was.is_private |= old.is_some_and(Page::is_private);
        was.is_closed |= was_closed;
        was.names.extend([old_says, new_says].into_iter().flatten().flat_map(|s| s.2));
        was.concepts.extend(concepts);
        Ok(())
    }
    /// The last thing in every change.
    pub(crate) fn settle_made_from(&mut self) -> Result<()> {
        loop {
            let Unsettled { mut made, origins } = std::mem::take(&mut self.unsettled);
            if made.is_empty() && origins.is_empty() {
                return Ok(());
            }
            for (origin, was) in origins {
                let mut from_it = was.concepts.clone();
                for n in &was.names {
                    from_it.extend(self.r.under(&key(NAMED_ORIGIN, &[n]))?);
                }
                let there = self.r.get::<Page>(origin, 0)?;
                for id in from_it {
                    if !((was.is_private || was.is_closed) && self.stays_closed(id, origin, there.as_ref(), &was)?) {
                        made.insert(id);
                    }
                }
            }
            for id in made {
                let Some(page) = self.r.get::<Page>(id, 0)? else { continue };
                let (closed, Some(was)) = (self.r.is_closed(id, &page)?, self.r.saved(id)?) else { continue };
                if was.closed == closed {
                    continue;
                }
                self.put_saved(id, Some(Saved { closed, ..was }))?;
                // What was made from this one goes by that as well.
                let names = names_of(&page).map(|n| self.r.names.name(&page.source, n)).collect();
                let concepts = if page.kind == "atom" { self.r.concepts_from(id)? } else { BTreeSet::new() };
                self.unsettled.origins.insert(id, Was { names, concepts, ..Was::default() });
            }
        }
    }
    /// What it was made from is purged, or isn't found by the name any more, so nobody can open it for this page. So this one gets the mark itself, and its owner can
    /// take it off. Shipped GBrain does that before it purges a page (`src/core/repair/origin-carry.ts`).
    fn stays_closed(&mut self, id: u64, from: u64, origin: Option<&Page>, was: &Was) -> Result<bool> {
        let Some(page) = self.r.get::<Page>(id, 0)?.filter(|p| !p.is_private()) else { return Ok(false) };
        if !self.r.saved(id)?.is_some_and(|s| s.closed) {
            return Ok(false);
        }
        let is_input_yet = self.r.children::<Link>(id)?.iter().any(|(_, l)| is_input(l) && l.to == from);
        let is_found = |o: &Page| {
            let named = notes_of(&self.r.names, &page);
            names_of(o).any(|n| named.contains(&self.r.names.name(&o.source, n))) || is_input_yet
        };
        if origin.is_some_and(is_found) || !was.is_private && self.r.is_closed(id, &page)? || self.r.get::<Loading>(STORE, 0)?.is_some() {
            return Ok(false);
        }
        let mut new = page.clone();
        stay_private(&mut new);
        self.only_here()?;
        let saving = std::mem::replace(&mut self.saving, false);
        self.save_page(id, Some(&page), &new)?;
        self.saving = saving;
        Ok(true)
    }
    /// For a brain from before this was noted.
    pub(crate) fn note_origins(&mut self) -> Result<()> {
        let mut all = Vec::new();
        self.r.scan::<Page>((0, 0), None, |id, _, page| {
            let Origins { names, is_lost, .. } = origins_of(&page);
            if !names.is_empty() || is_lost || is_concept(&page) || says_nothing(&page) {
                all.push((id, page));
            }
            Ok(true)
        })?;
        for (id, page) in all {
            self.origin_changes(id, None, Some(&page))?;
        }
        Ok(())
    }
}
