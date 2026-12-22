//! What an answer to "list every ..." may say about being complete.
//!
//! Only pages the caller may read are looked at, so nothing here can tell of others.

use crate::fuse::Entry;
use crate::gate::{Gate, Shown};
use crate::lookup;
use crate::{Answer, Ask, Row, Search, never_searched, shown_text};
use gbrain_records::rows::Page;
use gbrain_records::store::Result;
use gbrain_search::Pages;
use gbrain_steps::Outcome;
use gbrain_steps::day::{Span, Zone};
use gbrain_steps::list::{self, List};
use serde::Serialize;
use std::collections::{BTreeSet, HashMap};

/// Passages looked at for meetings that only a page of another type records. With more, it isn't known.
const ELSEWHERE: usize = 200;

/// Only in the answer to a question that asks for a list.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Listed {
    /// The set of pages that was looked through to its end.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub set: Option<String>,
    /// How many pages are in the set.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<usize>,
    /// How many of them are in this answer.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shown: Option<usize>,
    /// Why the answer isn't complete. Empty if it is.
    pub why: BTreeSet<&'static str>,
}

/// Every page of the set, in the order to show them.
pub struct Checked {
    pub pages: Vec<Shown>,
    of: String,
    why: BTreeSet<&'static str>,
}

impl Checked {
    pub fn numbers(&self) -> Pages {
        self.pages.iter().map(|(page, _)| *page).collect()
    }
}

impl Search<'_> {
    /// None if no set of pages is all of the list, or if none of them is there: nothing shows that a type nobody uses is the right one.
    pub(crate) fn check(&self, gate: &Gate, list: &List, zone: &Zone, within: &Pages, pages: &mut HashMap<u32, Option<Page>>) -> Result<Option<Checked>> {
        let Some(set) = &list.set else { return Ok(None) };
        let mut why = BTreeSet::new();
        let kinds: Vec<&str> = set.kinds.iter().map(String::as_str).collect();
        let mut wanted = if kinds.is_empty() { within.clone() } else { gate.of_kinds(&kinds) & within };
        if let Some(span) = &set.when {
            let Some(lookup) = self.lookup else { return Ok(None) };
            let dated = lookup.dated(&Span { from: None, to: None }, zone, &wanted);
            if self.usable(gate, &(&wanted - &dated), pages)?.next().is_some() {
                why.insert("undated_pages");
            }
            wanted = lookup.dated(span, zone, &wanted);
        }
        let mut rows: Vec<(Option<String>, String, String, Shown, String)> = self
            .usable(gate, &wanted, pages)?
            .map(|(number, p)| (lookup::date(p).map(String::from), p.source.clone(), p.slug.clone(), (number, p.text_lsn), p.kind.clone()))
            .collect();
        if rows.is_empty() {
            return Ok(None);
        }
        // The caller may read these too, but no search shows them.
        if wanted.iter().any(|n| pages[&n].as_ref().is_some_and(|p| p.frontmatter.get("quarantine").is_some())) {
            why.insert("quarantined_pages");
        }
        // Newest first, pages without a date last.
        rows.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| (&a.1, &a.2).cmp(&(&b.1, &b.2))));
        let types: BTreeSet<&str> = rows.iter().map(|r| r.4.as_str()).collect();
        let types = if kinds.is_empty() { String::new() } else { format!(" of type {}", types.into_iter().collect::<Vec<_>>().join(", ")) };
        if kinds.contains(&"meeting") && self.met_elsewhere(gate, set.when.as_ref(), zone, &(within - &wanted))? {
            why.insert("meetings_in_other_pages");
        }
        let when = set.when.map_or(String::new(), |span| format!(" dated {span}"));
        Ok(Some(Checked { of: format!("readable pages{types}{when}"), pages: rows.into_iter().map(|r| r.3).collect(), why }))
    }

    fn usable<'p>(&self, gate: &Gate, wanted: &Pages, pages: &'p mut HashMap<u32, Option<Page>>) -> Result<impl Iterator<Item = (u32, &'p Page)> + use<'p>> {
        for page in wanted {
            if let std::collections::hash_map::Entry::Vacant(e) = pages.entry(page) {
                e.insert(gate.page(page)?);
            }
        }
        let (pages, wanted) = (&*pages, wanted.clone());
        Ok(wanted.into_iter().filter_map(move |n| Some((n, pages[&n].as_ref().filter(|p| !never_searched(p))?))))
    }

    /// Whether a page that isn't in the set, from the same time, may record a meeting.
    fn met_elsewhere(&self, gate: &Gate, when: Option<&Span>, zone: &Zone, others: &Pages) -> Result<bool> {
        let others = match (when, self.lookup) {
            (Some(span), Some(lookup)) => lookup.dated(span, zone, others),
            _ => others.clone(),
        };
        let found = self.indexes.search_text(&list::meeting_words(), Some(&others), ELSEWHERE + 1)?;
        if found.hits.len() > ELSEWHERE {
            return Ok(true);
        }
        for hit in found.hits {
            let Some(page) = gate.page(hit.page)?.filter(|p| !never_searched(p)) else { continue };
            // An older text in the index says nothing about this one.
            let chunks = gate.chunks(hit.page)?;
            let now = if page.text_lsn == hit.text_lsn { chunks.get(hit.number as usize..).unwrap_or_default().iter().take(1).collect() } else { chunks.iter().collect::<Vec<_>>() };
            if now.into_iter().filter_map(|c| shown_text(c, gate.local())).any(list::records_a_meeting) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Whether a page is shown with one passage while another one, that isn't shown, has half of the question's words too.
    pub(crate) fn other_passages(&self, gate: &Gate, list: &List, rows: &[Row]) -> Result<bool> {
        for page in rows.iter().map(|r| r.citation.page).collect::<Pages>() {
            let shown: Vec<u32> = rows.iter().filter(|r| r.citation.page == page).map(|r| r.citation.chunk).collect();
            let fits = |text: &str| 2 * list.holds(text) >= list.words.len();
            if gate.chunks(page)?.iter().enumerate().any(|(n, c)| !shown.contains(&(n as u32)) && shown_text(c, gate.local()).is_some_and(fits)) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// A readable page that the limit kept out although it seems to belong: an answer, or a passage with half of the question's words. If no
    /// passage that is shown has half, any page left out may belong.
    pub(crate) fn left_out(&self, gate: &Gate, list: &List, ranked: &[Entry], rows: &[Row], outcome: Option<&Outcome>) -> Result<Option<Shown>> {
        let shown: Pages = rows.iter().map(|r| r.citation.page).collect();
        let half = |text: &str| 2 * list.holds(text) >= list.words.len();
        let any = !rows.iter().any(|r| half(&r.text));
        for e in ranked.iter().filter(|e| !shown.contains(e.page)) {
            if any || outcome.is_some_and(|o| o.answers.iter().any(|a| a.page == e.page)) {
                return Ok(Some((e.page, e.text_lsn)));
            }
            let chunks = gate.chunks(e.page)?;
            if chunks.get(e.chunk as usize).and_then(|c| shown_text(c, gate.local())).is_some_and(half) {
                return Ok(Some((e.page, e.text_lsn)));
            }
        }
        Ok(None)
    }
}

impl Answer {
    /// Says whether this is the whole list. Comes last: it goes by what is really in the answer.
    pub(crate) fn settle(&mut self, checked: Option<Checked>, missing: &[&'static str], ask: &Ask) {
        let mut listed = Listed::default();
        match checked {
            Some(checked) => {
                let set = checked.numbers();
                self.results.iter_mut().for_each(|r| r.listed = set.contains(r.citation.page));
                let shown = self.results.iter().filter(|r| r.listed).map(|r| r.citation.page).collect::<Pages>().len() as usize;
                listed = Listed { set: Some(checked.of), total: Some(checked.pages.len()), shown: Some(shown), why: checked.why };
                if ask.offset + ask.limit < checked.pages.len() || ask.offset == 0 && shown < checked.pages.len() {
                    listed.why.insert("limit");
                }
            }
            None => {
                listed.why.insert("no_checked_set");
            }
        }
        listed.why.extend(missing);
        if ask.offset > 0 {
            listed.why.insert("offset");
        }
        if !self.finished {
            listed.why.insert("not_finished");
        }
        self.complete = Some(listed.why.is_empty());
        self.list = Some(listed);
    }

    /// The brain kept changing under the question. What was counted may no longer be so.
    pub(crate) fn unfinished(&mut self) {
        self.finished = false;
        if self.list.is_some() {
            self.complete = Some(false);
            self.list = Some(Listed { why: ["no_checked_set", "not_finished"].into(), ..Listed::default() });
            self.results.iter_mut().for_each(|r| r.listed = false);
        }
    }
}
