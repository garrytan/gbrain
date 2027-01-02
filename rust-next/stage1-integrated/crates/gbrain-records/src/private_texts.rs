//! A private page's name is free again once the page is gone, and what it said stays private. So the store knows the lines of what the private pages of a
//! name have said, also after it was made again. Only the user says that a page is private: another text under the name is as open as its file says.

use crate::rows::{Body, Page, PrivateLine, PrivateTexts};
use crate::store::{Reader, Result, STORE, Tables, Writer};
use std::borrow::Borrow;
use std::collections::BTreeSet;

type Lines = BTreeSet<u64>;

impl PrivateTexts {
    /// For each text, how many of its lines are here, and how many it has.
    fn compared(&self, here: &Lines) -> Vec<(i64, i64)> {
        let mut all = vec![(0, 0); self.count as usize + 1];
        for l in &self.lines {
            let is_here = i64::from(here.contains(&l.line));
            for (at, by) in [(l.from, 1), (l.to, -1)] {
                let a = &mut all[at as usize];
                *a = (a.0 + by * is_here, a.1 + by);
            }
        }
        let (mut has, mut needs) = (0, 0);
        for a in &mut all {
            (has, needs) = (has + a.0, needs + a.1);
            *a = (has, needs);
        }
        all.pop();
        all
    }
    /// At least half of one text, as for a file that somebody moved and changed.
    fn are_in(&self, here: &Lines) -> bool {
        let is_in = |&(has, needs): &(i64, i64)| has > 0 && has * 2 >= needs;
        self.compared(here).iter().any(is_in)
    }
    /// Whether it wasn't there yet.
    fn add(&mut self, text: &Lines) -> bool {
        let all = i64::try_from(text.len()).unwrap_or(i64::MAX);
        if self.compared(text).contains(&(all, all)) {
            return false;
        }
        let (n, mut new) = (self.count, text.clone());
        self.count += 1;
        for l in self.lines.iter_mut().filter(|l| l.to == n) {
            if new.remove(&l.line) {
                l.to += 1;
            }
        }
        let new = new.into_iter().map(|line| PrivateLine {
            line,
            from: n,
            to: n + 1,
        });
        self.lines.extend(new);
        true
    }
    fn each(&self) -> Vec<Lines> {
        let mut all = vec![Lines::new(); self.count as usize];
        for l in &self.lines {
            for text in &mut all[l.from as usize..l.to as usize] {
                text.insert(l.line);
            }
        }
        all
    }
    /// Without the texts that `is_open` holds for.
    fn without(&self, is_open: impl Fn((i64, i64)) -> bool, here: &Lines) -> Self {
        let mut left = Self {
            source: self.source.clone(),
            slug: self.slug.clone(),
            next: self.next,
            ..Self::default()
        };
        for (text, how) in self.each().iter().zip(self.compared(here)) {
            if !is_open(how) {
                left.add(text);
            }
        }
        left
    }
}

/// A line that only gives a page its form says nothing: many pages have the same.
fn says_something(line: &str, next: Option<&&str>) -> bool {
    let is_form = |l: &str| !l.contains(char::is_alphanumeric);
    let is_head = line.starts_with('|') && next.is_some_and(|n| n.starts_with('|') && is_form(n));
    !line.starts_with('#') && !line.starts_with("<!--") && !is_form(line) && !is_head
}

impl<T: Tables> Reader<T> {
    fn private_texts_at(&self, source: &str, slug: &str) -> u64 {
        self.id_of(&["private texts", source, slug])
    }
    fn private_texts(&self, source: &str, slug: &str) -> Result<Option<PrivateTexts>> {
        self.get(STORE, self.private_texts_at(source, slug))
    }
    fn line(&self, how: &str, line: &str) -> u64 {
        let all = self.names.hash(&[how, line]);
        u64::from_le_bytes(all[..8].try_into().expect("8 of 16 bytes"))
    }
    /// All of its lines, and those that count when somebody puts it back.
    fn lines(&self, page: &Page, body: &Body) -> (Lines, Lines) {
        let lines = body.truth.lines().chain(body.timeline.lines());
        let lines: Vec<&str> = lines.map(str::trim).filter(|l| !l.is_empty()).collect();
        let of = |l: &&str| self.line("private line", l);
        let mut all: Lines = lines.iter().map(of).collect();
        let says = lines.iter().enumerate();
        let says = says.filter(|(n, l)| says_something(l, lines.get(n + 1)));
        let mut counts: Lines = says.map(|(_, l)| of(l)).collect();
        if counts.is_empty() {
            counts.clone_from(&all);
        }
        let fields = page.frontmatter.as_object().into_iter().flatten();
        let fields = fields.filter(|f| f.0 != "visibility");
        let fields: Lines = fields
            .map(|(k, v)| self.line("private field", &format!("{k}: {v}")))
            .collect();
        if counts.is_empty() {
            counts.clone_from(&fields);
        }
        all.extend(fields);
        (all, counts)
    }
    /// Whether a private page of this name says half of this or more, or has said it.
    pub fn is_private_text(
        &self,
        source: &str,
        slug: &str,
        page: &Page,
        body: &Body,
    ) -> Result<bool> {
        let there = self.private_texts(source, slug)?;
        Ok(there.is_some_and(|t| t.are_in(&self.lines(page, body).0)))
    }
    /// Whether a text that doesn't say that it's private is so all the same under this name, because a private page of that name has said it.
    pub fn was_private_text(
        &self,
        source: &str,
        slug: &str,
        page: &Page,
        body: &Body,
    ) -> Result<bool> {
        let Some(there) = self.private_texts(source, slug)? else {
            return self.was_private(source, slug);
        };
        Ok(there.next && self.page_at(source, slug)?.is_none()
            || there.are_in(&self.lines(page, body).0))
    }
    /// Whether a private page of this name said anything that isn't open by now, for a text that can't be compared with it.
    pub fn has_private_texts(&self, source: &str, slug: &str) -> Result<bool> {
        let there = self.private_texts(source, slug)?;
        Ok(there.is_some_and(|t| !t.lines.is_empty()) || self.was_private(source, slug)?)
    }
}

impl Writer<'_> {
    pub(crate) fn private_texts_now(&self, source: &str, slug: &str) -> Result<PrivateTexts> {
        let there = self.r.private_texts(source, slug)?;
        Ok(there.unwrap_or_else(|| PrivateTexts {
            source: source.into(),
            slug: slug.into(),
            ..PrivateTexts::default()
        }))
    }
    pub(crate) fn private_texts_again<T: Borrow<PrivateTexts>>(&mut self, all: &[T]) -> Result<()> {
        for t in all {
            let mut t = t.borrow().clone();
            // Nothing outside its texts, whoever wrote this.
            t.lines.retain(|l| l.from < l.to && l.to <= t.count);
            self.put(STORE, self.r.private_texts_at(&t.source, &t.slug), &t)?;
        }
        Ok(())
    }
    /// A page that is loaded again says it again.
    pub(crate) fn forget_private_text(&mut self, source: &str, slug: &str) -> Result<()> {
        self.unnote(&self.r.private_name(source, slug))?;
        let at = self.r.private_texts_at(source, slug);
        self.drop_row::<PrivateTexts>(STORE, at).map(|_| ())
    }
    fn change_private_texts(
        &mut self,
        source: &str,
        slug: &str,
        change: impl FnOnce(&mut PrivateTexts),
    ) -> Result<()> {
        let old = self.r.private_texts(source, slug)?;
        let mut new = old.clone().unwrap_or_default();
        (new.source, new.slug) = (source.into(), slug.into());
        change(&mut new);
        if old.as_ref() == Some(&new) {
            return Ok(());
        }
        self.put(STORE, self.r.private_texts_at(source, slug), &new)?;
        // The log has what a save said, and what it opened.
        if self.saving {
            Ok(())
        } else {
            self.only_here()
        }
    }
    /// Whatever gets this name next is private.
    pub(crate) fn stays_private(&mut self, source: &str, name: &str) -> Result<()> {
        self.note_once(&self.r.private_name(source, name), 1)?;
        self.change_private_texts(source, name, |t| t.next = true)
    }
    /// A private page of this name says this, or has said it.
    pub(crate) fn said_in_private(
        &mut self,
        source: &str,
        name: &str,
        page: &Page,
        body: &Body,
    ) -> Result<()> {
        let text = self.r.lines(page, body).1;
        self.note_once(&self.r.private_name(source, name), 1)?;
        self.change_private_texts(source, name, |t| {
            t.add(&text);
        })
    }
    /// The page that was to be private is there, so the next one is as open as it says.
    pub(crate) fn has_come(&mut self, source: &str, name: &str) -> Result<()> {
        self.change_private_texts(source, name, |t| t.next = false)
    }
    /// What was private under the one name is so under the other too: its page went there.
    pub(crate) fn private_texts_go(
        &mut self,
        (source, slug): (&str, &str),
        (to, new_slug): (&str, &str),
    ) -> Result<()> {
        let Some(there) = self.r.private_texts(source, slug)? else {
            return Ok(());
        };
        self.change_private_texts(to, new_slug, |t| {
            for text in there.each() {
                t.add(&text);
            }
        })?;
        self.only_here()
    }
    /// Whoever owns this text has opened it under this name. What the page said before and doesn't say any more stays private.
    pub(crate) fn opened_text(
        &mut self,
        source: &str,
        name: &str,
        page: &Page,
        body: &Body,
    ) -> Result<()> {
        let here = self.r.lines(page, body).0;
        self.without_texts(source, name, &here, |(has, needs)| {
            has > 0 && has * 2 >= needs
        })
    }
    /// It was purged. The words that never come back are known in another way, and whoever says others opens nothing with that.
    pub(crate) fn purged_text_of(
        &mut self,
        source: &str,
        name: &str,
        page: &Page,
        body: &Body,
    ) -> Result<()> {
        let here = self.r.lines(page, body).1;
        let all = i64::try_from(here.len()).unwrap_or(i64::MAX);
        self.without_texts(source, name, &here, |how| how == (all, all))
    }
    fn without_texts(
        &mut self,
        source: &str,
        name: &str,
        here: &Lines,
        is_open: impl Fn((i64, i64)) -> bool,
    ) -> Result<()> {
        if self.r.private_texts(source, name)?.is_none() {
            return Ok(());
        }
        self.change_private_texts(source, name, |t| {
            *t = t.without(is_open, here);
            t.next = false;
        })
    }
}
