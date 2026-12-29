//! What links to a page, the pages around it, and the pages that somebody may mean by a part of a name.
//!
//! Everything here is read through `Snapshot`, which gives a caller only the links between pages that he may read, and only if he may read the page
//! that says so. No answer has a number of a page or link in it, and no order comes from one: they tell how much there is that he doesn't see.

use crate::brain::Brain;
use crate::cards::{Cards, History, Salient};
use crate::catalog::{Listing, News};
use crate::lookup::dated;
use crate::{TRIES, recall, still_open};
use gbrain_records::access::Caller;
use gbrain_records::reads::{Turn, Way};
use gbrain_records::rows::Link;
use gbrain_records::store::{Error, Result, Snapshot};
use gbrain_save::time::today;
use gbrain_search::Pages;
use gbrain_steps::day::Day;
use gbrain_steps::name_key;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;
use std::time::UNIX_EPOCH;

/// How many pages a part of a name can mean, as in today's GBrain.
const NAMES_MOST: usize = 5;
/// Rows that one answer can have.
const ROWS_MOST: usize = 5000;
/// Names that one question can have.
const NAMED_MOST: usize = 50;
const DEPTH_MOST: usize = 10;
/// A walk stops at so many links, and a walk that lists pages at so many pages.
const EDGES_MOST: usize = 5000;
const PAGES_MOST: usize = 20_000;
/// Characters of the text around a link, and of the page that has it.
pub(crate) const CONTEXT: usize = 2000;
const PREVIEW: usize = 160;
/// What GBrain finds by itself in a page. Links from anywhere else are rows of its links table.
const FOUND: [&str; 5] = ["markdown", "frontmatter", "mentions", "wikilink-resolved", "mcp-remote-mention"];
/// A page's `status` is told if it's a word or two.
const STATUS: usize = 40;

/// Fields that name others who did something, such as a meeting's attendees. The link they mean starts at the one who is named, and has another name.
const TURNED: [(&str, &str); 9] = [
    ("key_people", "works_at"),
    ("partner", "yc_partner"),
    ("investors", "invested_in"),
    ("lead", "led_round"),
    ("attendees", "attended"),
    ("participants", "attended"),
    ("people", "attended"),
    ("speakers", "attended"),
    ("sources", "discussed_in"),
];
/// What can end. What happened once stays true from its day on, and every other link is only a mention.
pub(crate) const STATES: [&str; 3] = ["works_at", "advises", "yc_partner"];
const EVENTS: [&str; 6] = ["founded", "invested_in", "led_round", "attended", "discussed_in", "cited"];

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum Ask {
    /// The slugs that a part of one, or of a title, can mean.
    Names { partial: String },
    Backlinks(Backlinks),
    Graph(Graph),
    /// Pages by when they were changed, or by name.
    Pages(Listing),
    /// What there is to say about people and things at a glance.
    Cards(Cards),
    /// What happened to one of them, and when.
    History(History),
    /// What was changed lately, with what somebody has an opinion on first.
    Salient(Salient),
    /// What came or was changed since he last asked, the oldest first.
    News(News),
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Backlinks {
    pub slug: String,
    /// Also what has ended, or hasn't begun.
    pub all: bool,
    /// What was true on this day. Today if it's left out.
    pub as_of: Option<String>,
    /// Only from pages of this type.
    pub kind: Option<String>,
    /// One row for each page that has such a link, whatever it says and however many there are.
    pub by_page: bool,
    pub limit: usize,
    /// The last row that he got, as `next` said it.
    pub after: Option<Vec<String>>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Graph {
    pub slug: String,
    pub depth: usize,
    pub kind: Option<String>,
    pub way: Ways,
    /// The pages with the links that start at them, instead of the links.
    pub pages: bool,
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Ways {
    In,
    #[default]
    Out,
    Both,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Told {
    pub rows: Vec<Value>,
    /// Links left out because they don't hold on that day.
    #[serde(skip_serializing_if = "is_none")]
    pub hidden: usize,
    #[serde(skip_serializing_if = "is_none")]
    pub total: usize,
    /// There is more. Asked for again with it as `after`, the answer goes on from there.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next: Option<Vec<String>>,
    /// The walk stopped before its end.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub cut: bool,
    /// Only if no page of the type links there: the types of those that do, and of all pages that he can read.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kinds: Option<(BTreeSet<String>, BTreeSet<String>)>,
    /// Only if he can read no page of the type he asked for: the types of all that he can, and how many pages each has.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub types: Option<Vec<(String, u64)>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub facts: Vec<recall::Told>,
}
#[expect(clippy::trivially_copy_pass_by_ref, reason = "serde asks with a reference")]
fn is_none(n: &usize) -> bool {
    *n == 0
}

/// What an answer says of a page.
#[derive(Clone, Debug, Default)]
pub(crate) struct Head {
    pub source: String,
    pub slug: String,
    pub title: String,
    pub kind: String,
    trust: String,
    pub status: Option<String>,
    day: Option<(&'static str, String)>,
    /// It is read from its file.
    has_file: bool,
}

/// A link as it is meant, from whom to what.
#[derive(Clone, Debug)]
pub(crate) struct Edge {
    pub from: u64,
    pub to: u64,
    pub kind: String,
    pub context: String,
    pub source: String,
    /// The page that says so, if it isn't clear from the link.
    origin: Option<u64>,
    field: Option<String>,
    past: bool,
    start: String,
    end: String,
}
impl Edge {
    fn of(from: u64, l: Link) -> Self {
        let is_field = l.source == "frontmatter";
        let field = l.context.strip_prefix("frontmatter.").and_then(|c| c.split_once(": ")).map(|c| c.0.to_owned());
        let turned = TURNED.iter().find(|t| is_field && t.0 == l.kind);
        let origin = Some(l.origin).filter(|o| *o != 0).or(is_field.then_some(from));
        let (from, to) = if turned.is_some() { (l.to, from) } else { (from, l.to) };
        let kind = turned.map_or(l.kind, |t| t.1.into());
        Self { from, to, kind, context: l.context, source: l.source, origin, field: field.filter(|_| is_field), past: l.past, start: l.start, end: l.end }
    }
    fn is_same(&self) -> (u64, u64, &str, &str, Option<u64>) {
        (self.from, self.to, &self.kind, &self.source, self.origin)
    }
}

/// The day of a page that links somewhere, its source, its slug and its number.
pub(crate) type Linking = (Reverse<(Option<Day>, String)>, String, String, u64);
pub(crate) type Stint = (Option<String>, Option<String>);

/// How a relationship stands on a day, and from when to when it held.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Stand {
    pub status: &'static str,
    pub stints: Option<Vec<Stint>>,
    /// Nobody wrote down when it ended. It was over by then.
    pub by_then: bool,
}

/// What pages say about one relationship: whether it is or was, with the page that says it, and when it began or ended. `true` is an end that nobody
/// wrote down: it was worked out from another relationship, and only says that this one was over by then.
#[derive(Debug, Default)]
struct Said {
    is: BTreeSet<u64>,
    was: BTreeSet<u64>,
    turns: BTreeMap<(String, bool), bool>,
}
impl Said {
    /// `starts`: an end on the same day comes before a start.
    fn turn(&mut self, day: &str, starts: bool, guessed: bool) {
        if Day::parse(day).is_some() {
            let day = day.get(..10).unwrap_or(day).to_owned();
            self.turns.entry((day, starts)).and_modify(|g| *g &= guessed).or_insert(guessed);
        }
    }

    /// The same rules as `buildRelationshipState` and `statusAt` in src/core/link-validity.ts.
    fn stand(&self, is_event: bool, day: &str) -> Stand {
        let disputed = !self.is.is_empty() && self.was.iter().any(|p| !self.is.contains(p));
        if is_event {
            let first = self.turns.keys().next().map(|t| t.0.clone());
            let status = if first.as_deref().is_none_or(|f| f <= day) { "event" } else { "not_started" };
            return Stand { status, stints: Some(vec![(first, None)]), by_then: false };
        }
        let mut stints: Vec<Stint> = Vec::new();
        let mut is_open = false;
        for (at, starts) in self.held_turns() {
            if starts {
                if !is_open {
                    stints.push((Some(at.into()), None));
                }
                is_open = true;
            } else if is_open {
                if let Some(last) = stints.last_mut() {
                    last.1 = Some(at.into());
                }
                is_open = false;
            } else if stints.is_empty() {
                stints.push((None, Some(at.into())));
            }
        }
        if self.turns.is_empty() && !self.is.is_empty() {
            stints.push((None, None));
            is_open = true;
        }
        let stints = joined(stints);
        let holds = |s: &Stint| s.0.as_deref().is_none_or(|f| f <= day) && s.1.as_deref().is_none_or(|u| day < u);
        let status = if stints.iter().any(holds) {
            if disputed && is_open { "disputed" } else { "live" }
        } else if stints.is_empty() {
            "ended_unknown_date"
        } else if stints.iter().all(|s| s.0.as_deref().is_some_and(|f| f > day)) {
            "not_started"
        } else {
            "ended"
        };
        let end = stints.last().and_then(|s| s.1.clone());
        let by_then = end.is_some_and(|day| self.turns.get(&(day, false)) == Some(&true));
        Stand { status, stints: Some(stints), by_then }
    }
    /// Without the ends that were worked out, where somebody wrote down when it ended.
    fn held_turns(&self) -> Vec<(&str, bool)> {
        let mut starts = 0;
        let mut all = Vec::new();
        let mut written = HashSet::new();
        for ((day, is_start), guessed) in &self.turns {
            starts += usize::from(*is_start);
            all.push((&**day, *is_start, *guessed, starts));
            if !is_start && !guessed {
                written.insert(starts);
            }
        }
        all.into_iter().filter(|(_, is_start, guessed, n)| *is_start || !guessed || !written.contains(n)).map(|t| (t.0, t.1)).collect()
    }
}
/// Stints that touch are one, and one that ends where it begins is none.
fn joined(mut stints: Vec<Stint>) -> Vec<Stint> {
    stints.retain(|s| s.0.is_none() || s.1.is_none() || s.0 < s.1);
    let mut out: Vec<Stint> = Vec::new();
    for s in stints {
        match out.last_mut() {
            Some(last) if last.1.is_none() || s.0.is_some() && last.1 >= s.0 => {
                if last.1.is_some() && (s.1.is_none() || s.1 > last.1) {
                    last.1 = s.1;
                }
            }
            _ => out.push(s),
        }
    }
    out
}

impl Brain {
    /// Reads what is asked for twice, at two moments, and only what is the same both times leaves: what was closed or purged meanwhile isn't told.
    pub(crate) fn twice<T: PartialEq>(&self, who: impl Fn() -> Caller, read: impl Fn(&Caller) -> Result<T>) -> Result<(Caller, T)> {
        for _ in 0..TRIES {
            let caller = who();
            let told = read(&caller)?;
            if read(&caller)? == told && still_open(&caller, &who()) {
                return Ok((caller, told));
            }
        }
        Err(Error::Refused("changed_meanwhile: what was asked for changed while it was read, several times over. Ask again".into()))
    }

    /// Answers whoever `who` says is asking.
    pub fn links(&self, who: impl Fn() -> Caller, ask: &Ask) -> Result<(Caller, Told)> {
        let limit = |n: usize| if n == 0 || n > ROWS_MOST { Err(Error::Refused("limit_out_of_range".into())) } else { Ok(()) };
        match ask {
            Ask::Backlinks(b) => {
                limit(b.limit)?;
                if b.as_of.as_ref().is_some_and(|d| Day::parse(d).is_none() || d.len() != 10) {
                    return Err(Error::Refused("not_a_day: as_of".into()));
                }
            }
            Ask::Graph(g) if g.depth == 0 || g.depth > DEPTH_MOST => return Err(Error::Refused("depth_out_of_range".into())),
            Ask::Cards(c) if c.names.len() > NAMED_MOST => return Err(Error::Refused("too_many_names".into())),
            Ask::History(History { limit: n, .. }) | Ask::Salient(Salient { limit: n, .. }) | Ask::News(News { limit: n, .. }) => limit(*n)?,
            _ => {}
        }
        let now = UNIX_EPOCH.elapsed().map_or(0, |t| t.as_secs());
        self.twice(who, |caller| {
            let r = || Reading::new(self, caller);
            match ask {
                Ask::Names { partial } => r()?.names(partial),
                Ask::Backlinks(b) if b.by_page => r()?.pages_linking(b),
                Ask::Backlinks(b) => r()?.backlinks(b),
                Ask::Graph(g) => r()?.graph(g),
                Ask::Pages(l) => self.listing(caller, l),
                Ask::Cards(c) => r()?.cards(c, now),
                Ask::History(h) => r()?.history(h, now),
                Ask::Salient(s) => r()?.salient(s, now),
                Ask::News(n) => self.news(caller, n, now),
            }
        })
    }
}

/// One caller's look at one moment. It remembers what it has read.
pub(crate) struct Reading<'a> {
    pub brain: &'a Brain,
    pub caller: &'a Caller,
    pub snapshot: Snapshot<'a>,
    pub readable: Arc<Pages>,
    heads: RefCell<HashMap<u64, Option<Rc<Head>>>>,
    turns: RefCell<HashMap<u64, Rc<Vec<Turn>>>>,
}

impl<'a> Reading<'a> {
    fn new(brain: &'a Brain, caller: &'a Caller) -> Result<Self> {
        let store = brain.records.store();
        let snapshot = store.snapshot()?;
        let readable = store.newest().readable(caller);
        Ok(Self { brain, caller, snapshot, readable, heads: RefCell::default(), turns: RefCell::default() })
    }

    pub fn head(&self, page: u64) -> Result<Option<Rc<Head>>> {
        if let Some(known) = self.heads.borrow().get(&page) {
            return Ok(known.clone());
        }
        let head = self.snapshot.read_page(self.caller, page)?.map(|p| {
            let status = p.frontmatter["status"].as_str().filter(|s| !s.is_empty() && s.chars().count() <= STATUS);
            Rc::new(Head {
                status: status.map(str::to_owned),
                day: match dated(&p) {
                    Some((of, day)) => Some((of, day.to_owned())),
                    // Without one of its own, a page has the day it was made.
                    None => [&p.created_at, &p.updated_at].into_iter().find(|t| !t.is_empty()).map(|t| ("fallback", t.clone())),
                },
                has_file: !p.path.is_empty(),
                source: p.source,
                slug: p.slug,
                title: p.title,
                kind: p.kind,
                trust: p.trust,
            })
        });
        self.heads.borrow_mut().insert(page, head.clone());
        Ok(head)
    }

    /// The pages of this name: those that are called so now, or else those that were.
    pub fn called(&self, slug: &str) -> Result<Vec<u64>> {
        let (mut now, mut before) = (Vec::new(), Vec::new());
        for page in &self.brain.lookup.named(&name_key(slug), &self.readable) {
            let Some(p) = self.snapshot.read_page(self.caller, page.into())? else { continue };
            if p.slug == slug {
                now.push(page.into());
            } else if p.other_names.iter().any(|n| n.slug == slug) {
                before.push(page.into());
            }
        }
        Ok(if now.is_empty() { before } else { now })
    }

    fn names(&self, partial: &str) -> Result<Told> {
        let mut found = Vec::new();
        for page in self.called(partial.trim())? {
            found.extend(self.head(page)?.map(|h| h.slug.clone()));
        }
        found.sort_unstable();
        found.dedup();
        if found.is_empty() {
            let mut all = Vec::new();
            for (page, share) in self.brain.lookup.like(partial, &self.readable, NAMES_MOST) {
                all.extend(self.head(page.into())?.map(|h| (share, h.slug.clone())));
            }
            all.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
            let mut seen = HashSet::new();
            found = all.into_iter().map(|a| a.1).filter(|s| seen.insert(s.clone())).take(NAMES_MOST).collect();
        }
        Ok(Told { rows: found.into_iter().map(Value::from).collect(), ..Told::default() })
    }

    /// The links that start at the page or point at it, each once.
    pub fn edges(&self, page: u64, ways: Ways) -> Result<Vec<Edge>> {
        let turned = TURNED.map(|t| t.0);
        let of = |way, all: bool| self.snapshot.read_links(self.caller, page, way, if all { &[] } else { &turned }, usize::MAX);
        let mut all: Vec<Edge> = Vec::new();
        for (way, whole) in [(Way::From, ways != Ways::In), (Way::To, ways != Ways::Out)] {
            for (from, link) in of(way, whole)?.items {
                let is_row = !FOUND.contains(&&*link.source);
                let says = is_row && (link.origin == from || link.origin == 0 && self.head(from)?.is_some_and(|h| h.has_file));
                let mut edge = Edge::of(from, link);
                if says {
                    (edge.origin, edge.field) = (Some(from), Some("links_fence".into()));
                }
                all.push(edge);
            }
        }
        all.retain(|e| e.from != e.to && (ways != Ways::In && e.from == page || ways != Ways::Out && e.to == page));
        all.sort_by(|a, b| a.is_same().cmp(&b.is_same()).then_with(|| a.context.cmp(&b.context)));
        all.dedup_by(|a, b| a.is_same() == b.is_same());
        Ok(all)
    }

    /// How each of these links stands on a day. They have to be all that he can read from one page to another.
    pub fn stands(&self, edges: &[Edge], day: &str) -> Result<Vec<Stand>> {
        let mut said: HashMap<(u64, u64, &str), Said> = HashMap::new();
        for e in edges {
            if !STATES.contains(&&*e.kind) && !EVENTS.contains(&&*e.kind) {
                continue;
            }
            let it = said.entry((e.from, e.to, &e.kind)).or_default();
            if if e.past { &mut it.was } else { &mut it.is }.insert(e.origin.unwrap_or(e.from)) && it.is.len() + it.was.len() == 1 {
                for t in self.turns(e.from)?.iter().filter(|t| t.to == e.to && t.link == e.kind) {
                    it.turn(&t.on, t.kind == "start", t.kind == "end" && t.producer == "dream");
                }
            }
            it.turn(&e.start, true, false);
            it.turn(&e.end, false, false);
        }
        let stand = |e: &Edge| match said.get(&(e.from, e.to, &*e.kind)) {
            Some(it) => it.stand(EVENTS.contains(&&*e.kind), day),
            None => Stand { status: "reference", stints: None, by_then: false },
        };
        Ok(edges.iter().map(stand).collect())
    }
    fn turns(&self, page: u64) -> Result<Rc<Vec<Turn>>> {
        if let Some(known) = self.turns.borrow().get(&page) {
            return Ok(known.clone());
        }
        let mut turns = self.snapshot.read_turns(self.caller, page)?;
        // What its links table says is read from there, and may have changed since.
        if self.head(page)?.is_some_and(|h| h.has_file) {
            turns.retain(|t| t.producer != "manual");
        }
        let turns = Rc::new(turns);
        self.turns.borrow_mut().insert(page, turns.clone());
        Ok(turns)
    }

    /// Without what doesn't hold on that day.
    fn holding(&self, edges: Vec<Edge>, all: bool, as_of: Option<&str>) -> Result<Vec<(Edge, Stand)>> {
        let now = today(UNIX_EPOCH.elapsed().map_or(0, |t| t.as_secs()));
        let stands = self.stands(&edges, as_of.unwrap_or(&now))?;
        let holds = |s: &Stand| all || matches!(s.status, "reference" | "live" | "event") || s.status == "disputed" && as_of.is_none();
        Ok(edges.into_iter().zip(stands).filter(|(_, s)| holds(s)).collect())
    }

    fn backlinks(&self, ask: &Backlinks) -> Result<Told> {
        let mut edges = Vec::new();
        for page in self.called(&ask.slug)? {
            edges.extend(self.edges(page, Ways::In)?);
        }
        let kinds = self.only(ask.kind.as_deref(), &mut edges)?;
        let before = edges.len();
        let left = self.holding(edges, ask.all, ask.as_of.as_deref())?;
        let hidden = before - left.len();
        let mut rows = BTreeMap::new();
        for (e, stand) in left {
            let (Some(from), Some(to)) = (self.head(e.from)?, self.head(e.to)?) else { continue };
            let origin = match e.origin {
                Some(o) => self.head(o)?,
                None => None,
            };
            let (origin_source, origin_slug) = origin.as_ref().map_or((None, None), |o| (Some(&o.source), Some(&o.slug)));
            let mut row = json!({
                "from_slug": from.slug, "from_source_id": from.source, "to_slug": to.slug, "to_source_id": to.source, "link_type": e.kind,
                "context": short(&e.context, CONTEXT), "link_source": e.source, "origin_slug": origin_slug, "origin_source_id": origin_source, "origin_field": e.field,
            });
            if let Some(status) = &from.status {
                row["page_status"] = json!(status);
            }
            if ask.all || ask.as_of.is_some() {
                row["status"] = json!(stand.status);
                if let Some(stints) = &stand.stints {
                    row["stints"] = stints.iter().map(|(from, until)| json!({ "from": from, "until": until })).collect();
                }
            }
            let or_none = |s: Option<&String>| s.cloned().unwrap_or_default();
            let place = [&from.source, &from.slug, &to.source, &to.slug, &e.kind, &e.source].map(Clone::clone);
            rows.insert([&place[..], &[or_none(origin_source), or_none(origin_slug)]].concat(), row);
        }
        let mut left = rows.into_iter().filter(|(place, _)| ask.after.as_ref().is_none_or(|a| place > a));
        let mut told = Told { hidden, kinds, ..Told::default() };
        let mut last = None;
        for (place, row) in left.by_ref().take(ask.limit) {
            told.rows.push(row);
            last = Some(place);
        }
        told.next = last.filter(|_| left.next().is_some());
        Ok(told)
    }

    /// Leaves the links from pages of this type. If there are none, says which types there are.
    fn only(&self, kind: Option<&str>, edges: &mut Vec<Edge>) -> Result<Option<(BTreeSet<String>, BTreeSet<String>)>> {
        let Some(kind) = kind else { return Ok(None) };
        let mut kinds = BTreeSet::new();
        let mut left = Vec::new();
        for e in std::mem::take(edges) {
            let of = self.head(e.from)?.map_or_else(String::new, |h| kind_of(&h).into());
            if of == kind {
                left.push(e);
            }
            kinds.insert(of);
        }
        *edges = left;
        if !edges.is_empty() {
            return Ok(None);
        }
        let newest = self.brain.records.store().newest();
        let all = newest.by_kind.iter().filter(|(_, pages)| !pages.is_disjoint(&self.readable));
        let all = all.map(|(k, _)| if k.is_empty() { "untyped".into() } else { k.clone() }).collect();
        Ok(Some((kinds, all)))
    }

    /// The pages that these links start at, each once and the newest first, with their place in that order.
    pub fn linking(&self, edges: &[Edge]) -> Result<Vec<Linking>> {
        let mut pages = Vec::new();
        for page in edges.iter().map(|e| e.from).collect::<BTreeSet<_>>() {
            if let Some(h) = self.head(page)? {
                let day = h.day.as_ref().map(|d| d.1.clone()).unwrap_or_default();
                pages.push((Reverse((Day::parse(&day), day)), h.source.clone(), h.slug.clone(), page));
            }
        }
        pages.sort_unstable();
        Ok(pages)
    }
    pub fn linking_row(&self, page: u64) -> Result<Option<Value>> {
        let Some(h) = self.head(page)? else { return Ok(None) };
        let first = self.snapshot.read_chunks(self.caller, page)?.into_iter().next().map(|c| c.text).unwrap_or_default();
        let mut row = json!({
            "slug": h.slug, "source_id": h.source, "title": h.title, "type": Some(&h.kind).filter(|k| !k.is_empty()), "canonical_type": kind_of(&h),
            "date": h.day.as_ref().map(|d| &d.1), "date_source": h.day.as_ref().map_or("fallback", |d| d.0), "preview": preview(&first),
            "trust_tier": if h.trust.is_empty() { "unknown" } else { &h.trust },
        });
        if let Some(status) = &h.status {
            row["page_status"] = json!(status);
        }
        Ok(Some(row))
    }

    fn pages_linking(&self, ask: &Backlinks) -> Result<Told> {
        let called = self.called(&ask.slug)?;
        let mut edges = Vec::new();
        for page in &called {
            edges.extend(self.edges(*page, Ways::In)?);
        }
        edges.retain(|e| !called.contains(&e.from));
        let kinds = self.only(ask.kind.as_deref(), &mut edges)?;
        let pages = self.linking(&edges)?;
        let mut told = Told { total: pages.len(), kinds, ..Told::default() };
        let after = match ask.after.as_deref() {
            None => None,
            Some([day, source, slug]) => Some((Reverse((Day::parse(day), day.clone())), source.clone(), slug.clone())),
            Some(_) => return Err(Error::Refused("not_a_place: after".into())),
        };
        let mut left = pages.into_iter().filter(|p| after.as_ref().is_none_or(|a| (&p.0, &p.1, &p.2) > (&a.0, &a.1, &a.2)));
        let mut last = None;
        for (Reverse((_, day)), source, slug, page) in left.by_ref().take(ask.limit) {
            let Some(row) = self.linking_row(page)? else { continue };
            told.rows.push(row);
            last = Some(vec![day, source, slug]);
        }
        told.next = last.filter(|_| left.next().is_some());
        Ok(told)
    }

    /// The links around a page, or the pages, one step after the other. Every page is walked on from once, where it is nearest.
    fn graph(&self, ask: &Graph) -> Result<Told> {
        let mut layer = self.called(&ask.slug)?;
        let mut deep: HashMap<u64, usize> = layer.iter().map(|p| (*p, 0)).collect();
        let mut seen: HashSet<(u64, u64, String)> = HashSet::new();
        let (mut paths, mut pages, mut cut) = (Vec::new(), Vec::new(), false);
        // The last pages are listed with their links too, but nobody goes on from there.
        let last = if ask.pages { ask.depth } else { ask.depth - 1 };
        'walk: for depth in 0..=last {
            let mut next = BTreeSet::new();
            for page in std::mem::take(&mut layer) {
                let Some(from) = self.head(page)? else { continue };
                if paths.len() > EDGES_MOST || pages.len() >= PAGES_MOST {
                    cut = true;
                    break 'walk;
                }
                let mut edges = self.edges(page, ask.way)?;
                edges.retain(|e| ask.kind.as_ref().is_none_or(|k| e.kind == *k));
                let mut links = BTreeSet::new();
                for (e, _) in self.holding(edges, false, None)? {
                    let other = if e.from == page { e.to } else { e.from };
                    let Some(there) = self.head(other)? else { continue };
                    links.insert((there.slug.clone(), e.kind.clone()));
                    if (depth < last || !ask.pages) && !deep.contains_key(&other) {
                        next.insert((there.slug.clone(), there.source.clone(), other));
                    }
                    if !ask.pages && seen.insert((e.from, e.to, e.kind.clone())) {
                        let (a, b) = if e.from == page { (&from, &there) } else { (&there, &from) };
                        paths.push((depth + 1, a.slug.clone(), b.slug.clone(), a.source.clone(), b.source.clone(), e.kind, short(&e.context, CONTEXT)));
                    }
                }
                if ask.pages {
                    pages.push((depth, page, links));
                }
            }
            for (_, _, page) in next {
                deep.insert(page, depth + 1);
                layer.push(page);
            }
        }
        cut |= paths.len() > EDGES_MOST;
        paths.sort();
        paths.truncate(EDGES_MOST);
        let mut rows: Vec<Value> = paths
            .into_iter()
            .map(|(depth, from, to, from_source, to_source, kind, context)| {
                json!({ "from_slug": from, "from_source_id": from_source, "to_slug": to, "to_source_id": to_source, "link_type": kind, "context": context, "depth": depth })
            })
            .collect();
        for (depth, page, links) in pages {
            let Some(h) = self.head(page)? else { continue };
            let links: Vec<Value> = links.into_iter().map(|(to, kind)| json!({ "to_slug": to, "link_type": kind })).collect();
            rows.push(json!({ "slug": h.slug, "source_id": h.source, "title": h.title, "type": h.kind, "depth": depth, "links": links }));
        }
        Ok(Told { rows, cut, ..Told::default() })
    }
}

pub(crate) fn kind_of(h: &Head) -> &str {
    if h.kind.is_empty() { "untyped" } else { &h.kind }
}
pub(crate) fn short(text: &str, most: usize) -> String {
    text.chars().take(most).collect()
}
/// How a page begins, without its heading.
fn preview(text: &str) -> String {
    let text = text.trim_start();
    let text = if text.starts_with("# ") { text.split_once('\n').map_or("", |t| t.1) } else { text };
    short(&text.split_whitespace().collect::<Vec<_>>().join(" "), PREVIEW)
}
