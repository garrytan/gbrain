//! The pages that `kinds`, `since` and `until` ask for: how many there are, and whether an answer has them all.
//!
//! Only pages the caller may read are looked at, so nothing here can tell of others.

use crate::gate::Gate;
use crate::{Answer, Ask, Search};
use gbrain_records::store::{Error, Result};
use gbrain_search::Pages;
use gbrain_steps::day::Span;
use serde::Serialize;
use std::collections::BTreeSet;

/// Only in the answer to a request that names types or dates.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Listed {
    /// What was asked for, in words.
    pub set: String,
    /// How many pages are in the set.
    pub total: usize,
    /// How many of them are in this answer.
    pub shown: usize,
    /// Why the answer isn't complete. Empty if it is.
    pub why: BTreeSet<&'static str>,
}

impl Search<'_> {
    /// The pages to search or list, and what is known of them. Without types or dates, that is every page the caller may read.
    pub(crate) fn set(&self, gate: &Gate, ask: &Ask) -> Result<(Pages, Option<Listed>)> {
        let mut pages = gate.within().clone();
        let mut why = BTreeSet::new();
        let span = Span { from: ask.since, to: ask.until };
        let dated = span.from.is_some() || span.to.is_some();
        if ask.kinds.is_empty() && !dated {
            return Ok((pages, None));
        }
        let mut set = "readable pages".to_owned();
        if !ask.kinds.is_empty() {
            let of = |kind: &String| gate.of_kinds(&[kind]) & gate.within();
            pages = ask.kinds.iter().map(of).fold(Pages::new(), |all, p| all | p);
            if ask.kinds.iter().any(|kind| of(kind).is_empty()) {
                why.insert("no_such_type");
            }
            set += &format!(" of type {}", ask.kinds.join(" or "));
        }
        let Some(lookup) = self.lookup else { return Err(Error::Refused("types_and_dates_need_the_lookup".into())) };
        pages -= lookup.never_searched(&pages);
        if dated {
            if !pages.is_subset(&lookup.dated(&Span { from: None, to: None }, &ask.zone, &pages)) {
                why.insert("undated_pages");
            }
            pages = lookup.dated(&span, &ask.zone, &pages);
            set += &format!(" dated {span}");
            let made = lookup.by_when_made(&pages).len();
            if made > 0 {
                set += &format!(" ({made} without a date of their own, by the day they were made)");
            }
        }
        let total = pages.len() as usize;
        Ok((pages, Some(Listed { set, total, shown: 0, why })))
    }
}

impl Answer {
    /// Says whether every page of the set is here. Comes last: it goes by what is really in the answer.
    pub(crate) fn settle(&mut self, listed: Option<Listed>, ask: &Ask) {
        let Some(mut listed) = listed else { return };
        listed.shown = self.results.iter().map(|r| r.citation.page).collect::<Pages>().len() as usize;
        if ask.offset > 0 {
            listed.why.insert("offset");
        }
        if !ask.lists() && listed.shown < listed.total {
            listed.why.insert("best_only");
        } else if ask.offset + ask.limit < listed.total {
            listed.why.insert("limit");
        }
        if !self.finished {
            listed.why.insert("not_finished");
        }
        self.complete = Some(listed.why.is_empty());
        self.list = Some(listed);
    }
}
