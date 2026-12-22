//! Answers a question from a brain: keyword and vector search over the pages the caller may read, combined, each result with its citation.
//!
//! `query` is the whole of it. `Gate` is the permission check that it, and every stage added to it, goes through.

#![forbid(unsafe_code)]

pub mod brain;
pub mod fuse;
pub mod gate;
pub mod lookup;
pub mod steps;

use fuse::{Arm, Entry, Ranked, Vote, alike, fuse};
use gate::Gate;
use steps::Seen;
use gbrain_records::access::Caller;
use gbrain_records::rows::Page;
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
    /// False if results may be missing. `degraded` says why.
    pub complete: bool,
    pub degraded: Vec<Degraded>,
    pub results: Vec<Row>,
    /// What following links, names and dates came to, with its evidence. None if no day was given or no stage may run.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub steps: Option<Outcome>,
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
                answer.complete = false;
                return Ok(answer);
            }
        }
    }

    /// One pass through one gate. True if a page was purged, closed or edited too late to be left out of the ranking.
    fn once(&self, gate: &Gate, caller: &Caller, ask: &Ask) -> Result<(Answer, bool)> {
        let mut answer = Answer {
            mode: Mode::None,
            asked: ask.mode,
            complete: true,
            degraded: Vec::new(),
            results: Vec::new(),
            steps: None,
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
                if !o.complete {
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
        let rows = self.rows(gate, caller, ask, ranked, &pages, &titles)?;
        self.at(Step::Read);
        // `None` stands for the steps: they go only if everything they relied on is still there.
        let relied = outcome.as_ref().map(Outcome::depends);
        let all: Vec<Option<Row>> = rows.into_iter().map(Some).chain(relied.is_some().then_some(None)).collect();
        let shows = |r: &Option<Row>| r.as_ref().map_or_else(|| relied.clone().unwrap_or_default(), |r| vec![(r.citation.page, r.citation.text_lsn)]);
        let out = gate.deliver(all, shows)?;
        answer.checked_at = out.checked_at;
        answer.steps = outcome.filter(|_| out.rows.iter().any(Option::is_none));
        answer.results = out.rows.into_iter().flatten().collect();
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
        caller: &Caller,
        ask: &Ask,
        ranked: Vec<Entry>,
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
            let chunks = gate.chunks(e.page)?;
            let Some(chunk) = chunks.get(e.chunk as usize) else {
                continue;
            };
            if !caller.local && holds_private_block(&chunk.text)
                || out
                    .iter()
                    .any(|r| r.citation.page == e.page && alike(&r.text, &chunk.text))
            {
                continue;
            }
            let body = gate.body(e.page)?.unwrap_or_default();
            let place = [("truth", &body.truth), ("timeline", &body.timeline)]
                .into_iter()
                .find_map(|(part, text)| Some((part, text.find(chunk.text.as_str())?)));
            out.push(Row {
                citation: Citation {
                    source: page.source.clone(),
                    slug: page.slug.clone(),
                    page: e.page,
                    revision: page.revision.clone(),
                    content_hash: page.content_hash.clone(),
                    text_lsn: e.text_lsn,
                    chunk: e.chunk,
                    part: place.map(|p| p.0.into()),
                    bytes: place.map(|p| p.1..p.1 + chunk.text.len()),
                },
                title: page.title.clone(),
                kind: page.kind.clone(),
                text: chunk.text.clone(),
                score: e.score,
                votes: e.votes,
                title_matched: titles.contains(e.page),
            });
        }
        Ok(out.split_off(ask.offset.min(out.len())))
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
        self.complete = false;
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
