//! Answers a question from a brain: keyword and vector search over the pages the caller may read, combined, each result with its citation.
//!
//! `query` is the whole of it. `Gate` is the permission check that it, and every stage added to it, goes through.

#![forbid(unsafe_code)]

pub mod brain;
pub mod fuse;
pub mod gate;
pub mod list;
pub mod lookup;
pub mod rerank;
pub mod steps;

use fuse::{Arm, Entry, Ranked, Vote, alike, fuse};
use gate::Gate;
use steps::Seen;
use gbrain_records::access::Caller;
use gbrain_records::rows::{Chunk, Page};
use gbrain_records::store::{Error, Result, Store};
use gbrain_search::{Found, Hit, Indexes, Pages};
use gbrain_steps::day::{Day, Zone};
use gbrain_steps::Outcome;
use lookup::Lookup;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::ops::Range;
use std::time::Instant;

/// The chunk number a page's title is indexed under.
pub const TITLE: u32 = u32::MAX;
/// Each list gives at least this many pages to combine, so a small limit doesn't change the order.
const POOL_LEAST: usize = 50;
pub const LIMIT_MOST: usize = 100;
const OFFSET_MOST: usize = 10 * LIMIT_MOST;
/// How often a question starts over because a page it shows was purged, closed or edited meanwhile.
const TRIES: usize = 4;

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
    /// The caller's day and time zone. Without a day, questions aren't taken apart: "last year" would mean nothing.
    pub today: Option<Day>,
    pub zone: Zone,
    /// The stages that may run, of `steps::STAGES`. None is all of them.
    pub stages: Option<Vec<String>>,
    /// The model that reads the first results again. None is none.
    pub rerank: Option<rerank::Model>,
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
    /// Only for a question that asks for a list: whether every readable item it asks for is in this answer. `list` says why not.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub complete: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub list: Option<list::Listed>,
    pub degraded: Vec<Degraded>,
    pub results: Vec<Row>,
    /// What following links, names and dates came to, with its evidence. None if no day was given or no stage may run.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub steps: Option<Outcome>,
    pub rerank: rerank::Reranking,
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
    pub text: String,
    /// From 0 to 1, by rank. The best page has 1.
    pub score: f64,
    pub votes: Vec<Vote>,
    /// The page's title matched the question's words.
    pub title_matched: bool,
    /// The page is in the set that `Answer::list` names.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub listed: bool,
}

/// Something an answer rests on, to be looked at again before it leaves.
enum Part {
    Row(Box<Row>),
    Steps,
    /// Every page of a set, or one that the limit left out.
    Pages(Vec<gate::Shown>),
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

fn micros(since: Instant) -> u64 {
    since.elapsed().as_micros() as u64
}

/// Results a limited caller may be shown only without the parts of a page that hold private facts or takes. Chunks are saved without
/// them. One that isn't is withheld.
fn holds_private_block(text: &str) -> bool {
    text.contains("gbrain:facts:begin") || text.contains("gbrain:takes:begin")
}

/// A passage as this caller may see it. None if it is withheld.
fn shown_text(chunk: &Chunk, local: bool) -> Option<&str> {
    (local || !holds_private_block(&chunk.text)).then_some(chunk.text.as_str())
}

/// Pages that are kept but never searched, whoever asks.
fn never_searched(page: &Page) -> bool {
    let f = &page.frontmatter;
    f.get("quarantine").is_some() || f.get("pinned_question").is_some()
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
    /// Names and days. Without it, questions aren't taken apart.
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
        if ask.limit == 0 || ask.limit > LIMIT_MOST || ask.offset > OFFSET_MOST {
            return Err(Error::Refused("limit_out_of_range".into()));
        }
        let started = Instant::now();
        let mut tries = 0;
        loop {
            tries += 1;
            let (mut answer, dropped) = self.once(&Gate::new(self.store, caller)?, caller, ask)?;
            answer.took.total = micros(started);
            if !dropped {
                return Ok(answer);
            }
            if tries == TRIES {
                answer.note("projection_pending", "changed_during_query");
                answer.unfinished();
                return Ok(answer);
            }
        }
    }

    /// One pass through one gate. True if a page was purged, closed or edited too late to be left out of the ranking.
    fn once(&self, gate: &Gate, caller: &Caller, ask: &Ask) -> Result<(Answer, bool)> {
        let mut answer = Answer {
            mode: Mode::None,
            asked: ask.mode,
            finished: true,
            complete: None,
            list: None,
            degraded: Vec::new(),
            results: Vec::new(),
            steps: None,
            rerank: rerank::Reranking::default(),
            read_at: gate.read_at(),
            checked_at: 0,
            took: Took::default(),
        };
        self.at(Step::Admitted);
        let mut within = gate.within().clone();
        if !ask.kinds.is_empty() {
            within &= gate.of_kinds(&ask.kinds.iter().map(String::as_str).collect::<Vec<_>>());
        }
        let pool = POOL_LEAST.max(2 * ask.limit);
        let mut pages = HashMap::new();
        let mut titles = Pages::new();
        let lists = self.lists(gate, ask, &within, pool, &mut pages, &mut titles, &mut answer)?;
        answer.mode = match lists.iter().map(|(arm, _)| *arm).collect::<Vec<_>>()[..] {
            [] => Mode::None,
            [Arm::Keyword] => Mode::Keyword,
            [Arm::Vector] => Mode::Vector,
            _ => Mode::Hybrid,
        };
        let mut ranked = fuse(&lists);
        rerank::rerank(gate, &ask.text, ask.rerank.as_ref(), &mut ranked, &mut answer)?;
        let stages = steps::stages(ask.stages.as_deref())?;
        let mut outcome = None;
        if let Some(lookup) = self.lookup {
            let seen = Seen::new(gate, self.indexes, lookup, ask, caller.local);
            match seen.run(ranked.iter().map(|e| (e.page, e.chunk)).collect(), stages) {
                Ok(o) => outcome = o,
                Err(_) => answer.failed("steps_failed", "provider_error"),
            }
            if let Some(o) = &outcome {
                ranked = seen.placed(ranked, o, &within, &mut pages)?;
                if !o.finished {
                    answer.failed("steps_incomplete", "limit_reached");
                }
            }
        }
        // What comes after the best results has the same order at every offset. With a pool that grew with the offset, a page could gain its
        // second vote between two pages of results and never be shown.
        if ask.offset + ask.limit >= ranked.len() && lists.iter().any(|(_, l)| l.len() == pool) {
            let deep = OFFSET_MOST + LIMIT_MOST;
            let shown: Pages = ranked.iter().map(|e| e.page).collect();
            let lists = self.lists(gate, ask, &within, deep, &mut pages, &mut titles, &mut answer)?;
            let least = ranked.last().map_or(1.0, |e| e.score);
            ranked.extend(fuse(&lists).into_iter().filter(|e| !shown.contains(e.page)).map(|e| Entry { score: e.score.min(least), ..e }));
        }
        let list = gbrain_steps::list::read(&ask.text, ask.today);
        let mut checked = None;
        if let Some(list) = list.as_ref().filter(|l| stages.time || l.set.as_ref().is_some_and(|s| s.when.is_none())) {
            checked = self.check(gate, list, &ask.zone, &within, &mut pages)?;
        }
        // With every stage off, search order stands, and the set only says what is missing.
        if let Some(set) = checked.as_ref().filter(|_| stages != steps::NONE) {
            let mut found: HashMap<u32, Entry> = HashMap::new();
            let mut rest = Vec::new();
            let numbers = set.numbers();
            for e in ranked {
                if numbers.contains(e.page) && !found.contains_key(&e.page) {
                    found.insert(e.page, e);
                } else {
                    rest.push(e);
                }
            }
            let first = |(page, text_lsn): &gate::Shown| found.remove(page).unwrap_or(Entry { page: *page, text_lsn: *text_lsn, chunk: 0, score: 0.0, votes: vec![] });
            ranked = set.pages.iter().map(first).chain(rest).collect();
            fuse::never_rising(&mut ranked);
        }
        let set = checked.as_ref().map(list::Checked::numbers).unwrap_or_default();
        let rows = self.rows(gate, ask, &ranked, &pages, &titles, &set)?;
        let (mut left_out, mut missing) = (None, vec![]);
        if let Some(list) = list.as_ref().filter(|_| checked.is_none()) {
            left_out = self.left_out(gate, list, &ranked, &rows, outcome.as_ref())?;
            missing.extend(left_out.map(|_| "limit"));
            missing.extend(self.other_passages(gate, list, &rows)?.then_some("other_passages"));
        }
        self.at(Step::Read);
        // The steps go only if everything they relied on is still there.
        let relied = outcome.as_ref().map(Outcome::depends).unwrap_or_default();
        let others = [outcome.as_ref().map(|_| Part::Steps), checked.as_ref().map(|c| Part::Pages(c.pages.clone())), left_out.map(|p| Part::Pages(vec![p]))];
        let rows = rows.into_iter().skip(ask.offset).map(|r| Part::Row(Box::new(r)));
        let out = gate.deliver(rows.chain(others.into_iter().flatten()).collect(), |part| match part {
            Part::Row(r) => vec![(r.citation.page, r.citation.text_lsn)],
            Part::Steps => relied.clone(),
            Part::Pages(pages) => pages.clone(),
        })?;
        answer.checked_at = out.checked_at;
        let mut kept = None;
        for part in out.rows {
            match part {
                Part::Row(r) => answer.results.push(*r),
                Part::Steps => kept = outcome.take(),
                Part::Pages(_) => {}
            }
        }
        answer.steps = kept;
        if list.is_some() {
            answer.settle(checked, &missing, ask);
        }
        Ok((answer, out.dropped > 0))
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
        let vector_at = Instant::now();
        if matches!(ask.mode, Mode::Hybrid | Mode::Vector)
            && let Some(list) = self.vectors(gate, ask, within, pool, pages, answer)?
        {
            lists.push((Arm::Vector, list.ranked));
        }
        answer.took.vector += micros(vector_at);
        let keyword_at = Instant::now();
        if matches!(ask.mode, Mode::Hybrid | Mode::Keyword) {
            match list(gate, within, pool, pages, |w, n| self.indexes.search_text(&ask.text, Some(w), n))? {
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
            self.indexes.search_vectors(&ask.column, vector, Some(w), n)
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
        if list.ranked.is_empty() {
            // Every page with an embedding has some cosine, so this caller has none.
            answer.failed("vector_arm_failed", "no_embeddings");
            return Ok(None);
        }
        let column = self.indexes.column(&ask.column)?;
        if !(&(within & self.indexes.text().pages()) - column.pages()).is_empty() {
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
        set: &Pages,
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
            let chunks = gate.chunks(e.page)?;
            let show = |n: usize| Some((n, shown_text(chunks.get(n)?, gate.local())?));
            let mut place = show(e.chunk as usize);
            // A page of a set belongs in the answer even if nothing on it can be shown.
            if place.is_none() && set.contains(e.page) {
                place = (0..chunks.len()).find_map(show).or(Some((0, "")));
            }
            let Some((number, text)) = place else {
                continue;
            };
            if out.iter().any(|r| r.citation.page == e.page && alike(&r.text, text)) {
                continue;
            }
            let body = gate.body(e.page)?.unwrap_or_default();
            let at = [("truth", &body.truth), ("timeline", &body.timeline)]
                .into_iter()
                .filter(|_| !text.is_empty())
                .find_map(|(part, all)| Some((part, all.find(text)?)));
            out.push(Row {
                citation: Citation {
                    source: page.source.clone(),
                    slug: page.slug.clone(),
                    page: e.page,
                    revision: page.revision.clone(),
                    content_hash: page.content_hash.clone(),
                    text_lsn: e.text_lsn,
                    chunk: number as u32,
                    part: at.map(|p| p.0.into()),
                    bytes: at.map(|p| p.1..p.1 + text.len()),
                },
                title: page.title.clone(),
                kind: page.kind.clone(),
                text: text.to_owned(),
                score: e.score,
                votes: e.votes.clone(),
                title_matched: titles.contains(e.page),
                listed: false,
            });
        }
        Ok(out)
    }
}

impl Answer {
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
