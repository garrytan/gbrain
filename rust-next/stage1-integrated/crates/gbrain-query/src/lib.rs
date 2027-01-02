//! Answers a question from a brain: keyword and vector search over the pages the caller may read, combined, each result with its citation.
//!
//! `query` is the whole of it. `Gate` is the permission check that it, and every stage added to it, goes through.

#![forbid(unsafe_code)]

pub mod back;
pub mod backup;
pub mod brain;
pub mod cards;
pub mod catalog;
pub mod copy;
pub mod embed;
mod filed;
pub mod fuse;
pub mod gate;
pub mod links;
pub mod list;
pub mod lookup;
pub mod recall;
pub mod records;
pub mod rerank;
mod since;
pub mod sources;
pub mod steps;

use fuse::{Arm, Entry, Ranked, Vote, alike, fuse};
use gate::Gate;
use steps::Seen;
use gbrain_records::access::Caller;
use gbrain_records::rows::Page;
use gbrain_records::store::{Error, Result, Store};
use gbrain_search::{Found, Hit, Indexes, Pages, words};
use gbrain_steps::day::{Day, Zone};
use gbrain_steps::called::{self, Called};
use lookup::Lookup;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::time::Instant;

/// The chunk number a page's title is indexed under.
pub const TITLE: u32 = u32::MAX;
/// Each list gives at least this many pages to combine, so a small limit doesn't change the order.
const POOL_LEAST: usize = 50;
pub const LIMIT_MOST: usize = 100;
/// So many replaced facts are shown with a page.
const REPLACED: usize = 5;
const OFFSET_MOST: usize = 10 * LIMIT_MOST;
/// How often a question is asked while what it reads changes under it. After that the answer is empty, and says why.
const TRIES: usize = 4;
/// The most pages with one title that come first when the question is that title.
const ONE_TITLE: usize = 3;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    /// Keyword and vector search, combined.
    #[default]
    Hybrid,
    Keyword,
    Vector,
    /// Nothing could be searched.
    None,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Ask {
    /// The words to look for. Empty: every page of `kinds`, `since` and `until`, the newest first.
    pub text: String,
    /// The question's embedding, from the model that made the column's.
    pub vector: Option<Vec<f32>>,
    /// Why there is no embedding, if the host knows.
    pub vector_missing: Option<String>,
    pub column: String,
    pub mode: Mode,
    pub limit: usize,
    pub offset: usize,
    /// Only pages of these types.
    pub kinds: Vec<String>,
    /// Only pages about a day from this one on, in the caller's time zone.
    pub since: Option<Day>,
    /// Only pages about a day up to and with this one.
    pub until: Option<Day>,
    pub zone: Zone,
    /// The stages that may run, of `steps::STAGES`. None is all of them.
    pub stages: Option<Vec<String>>,
    /// The host has a model that reads the first results again. None is none.
    pub rerank: Option<rerank::Rerank>,
}

impl Ask {
    /// Nothing is searched: the caller wants every page of a set.
    fn lists(&self) -> bool {
        self.text.trim().is_empty()
    }
}

/// Something that didn't run, or may have left results out. Stages are named as in `DEGRADED_STAGES` of `src/core/types.ts`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Degraded {
    pub stage: &'static str,
    pub reason: String,
}

/// Where the time went, in microseconds.
#[derive(Clone, Copy, Debug, Default, Serialize)]
pub struct Took {
    pub vector: u64,
    pub keyword: u64,
    pub total: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct Answer {
    /// What ran. `hybrid` only if keyword and vector search both did.
    pub mode: Mode,
    pub asked: Mode,
    /// False if something failed, was skipped or is behind, so results may be missing. `degraded` says what.
    pub finished: bool,
    /// Only for a request with types or dates: whether every readable page of them is in this answer. `list` says why not.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub complete: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub list: Option<list::Listed>,
    pub degraded: Vec<Degraded>,
    pub results: Vec<Row>,
    /// The other names that were searched too, with the page that has both.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub names: Vec<Called>,
    /// What the model that `Ask::rerank` is about has to read. Empty if no order of them would change this answer.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub passages: Vec<rerank::Passage>,
    /// The last save the answer was read at, and the last one it was checked against before it left. For the host only: how far they moved
    /// tells a caller about saves it may not see.
    #[serde(skip)]
    pub read_at: u64,
    #[serde(skip)]
    pub checked_at: u64,
    #[serde(skip)]
    pub took: Took,
}

#[derive(Clone, Debug, Serialize)]
pub struct Row {
    pub citation: Citation,
    pub title: String,
    #[serde(rename = "type")]
    pub kind: String,
    /// Whose word the page is.
    pub trust_tier: String,
    pub text: String,
    /// From 0 to 1, by rank. The best page has 1.
    pub score: f64,
    pub votes: Vec<Vote>,
    /// The page's title matched the question's words.
    pub title_matched: bool,
    /// The day or moment the page is about, as written. The day it was saved isn't one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
    /// For a page that doesn't say its day: when it was made, which is what it counts by.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub made: Option<String>,
    /// Saved facts written on this page or about it that another one replaced, the newest first, unless an earlier result has them.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub replaced: Vec<Replaced>,
    /// There are more of them than fit.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub more_replaced: bool,
}

/// What a saved fact said, and what it says by now.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Replaced {
    pub fact: String,
    pub valid_from: String,
    pub superseded_by: Holds,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Holds {
    pub fact: String,
    /// The day it began to hold, or else the moment it was saved.
    pub valid_from: String,
}

/// Where a result comes from: a page, the exact text of it that was read, and the passage.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Citation {
    pub source: String,
    pub slug: String,
    /// Page and save numbers are for the host only: gaps in them tell a caller about pages it may not see.
    #[serde(skip)]
    pub page: u32,
    pub revision: String,
    pub content_hash: String,
    /// The save that last changed the page's text.
    #[serde(skip)]
    pub text_lsn: u64,
    pub chunk: u32,
    /// The part of the page the passage stands in, `truth` or `timeline`, and its bytes there. `None` if the passage isn't in the page word for
    /// word.
    pub part: Option<String>,
    pub bytes: Option<Range<usize>>,
}

/// One list, before it is combined.
struct List {
    ranked: Vec<Ranked>,
    titles: Pages,
    whole: bool,
    /// Pages left out because the index hasn't their newest text.
    behind: bool,
}

/// Whether everything that was open to a caller that nobody named still is.
fn still_open(then: &Caller, now: &Caller) -> bool {
    match (&then.sources, &now.sources) {
        (Some(then), Some(now)) => then.is_subset(now),
        _ => true,
    }
}

fn micros(since: Instant) -> u64 {
    since.elapsed().as_micros() as u64
}

/// Pages that are kept but never searched, whoever asks. The store leaves out junk in quarantine by itself.
fn never_searched(page: &Page) -> bool {
    page.frontmatter.get("pinned_question").is_some()
}

/// A moment inside a question, for tests that change the brain there.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    /// The caller's pages are known, nothing is ranked.
    Admitted,
    /// The results are read, nothing has left.
    Read,
}

pub struct Search<'a> {
    pub store: &'a Store,
    pub indexes: &'a Indexes,
    /// Names and days. Without it, no other names are searched, and types and dates are refused.
    pub lookup: Option<&'a Lookup>,
    pub watch: Option<&'a dyn Fn(Step)>,
}

impl<'a> Search<'a> {
    pub fn new(store: &'a Store, indexes: &'a Indexes) -> Self {
        Self {
            store,
            indexes,
            lookup: None,
            watch: None,
        }
    }
    fn at(&self, step: Step) {
        if let Some(watch) = self.watch {
            watch(step);
        }
    }

    pub fn query(&self, caller: &Caller, ask: &Ask) -> Result<Answer> {
        Ok(self.query_as(|| caller.clone(), ask)?.1)
    }

    /// Answers whoever `who` says is asking. It says so again before the answer leaves, because the sources of a caller that nobody named are looked
    /// up before the question: if one of them isn't open to him any more, the question starts over.
    pub fn query_as(&self, who: impl Fn() -> Caller, ask: &Ask) -> Result<(Caller, Answer)> {
        if ask.limit == 0 || ask.limit > LIMIT_MOST || ask.offset > OFFSET_MOST || ask.rerank.as_ref().is_some_and(|r| r.first > OFFSET_MOST) {
            return Err(Error::Refused("limit_out_of_range".into()));
        }
        if ask.lists() && ask.kinds.is_empty() && ask.since.is_none() && ask.until.is_none() {
            return Err(Error::Refused("nothing_asked".into()));
        }
        let started = Instant::now();
        let mut tries = 0;
        loop {
            tries += 1;
            let caller = who();
            let gate = Gate::new(self.store, &caller)?;
            let (mut answer, changed) = self.once(&gate, ask)?;
            let again = changed || !still_open(&caller, &who());
            if again && tries < TRIES {
                continue;
            }
            if again {
                answer = Answer::new(ask, &gate);
                answer.failed("projection_pending", "changed_during_query");
            }
            answer.took.total = micros(started);
            return Ok((caller, answer));
        }
    }

    /// One pass through one gate. True if anything it read was purged, closed or edited meanwhile: then nothing of it may leave.
    fn once(&self, gate: &Gate, ask: &Ask) -> Result<(Answer, bool)> {
        let mut answer = Answer::new(ask, gate);
        self.at(Step::Admitted);
        let names = steps::names(ask.stages.as_deref())?;
        let (within, listed) = self.set(gate, ask)?;
        let pool = POOL_LEAST.max(2 * ask.limit).max(ask.rerank.as_ref().map_or(0, |r| r.first));
        let mut pages = HashMap::new();
        let mut titles = Pages::new();
        if ask.lists() {
            return self.listing(gate, ask, &within, listed, answer);
        }
        let lists = self.lists(gate, ask, &within, pool, &mut pages, &mut titles, &mut answer)?;
        answer.mode = match lists.iter().map(|(arm, _)| *arm).collect::<Vec<_>>()[..] {
            [] => Mode::None,
            [Arm::Keyword] => Mode::Keyword,
            [Arm::Vector] => Mode::Vector,
            _ => Mode::Hybrid,
        };
        let (mut other, mut alone, mut others_left) = (Vec::new(), Vec::new(), false);
        let seen = self.lookup.filter(|_| names).map(|lookup| Seen::new(gate, lookup));
        if let Some(seen) = &seen {
            match self.called(seen, gate, ask, &within, pool, &mut pages) {
                Ok(found) => (answer.names, other, alone, others_left) = found,
                Err(_) => answer.failed("names_failed", "provider_error"),
            }
        }
        let mut titles_alone = 0;
        if let Some(seen) = &seen {
            match self.titled(seen, gate, ask, &within) {
                Ok(titled) => {
                    alone.retain(|page| !titled.contains(page));
                    titles_alone = titled.len();
                    alone.splice(0..0, titled);
                }
                Err(_) => answer.failed("names_failed", "provider_error"),
            }
        }
        let mut ranked = fuse::beside(fuse(&lists, pool), fuse(&other, pool));
        if let Some(asked) = ask.rerank.as_ref().filter(|r| ask.offset < r.first + alone.len()) {
            answer.passages = rerank::rerank(gate, asked, &mut ranked, &pages)?;
        }
        // A title or another name typed alone finds its page, also where the text never says it. Pages with one title stay in the order search gave them.
        alone[..titles_alone].sort_by_key(|page| ranked.iter().position(|e| e.page == *page).unwrap_or(usize::MAX));
        for page in alone.into_iter().rev().filter(|p| within.contains(*p)) {
            let first = match ranked.iter().position(|e| e.page == page) {
                Some(at) => ranked.remove(at),
                None => {
                    let row = gate.page(page)?.filter(|p| !never_searched(p));
                    let Some(text_lsn) = row.as_ref().map(|p| p.text_lsn) else { continue };
                    pages.insert(page, row);
                    Entry { page, text_lsn, chunk: 0, score: 0.0, votes: vec![] }
                }
            };
            ranked.insert(0, first);
            fuse::never_rising(&mut ranked);
        }
        // What comes after the best results has the same order at every offset. With a pool that grew with the offset, a page could gain its
        // second vote between two pages of results and never be shown.
        if ask.offset + ask.limit >= ranked.len() && (others_left || lists.iter().any(|(_, l)| l.len() == pool)) {
            let deep = OFFSET_MOST + LIMIT_MOST;
            let shown: Pages = ranked.iter().map(|e| e.page).collect();
            let lists = self.lists(gate, ask, &within, deep, &mut pages, &mut titles, &mut answer)?;
            if let Some(seen) = seen.as_ref().filter(|_| others_left) {
                match self.called(seen, gate, ask, &within, deep, &mut pages) {
                    Ok(found) => other = found.1,
                    Err(_) => answer.failed("names_failed", "provider_error"),
                }
            }
            let least = ranked.last().map_or(1.0, |e| e.score);
            ranked.extend(fuse::beside(fuse(&lists, deep), fuse(&other, deep)).into_iter().filter(|e| !shown.contains(e.page)).map(|e| Entry { score: e.score.min(least), ..e }));
        }
        let rows = self.rows(gate, ask, &ranked, &pages, &titles)?;
        answer.results = replaced(gate, rows.into_iter().skip(ask.offset).collect())?;
        answer.settle(listed, ask);
        self.at(Step::Read);
        let checked_at = gate.unchanged()?;
        answer.checked_at = checked_at.unwrap_or_default();
        Ok((answer, checked_at.is_none()))
    }

    /// Every page of the set, the newest first, each with its first passage.
    fn listing(&self, gate: &Gate, ask: &Ask, set: &Pages, listed: Option<list::Listed>, mut answer: Answer) -> Result<(Answer, bool)> {
        let mut pages = HashMap::new();
        let mut ranked = Vec::new();
        for page in self.lookup.map_or_else(Vec::new, |l| l.newest(set, ask.offset + ask.limit)) {
            let row = gate.page(page)?;
            ranked.extend(row.as_ref().map(|p| Entry { page, text_lsn: p.text_lsn, chunk: 0, score: 0.0, votes: vec![] }));
            pages.insert(page, row);
        }
        let rows = self.rows(gate, ask, &ranked, &pages, &Pages::new())?;
        answer.results = replaced(gate, rows.into_iter().skip(ask.offset).collect())?;
        answer.settle(listed, ask);
        self.at(Step::Read);
        let checked_at = gate.unchanged()?;
        answer.checked_at = checked_at.unwrap_or_default();
        Ok((answer, checked_at.is_none()))
    }

    /// The pages whose title is the whole question, without those that a newer page replaced. None if it is the title of too many: then it says
    /// nothing about which of them is meant.
    fn titled(&self, seen: &Seen, gate: &Gate, ask: &Ask, within: &Pages) -> Result<Vec<u32>> {
        let counts = |page| Ok(within.contains(page) && !gate.superseded(page).map_err(steps::into_io)?);
        Ok(called::titled(seen, &ask.text, ONE_TITLE, counts)?)
    }

    /// Searches again for what the question names, among the pages that use another name for it: with the question's embedding, and with its
    /// words as if it had used the name that the page uses. True at the end if there may be more such pages than `pool`.
    #[allow(clippy::type_complexity)]
    fn called(
        &self,
        seen: &Seen,
        gate: &Gate,
        ask: &Ask,
        within: &Pages,
        pool: usize,
        pages: &mut HashMap<u32, Option<Page>>,
    ) -> Result<(Vec<Called>, Vec<(Arm, Vec<Ranked>)>, Vec<u32>, bool)> {
        let (names, alone) = (called::others(seen, &ask.text)?, called::alone(seen, &ask.text, OFFSET_MOST + LIMIT_MOST)?);
        let mut on = Pages::new();
        for c in &names {
            on |= self.indexes.text().with_all(&c.name, within)?;
        }
        let mut lists = Vec::new();
        if on.is_empty() {
            return Ok((names, lists, alone, false));
        }
        let mut left = false;
        // A page whose title has the name is about it, but a passage in which only the title matches `words` says nothing about the question.
        let mut uses = |mut found: Found, names: &[Called], words: Option<&str>| -> Result<Vec<Ranked>> {
            let mut out: Vec<Ranked> = Vec::new();
            left |= found.hits.len() == 4 * pool;
            found.hits.retain(|h| h.number != TITLE);
            for hit in found.hits {
                if out.len() == pool {
                    left = true;
                    break;
                }
                if out.iter().any(|r| r.page == hit.page) {
                    continue;
                }
                if let std::collections::hash_map::Entry::Vacant(e) = pages.entry(hit.page) {
                    e.insert(gate.page(hit.page)?);
                }
                let Some(page) = pages[&hit.page].as_ref().filter(|p| p.text_lsn == hit.text_lsn && !never_searched(p)) else { continue };
                let Some(text) = &gate.passage(hit.page, hit.number)? else { continue };
                let about = |c: &&Called| called::uses(&page.title, &c.name) && words.is_none_or(|w| words::share_one(w, text));
                if let Some(c) = names.iter().find(|c| called::uses(text, &c.name) || about(c)) {
                    out.push(Ranked { page: hit.page, text_lsn: hit.text_lsn, chunk: hit.number, score: hit.score, share: hit.share, called: Some(c.name.clone()) });
                }
            }
            Ok(out)
        };
        if let Some(vector) = ask.vector.as_ref().filter(|_| matches!(ask.mode, Mode::Hybrid | Mode::Vector))
            && let Ok(found) = self.indexes.search_vectors(&ask.column, vector, &on, 4 * pool)
        {
            lists.push((Arm::Vector, uses(found, &names, None)?));
        }
        if matches!(ask.mode, Mode::Hybrid | Mode::Keyword) {
            let mut found = Vec::new();
            let with = |c: &Called, name: &str| [&ask.text[..c.at.start], name, &ask.text[c.at.end..]].concat();
            let each: Vec<String> = names.iter().map(|c| with(c, &c.name)).collect();
            for (c, hits) in names.iter().zip(self.indexes.search_texts(&each, within, 4 * pool)?) {
                found.extend(uses(hits, std::slice::from_ref(c), Some(&with(c, " ")))?);
            }
            found.sort_by(|a: &Ranked, b| b.score.total_cmp(&a.score));
            let mut once = Pages::new();
            found.retain(|r| once.insert(r.page));
            left |= found.len() > pool;
            found.truncate(pool);
            lists.push((Arm::Keyword, found));
        }
        Ok((names, lists, alone, left))
    }

    /// The lists of the searches that were asked for, each with `pool` pages if there are that many.
    #[allow(clippy::too_many_arguments)]
    fn lists(
        &self,
        gate: &Gate,
        ask: &Ask,
        within: &Pages,
        pool: usize,
        pages: &mut HashMap<u32, Option<Page>>,
        titles: &mut Pages,
        answer: &mut Answer,
    ) -> Result<Vec<(Arm, Vec<Ranked>)>> {
        let mut lists = Vec::new();
        if within.is_empty() {
            // No page is of these types and dates: nothing is found, whatever an index or a provider lacks.
            let arms = [(Arm::Vector, Mode::Vector), (Arm::Keyword, Mode::Keyword)];
            return Ok(arms.into_iter().filter(|(_, mode)| [*mode, Mode::Hybrid].contains(&ask.mode)).map(|(arm, _)| (arm, vec![])).collect());
        }
        let vector_at = Instant::now();
        if matches!(ask.mode, Mode::Hybrid | Mode::Vector)
            && let Some(list) = self.vectors(gate, ask, within, pool, pages, answer)?
        {
            lists.push((Arm::Vector, list.ranked));
        }
        answer.took.vector += micros(vector_at);
        let keyword_at = Instant::now();
        if matches!(ask.mode, Mode::Hybrid | Mode::Keyword) {
            match list(gate, within, pool, pages, |w, n| self.indexes.search_text(&ask.text, w, n))? {
                Ok(l) => {
                    answer.incomplete("keyword_candidates_incomplete", &l);
                    *titles |= l.titles;
                    lists.push((Arm::Keyword, l.ranked));
                }
                Err(_) => answer.failed("keyword_arm_failed", "provider_error"),
            }
        }
        answer.took.keyword += micros(keyword_at);
        Ok(lists)
    }

    fn vectors(
        &self,
        gate: &Gate,
        ask: &Ask,
        within: &Pages,
        pool: usize,
        pages: &mut HashMap<u32, Option<Page>>,
        answer: &mut Answer,
    ) -> Result<Option<List>> {
        let Some(vector) = &ask.vector else {
            answer.failed(
                "embed_unavailable",
                ask.vector_missing.as_deref().unwrap_or("no_provider"),
            );
            return Ok(None);
        };
        let found = list(gate, within, pool, pages, |w, n| {
            self.indexes.search_vectors(&ask.column, vector, w, n)
        })?;
        let list = match found {
            Ok(l) => l,
            Err(e) => {
                let reason = match e.kind() {
                    std::io::ErrorKind::NotFound => "no_such_column",
                    std::io::ErrorKind::InvalidInput => "wrong_query_vector",
                    _ => "provider_error",
                };
                answer.failed("vector_arm_failed", reason);
                return Ok(None);
            }
        };
        answer.incomplete("vector_candidates_incomplete", &list);
        let words_only = self.lookup.map_or_else(Pages::new, |l| l.words_only(within));
        if list.ranked.is_empty() && (within - &words_only).iter().any(|p| self.indexes.text().version(p).is_none_or(|(_, passages)| passages > 1)) {
            // Every page with an embedding has some cosine, so none of these has one.
            answer.failed("vector_arm_failed", "no_embeddings");
            return Ok(None);
        }
        let column = self.indexes.column(&ask.column)?;
        let without = &(within & self.indexes.text().pages()) - &(column.pages() | &words_only);
        // A page with nothing but a title has nothing to embed.
        if without.iter().any(|p| self.indexes.text().version(p).is_some_and(|(_, passages)| passages > 1)) {
            answer.failed("vector_candidates_incomplete", "embeddings_missing");
        }
        Ok(Some(list))
    }

    fn rows(
        &self,
        gate: &Gate,
        ask: &Ask,
        ranked: &[Entry],
        pages: &HashMap<u32, Option<Page>>,
        titles: &Pages,
    ) -> Result<Vec<Row>> {
        let mut out: Vec<Row> = Vec::new();
        let want = ask.offset + ask.limit;
        for e in ranked {
            if out.len() == want {
                break;
            }
            let Some(Some(page)) = pages.get(&e.page) else {
                continue;
            };
            // A page found by its title is shown with its first passage. One of a list belongs in the answer even without any.
            let (number, text) = match gate.passage(e.page, e.chunk)? {
                Some(text) => (e.chunk, text),
                None => match gate.passage(e.page, 0)? {
                    Some(text) => (0, text),
                    None if ask.lists() => (0, String::new()),
                    None => continue,
                },
            };
            if out.iter().any(|r| r.citation.page == e.page && alike(&r.text, &text)) {
                continue;
            }
            let body = gate.body(e.page)?.unwrap_or_default();
            let at = [("truth", &body.truth), ("timeline", &body.timeline)]
                .into_iter()
                .filter(|_| !text.is_empty())
                .find_map(|(part, all)| Some((part, all.find(&text)?)));
            out.push(Row {
                citation: Citation {
                    source: page.source.clone(),
                    slug: page.slug.clone(),
                    page: e.page,
                    revision: page.revision.clone(),
                    content_hash: page.content_hash.clone(),
                    text_lsn: e.text_lsn,
                    chunk: number,
                    part: at.map(|p| p.0.into()),
                    bytes: at.map(|p| p.1..p.1 + text.len()),
                },
                title: page.title.clone(),
                kind: page.kind.clone(),
                trust_tier: if page.trust.is_empty() { "unknown".into() } else { page.trust.clone() },
                text,
                score: e.score,
                votes: e.votes.clone(),
                title_matched: titles.contains(e.page),
                made: self.lookup.and_then(|l| l.when_made(e.page)),
                date: lookup::date(page),
                replaced: vec![],
                more_replaced: false,
            });
        }
        Ok(out)
    }
}

impl Answer {
    fn new(ask: &Ask, gate: &Gate) -> Self {
        Self {
            mode: Mode::None,
            asked: ask.mode,
            finished: true,
            complete: None,
            list: None,
            degraded: Vec::new(),
            results: Vec::new(),
            names: Vec::new(),
            passages: Vec::new(),
            read_at: gate.read_at(),
            checked_at: 0,
            took: Took::default(),
        }
    }
    fn note(&mut self, stage: &'static str, reason: &str) {
        let d = Degraded {
            stage,
            reason: reason.into(),
        };
        if !self.degraded.contains(&d) {
            self.degraded.push(d);
        }
    }
    fn failed(&mut self, stage: &'static str, reason: &str) {
        self.note(stage, reason);
        self.finished = false;
    }
    fn incomplete(&mut self, stage: &'static str, list: &List) {
        if !list.whole {
            self.failed(stage, "index_not_checked");
        }
        if list.behind {
            self.failed(stage, "index_behind");
        }
    }
}

/// Puts the replaced facts of each page with its first result.
fn replaced(gate: &Gate, mut rows: Vec<Row>) -> Result<Vec<Row>> {
    let (mut pages, mut facts) = (Pages::new(), HashSet::new());
    for row in &mut rows {
        if !pages.insert(row.citation.page) {
            continue;
        }
        let found = gate.replaced(row.citation.page, REPLACED)?;
        row.more_replaced = found.more;
        for r in found.items.into_iter().filter(|r| facts.insert(r.id)) {
            row.replaced.push(Replaced { fact: r.old.text, valid_from: r.old.valid_from, superseded_by: Holds { fact: r.now.text, valid_from: r.since } });
        }
    }
    Ok(rows)
}

/// The best chunk of each page, best page first, at least `pool` pages if there are that many. Every page in it was read through the gate
/// and has the text the index ranked, so no other page takes a rank.
fn list(
    gate: &Gate,
    within: &Pages,
    pool: usize,
    pages: &mut HashMap<u32, Option<Page>>,
    search: impl Fn(&Pages, usize) -> std::io::Result<Found>,
) -> Result<std::io::Result<List>> {
    let mut within = within.clone();
    let mut count = 4 * pool;
    let mut behind = false;
    loop {
        let found = match search(&within, count) {
            Ok(f) => f,
            Err(e) => return Ok(Err(e)),
        };
        let mut best: Vec<Hit> = Vec::new();
        let (mut place, mut titles, mut out) = (HashMap::new(), Pages::new(), Pages::new());
        for hit in &found.hits {
            if out.contains(hit.page) {
                continue;
            }
            if let std::collections::hash_map::Entry::Vacant(e) = pages.entry(hit.page) {
                e.insert(gate.page(hit.page)?);
            }
            match &pages[&hit.page] {
                Some(p) if p.text_lsn == hit.text_lsn && !never_searched(p) => {}
                page => {
                    behind |= page.as_ref().is_some_and(|p| p.text_lsn > hit.text_lsn);
                    out.insert(hit.page);
                    continue;
                }
            }
            if hit.number == TITLE {
                titles.insert(hit.page);
            }
            match place.get(&hit.page) {
                None => {
                    place.insert(hit.page, best.len());
                    best.push(*hit);
                }
                // The title ranked the page. The passage to show is its best chunk.
                Some(i) if best[*i].number == TITLE => best[*i].number = hit.number,
                Some(_) => {}
            }
        }
        let more = found.hits.len() == count && count < 64 * pool;
        if best.len() < pool && (more || !out.is_empty()) {
            within -= &out;
            count = if more { 4 * count } else { count };
            continue;
        }
        best.truncate(pool);
        let ranked = best
            .into_iter()
            .map(|h| Ranked {
                page: h.page,
                text_lsn: h.text_lsn,
                chunk: if h.number == TITLE { 0 } else { h.number },
                score: h.score,
                share: h.share,
                called: None,
            })
            .collect();
        return Ok(Ok(List {
            ranked,
            titles,
            whole: found.complete,
            behind,
        }));
    }
}
