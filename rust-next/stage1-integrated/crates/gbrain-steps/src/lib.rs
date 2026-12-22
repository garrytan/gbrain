//! Answers questions that need more than one step: it follows links, resolves names, keeps to the time a question names, and prefers what
//! is believed now over what was replaced.
//!
//! **A `View` is one caller at one moment, and everything it returns, that caller may read.** Withdrawn facts and purged pages aren't in
//! it. The steps have no other way to reach a brain, so a page the caller can't read can't change a count, a limit, a name or the trace.
//!
//! The steps run after ordinary search and before the final permission check. A question they can't take apart keeps its search order.

#![forbid(unsafe_code)]

pub mod beliefs;
pub mod day;
pub mod links;
pub mod list;
pub mod names;
pub mod question;
pub mod rerank;
pub mod said;
mod solve;
pub mod when;

use day::{Day, Span, Zone};
use serde::Serialize;
use std::io;
use std::time::Duration;

pub use names::name_key;
pub use solve::run;

/// Numbers of pages and facts. They share one sequence.
pub type Pages = roaring::RoaringBitmap;

#[derive(Clone, Debug, PartialEq)]
pub struct Page {
    pub number: u32,
    pub source: String,
    pub slug: String,
    pub title: String,
    pub aliases: Vec<String>,
    pub kind: String,
    /// The save that last changed its text.
    pub text_lsn: u64,
    /// The day it's about, as stored: when a meeting took place. Not when it was saved.
    pub date: Option<String>,
}

/// One way to call a page.
#[derive(Clone, Debug, PartialEq)]
pub struct Name {
    pub page: u32,
    pub source: String,
    pub slug: String,
    pub kind: String,
    /// The title, alias or slug ending as written.
    pub text: String,
    pub alias: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Way {
    /// Links that start at the page.
    From,
    /// Links that point at it.
    To,
}

/// One statement of a link. Several pages can state the same one.
#[derive(Clone, Debug, PartialEq)]
pub struct Link {
    pub from: u32,
    pub to: u32,
    pub kind: String,
    /// The page that states it, and the words.
    pub said_in: u32,
    pub quote: String,
    /// Written in the past tense: "former advisor to".
    pub past: bool,
    pub start: Option<Span>,
    pub end: Option<Span>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Fact {
    pub number: u32,
    pub text_lsn: u64,
    /// The entity it's about.
    pub about: u32,
    /// The page it was taken from.
    pub said_in: Option<u32>,
    pub text: String,
    pub from: Option<Day>,
    pub until: Option<Day>,
    /// No longer believed: replaced or run out. A withdrawn fact isn't in the view at all.
    pub expired: bool,
    /// The fact that replaced it, if the caller may read that one.
    pub replaced_by: Option<u32>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Hit {
    pub page: u32,
    pub number: u32,
    /// Cosine for `like`; anything that sorts for `find`.
    pub score: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Part<T> {
    pub items: Vec<T>,
    /// A limit cut off items that the caller may read, or the index may be incomplete.
    pub more: bool,
}

pub trait View {
    /// None if it doesn't exist or the caller can't read it. The two look the same.
    fn page(&self, page: u32) -> io::Result<Option<Page>>;
    /// Live pages of one kind, or of every kind.
    fn pages(&self, kind: Option<&str>) -> io::Result<Pages>;
    /// Live pages whose own date falls in this span.
    fn dated(&self, span: &Span) -> io::Result<Pages>;
    /// Live pages with this title, alias or slug ending. The key comes from `name_key`.
    fn named(&self, key: &str) -> io::Result<Vec<Name>>;
    /// Every statement of links of one kind at a page. Both ends and the page that states it are readable.
    fn links(&self, page: u32, way: Way, kind: &str, max: usize) -> io::Result<Part<Link>>;
    /// Facts about an entity, current and replaced.
    fn facts(&self, about: u32, max: usize) -> io::Result<Part<Fact>>;
    /// Passages with these words, best first, within a set of pages.
    fn find(&self, words: &str, within: &Pages, max: usize) -> io::Result<Part<Hit>>;
    /// Live pages that have every one of these words. Words too common to look up don't count.
    fn with_words(&self, words: &str) -> io::Result<Pages>;
    /// The pages nearest to a stored page, by its stored embeddings. Empty if it has none.
    fn like(&self, page: u32, within: &Pages, max: usize) -> io::Result<Part<Hit>>;
    /// The text of a page's passages as this caller may see it, by passage number.
    fn passages(&self, page: u32) -> io::Result<Vec<(u32, String)>>;
}

/// The question, and who asks it when.
#[derive(Clone, Debug)]
pub struct Asked {
    pub text: String,
    pub today: Day,
    pub zone: Zone,
    /// The caller's own page.
    pub me: Option<u32>,
    /// The caller's organizations. If empty, the ones `me` works at now.
    pub us: Vec<u32>,
    /// What ordinary search found, best first: page and passage.
    pub found: Vec<(u32, u32)>,
    /// How many results the caller asked for.
    pub count: usize,
    pub stages: Stages,
}

/// Which stages may run.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Stages {
    pub links: bool,
    pub names: bool,
    pub time: bool,
    pub beliefs: bool,
}

impl Default for Stages {
    fn default() -> Self {
        Self { links: true, names: true, time: true, beliefs: true }
    }
}

/// How far a question may reach. A limit that is hit is reported.
#[derive(Clone, Debug)]
pub struct Limits {
    /// Pages followed from one step to the next.
    pub pages: usize,
    /// Statements read at one page.
    pub links: usize,
    /// Near misses reported.
    pub nearly: usize,
    /// Passages read for one part of a question.
    pub passages: usize,
    /// Pages added to ordinary results by following their links.
    pub linked: usize,
    pub time: Duration,
    /// The least cosine at which two pages count as similar. It depends on the embedding model.
    pub alike: f64,
}

impl Default for Limits {
    fn default() -> Self {
        Self { pages: 50, links: 100, nearly: 5, passages: 200, linked: 5, time: Duration::from_millis(500), alike: 0.62 }
    }
}

/// The words that support a step, and where they are.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Cite {
    #[serde(skip)]
    pub number: u32,
    pub source: String,
    pub slug: String,
    /// Never shown: the count of saves goes up with pages the caller can't read.
    #[serde(skip)]
    pub text_lsn: u64,
    /// The passage it's from. None for a fact, a title or a stored link.
    pub passage: Option<u32>,
    pub quote: String,
}

/// One thing that was done, what it used and why.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Step {
    pub stage: &'static str,
    pub why: String,
    pub used: Vec<Cite>,
    /// Every page and fact this depends on, with the save its text is from: both ends of a link, and where a name led.
    #[serde(skip)]
    pub through: Vec<(u32, u64)>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Answer {
    #[serde(skip)]
    pub page: u32,
    /// What the answer is called, and its other names.
    pub name: String,
    pub aliases: Vec<String>,
    /// Its own page, or the note that names it if it has none.
    pub source: String,
    pub slug: String,
    pub has_page: bool,
    /// What supports each part of the question, in order.
    pub because: Vec<Step>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "verdict")]
pub enum Verdict {
    /// The question isn't one for these steps. Ordinary search order stands.
    NotNeeded { why: String },
    /// Every part of the question is supported for each answer.
    Supported,
    /// Something in the question fits more than one thing.
    Unclear { what: String, choices: Vec<String> },
    /// A part of the question has no support in what the caller may read.
    Unsupported { missing: String },
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Outcome {
    #[serde(flatten)]
    pub verdict: Verdict,
    pub answers: Vec<Answer>,
    pub trace: Vec<Step>,
    /// What came close, and why it doesn't count: the wrong year, or a meeting that was cancelled.
    pub nearly: Vec<Step>,
    /// The stages that did something.
    pub ran: Vec<&'static str>,
    /// The time the whole question is about, when it isn't one for the steps.
    pub time: Option<Span>,
    /// Pages to show right after an ordinary result that links to them: the result, then the page.
    #[serde(skip)]
    pub linked: Vec<(u32, u32)>,
    /// False if a limit was hit, so there may be more answers.
    pub finished: bool,
}

impl Outcome {
    /// The pages and facts to show, best first, given what ordinary search found and the day each of those is about.
    ///
    /// Answers come first, then what supports them, then ordinary results. Of those, the first half of `count` stays where it is, and then
    /// results from the time the question names move up.
    pub fn order(&self, found: &[u32], count: usize, day: impl Fn(u32) -> Option<Day>) -> Vec<u32> {
        let mut out: Vec<u32> = self.answers.iter().map(|a| a.page).collect();
        out.extend(self.shown().map(|c| c.number));
        let mut rest: Vec<u32> = Vec::new();
        for page in found {
            rest.push(*page);
            rest.extend(self.linked.iter().filter(|(from, _)| from == page).map(|(_, to)| *to));
        }
        if let Some(span) = self.time {
            let keep = count.div_ceil(2).min(rest.len());
            let (mut there, elsewhere): (Vec<u32>, Vec<u32>) =
                rest.split_off(keep).into_iter().partition(|p| day(*p).is_some_and(|d| span.holds(&Span::of(d, d))));
            rest.append(&mut there);
            rest.extend(elsewhere);
        }
        out.extend(rest);
        let mut seen = Pages::new();
        out.retain(|n| seen.insert(*n));
        out
    }

    /// What is shown ahead of ordinary results: the words behind the answers, and what a name or a belief led to.
    fn shown(&self) -> impl Iterator<Item = &Cite> {
        self.steps().filter(|s| s.stage != "links" || !self.answers.is_empty()).flat_map(|s| &s.used)
    }

    /// The passages of a page that are shown ahead of ordinary results.
    pub fn passages(&self, page: u32) -> Vec<u32> {
        let mut out = Vec::new();
        for passage in self.shown().filter(|c| c.number == page).filter_map(|c| c.passage) {
            if !out.contains(&passage) {
                out.push(passage);
            }
        }
        out
    }

    fn steps(&self) -> impl Iterator<Item = &Step> {
        self.answers.iter().flat_map(|a| &a.because).chain(&self.trace)
    }

    /// Everything the outcome depends on. If one of these was closed, purged or edited since, the question has to be asked again.
    pub fn depends(&self) -> Vec<(u32, u64)> {
        let cited = self.steps().chain(&self.nearly).flat_map(|s| s.used.iter().map(|c| (c.number, c.text_lsn)).chain(s.through.iter().copied()));
        let mut out: Vec<(u32, u64)> = cited.collect();
        out.sort_unstable();
        out.dedup();
        out
    }
}
