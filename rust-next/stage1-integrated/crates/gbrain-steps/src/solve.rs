//! Works through a question step by step. Every step reads through the `View`, stays within the limits and says what it used.

use crate::beliefs::{self, current, has_words};
use crate::day::Span;
use crate::links::{self, Fits};
use crate::names::{self, Meant, name_key};
use crate::question::{self, MET, Other, Status, Tie, Want};
use crate::said::{self, Said, Who};
use crate::{Answer, Asked, Cite, Fact, Limits, Link, Outcome, Page, Pages, Step, Verdict, View, Way, when};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io;
use std::rc::Rc;
use std::time::Instant;

/// Answers the question, or says why it can't. Running it twice on the same view gives the same outcome.
pub fn run(view: &dyn View, asked: &Asked, limits: &Limits) -> io::Result<Outcome> {
    let mut solver = Solver {
        view,
        asked,
        limits,
        until: Instant::now() + limits.time,
        cut: false,
        ran: BTreeSet::new(),
        pages: HashMap::new(),
        facts: HashMap::new(),
        nearly: vec![],
    };
    let want = match question::read(&asked.text, asked.today) {
        Ok(want) if asked.stages.links => want,
        Ok(_) => return solver.plain("following links is switched off".into()),
        Err(why) => return solver.plain(why),
    };
    let (verdict, answers) = match solver.want(&want, &[]) {
        Ok(found) => {
            let answers = found.into_iter().map(|f| solver.answer(f)).collect::<io::Result<Vec<Answer>>>()?;
            let verdict = if answers.len() > 1 && !want.many {
                let choices = answers.iter().map(|a| a.name.clone()).collect();
                Verdict::Unclear { what: "more than one fits every part of the question".into(), choices }
            } else {
                Verdict::Supported
            };
            (verdict, answers)
        }
        Err(Stop::Io(e)) => return Err(e),
        Err(Stop::Broad(why)) => return solver.plain(why),
        Err(Stop::Unclear { what, choices }) => (Verdict::Unclear { what, choices }, vec![]),
        Err(Stop::Missing(missing)) => {
            let part = if solver.cut { ", in what could be read before a limit was reached" } else { "" };
            (Verdict::Unsupported { missing: missing + part }, vec![])
        }
    };
    Ok(solver.outcome(verdict, answers))
}

/// Why the steps can't go on.
enum Stop {
    Io(io::Error),
    Unclear {
        what: String,
        choices: Vec<String>,
    },
    Missing(String),
    /// Understood, but nothing in it narrows the search.
    Broad(String),
}

impl From<io::Error> for Stop {
    fn from(e: io::Error) -> Self {
        Self::Io(e)
    }
}

/// Someone or something. Notes often name people who have no page.
#[derive(Clone, Debug)]
struct Thing {
    page: Option<Rc<Page>>,
    name: String,
}

/// An order that doesn't depend on page numbers. A name without a page sorts first and matches itself in any note.
type Key = (String, String);

impl Thing {
    fn of(page: &Rc<Page>) -> Self {
        Self { page: Some(page.clone()), name: page.title.clone() }
    }

    fn key(&self) -> Key {
        self.page.as_ref().map_or_else(|| (String::new(), name_key(&self.name)), |p| key(p))
    }

    fn label(&self) -> &str {
        self.page.as_ref().map_or(&self.name, |p| &p.slug)
    }
}

/// A thing that fits so far, the note that names it, and what supports that.
#[derive(Clone)]
struct Found {
    thing: Thing,
    note: Rc<Page>,
    because: Vec<Step>,
}

type Pool = BTreeMap<Key, Found>;

/// A statement in a note, with where it stands.
#[derive(Clone)]
struct Statement {
    said: Said,
    page: Rc<Page>,
    passage: u32,
    sentence: String,
}

/// A tie that a note states: to what, in which note, and which of the others it's with. None is the writer.
struct Told {
    thing: Thing,
    note: Rc<Page>,
    other: Option<usize>,
    step: Step,
}

struct Solver<'a> {
    view: &'a dyn View,
    asked: &'a Asked,
    limits: &'a Limits,
    until: Instant,
    cut: bool,
    ran: BTreeSet<&'static str>,
    pages: HashMap<u32, Option<Rc<Page>>>,
    facts: HashMap<u32, Rc<Vec<Fact>>>,
    nearly: Vec<Step>,
}

fn key(page: &Page) -> Key {
    (page.source.clone(), page.slug.clone())
}

fn cite(page: &Page, passage: Option<u32>, quote: &str) -> Cite {
    Cite { number: page.number, source: page.source.clone(), slug: page.slug.clone(), text_lsn: page.text_lsn, passage, quote: quote.to_owned() }
}

fn cite_fact(fact: &Fact, about: &Page) -> Cite {
    Cite { number: fact.number, text_lsn: fact.text_lsn, ..cite(about, None, &fact.text) }
}

/// The page types a word in a question covers.
fn kinds(kind: &str) -> &'static [&'static str] {
    match kind {
        "person" => &["person"],
        "company" => &["company", "organization", "fund"],
        "meeting" => &["meeting", "event", "transcript", "conversation", "call"],
        _ => &[],
    }
}

/// A thing without a page could be of any kind.
fn may_be(thing: &Thing, kind: &str) -> bool {
    thing.page.as_ref().is_none_or(|p| kinds(kind).contains(&p.kind.as_str()))
}

impl Solver<'_> {
    fn page(&mut self, number: u32) -> io::Result<Option<Rc<Page>>> {
        if let Some(page) = self.pages.get(&number) {
            return Ok(page.clone());
        }
        let page = self.view.page(number)?.map(Rc::new);
        self.pages.insert(number, page.clone());
        Ok(page)
    }

    fn facts(&mut self, about: u32) -> io::Result<Rc<Vec<Fact>>> {
        if let Some(facts) = self.facts.get(&about) {
            return Ok(facts.clone());
        }
        let mut facts = vec![];
        if self.asked.stages.beliefs {
            let part = self.view.facts(about, self.limits.links)?;
            self.cut |= part.more;
            facts = part.items;
        }
        let facts = Rc::new(facts);
        self.facts.insert(about, facts.clone());
        Ok(facts)
    }

    fn late(&mut self) -> bool {
        let late = Instant::now() >= self.until;
        self.cut |= late;
        late
    }

    fn time(&mut self, when: Option<Span>) -> Option<Span> {
        let when = when.filter(|_| self.asked.stages.time);
        if when.is_some() {
            self.ran.insert("time");
        }
        when
    }

    fn step(&mut self, stage: &'static str, why: String, used: Vec<Cite>, through: &[&Thing]) -> Step {
        self.ran.insert(stage);
        let through = through.iter().filter_map(|t| t.page.as_ref()).map(|p| (p.number, p.text_lsn)).collect();
        Step { stage, why, used, through }
    }

    /// Reports something that came close.
    fn almost(&mut self, why: String, used: Vec<Cite>, through: &[&Thing]) {
        let step = self.step("links", why, used, through);
        if self.nearly.len() < self.limits.nearly && !self.nearly.contains(&step) {
            self.nearly.push(step);
        }
    }

    fn answer(&mut self, found: Found) -> io::Result<Answer> {
        let mut aliases =
            found.thing.page.as_ref().map_or(vec![], |p| p.aliases.iter().filter(|a| name_key(a) != name_key(&p.title)).cloned().collect());
        aliases.retain(|_| self.asked.stages.names);
        let page = found.thing.page.clone().unwrap_or(found.note);
        let mut because: Vec<Step> = Vec::new();
        for step in found.because {
            if !because.contains(&step) {
                because.push(step);
            }
        }
        let mut said = None;
        for name in aliases.iter().chain([&found.thing.name]) {
            said = said.or(self.says_in_text(&page, &words_of(name))?);
        }
        let used = vec![said.unwrap_or_else(|| cite(&page, None, &page.title))];
        let stage = if aliases.is_empty() { "links" } else { "names" };
        because.push(self.step(stage, format!("who \"{}\" is", found.thing.name), used, &[&Thing::of(&page)]));
        let has_page = found.thing.page.is_some();
        Ok(Answer { page: page.number, name: found.thing.name, aliases, source: page.source.clone(), slug: page.slug.clone(), has_page, because })
    }

    fn outcome(&self, verdict: Verdict, answers: Vec<Answer>) -> Outcome {
        Outcome {
            verdict,
            answers,
            trace: vec![],
            nearly: self.nearly.clone(),
            ran: self.ran.iter().copied().collect(),
            time: None,
            linked: vec![],
            complete: !self.cut,
        }
    }

    /// What fits everything asked. Never empty: if a part has no support, that part is named.
    fn want(&mut self, want: &Want, hint: &[&str]) -> Result<Vec<Found>, Stop> {
        if let Some(name) = &want.name {
            return Ok(vec![self.named(name, hint)?]);
        }
        let broad = || Stop::Broad("nothing in it narrows down what to look for".into());
        let mut pool: Option<Pool> = None;
        for tie in want.ties.iter().filter(|t| t.other != Other::Any) {
            let mut linked = self.tied(tie)?;
            if let Some(kind) = want.kind {
                linked.retain(|_, f| may_be(&f.thing, kind));
            }
            let kept = match pool.take() {
                None => linked,
                Some(before) => before
                    .into_iter()
                    .filter_map(|(k, mut f)| {
                        f.because.extend(linked.remove(&k)?.because);
                        Some((k, f))
                    })
                    .collect(),
            };
            if kept.is_empty() {
                return Err(Stop::Missing(say(want.kind, tie)));
            }
            pool = Some(kept);
        }
        if !want.about.is_empty() {
            pool = Some(self.about(pool, want)?);
        }
        for tie in want.ties.iter().filter(|t| t.other == Other::Any) {
            let mut kept = Pool::new();
            for (k, mut f) in pool.take().ok_or_else(broad)? {
                if let Some(step) = self.partners(&f, tie)?.into_iter().next().map(|(_, step)| step) {
                    f.because.push(step);
                    kept.insert(k, f);
                }
            }
            if kept.is_empty() {
                return Err(Stop::Missing(say(want.kind, tie)));
            }
            pool = Some(kept);
        }
        if let Some(like) = &want.like {
            pool = Some(self.alike(pool.take().ok_or_else(broad)?, like)?);
        }
        let pool = pool.ok_or_else(broad)?;
        self.cut |= pool.len() > self.limits.pages;
        Ok(pool.into_values().take(self.limits.pages).collect())
    }

    fn named(&mut self, name: &str, hint: &[&str]) -> Result<Found, Stop> {
        let unknown = || Stop::Missing(format!("no page is called \"{name}\""));
        let meant = match self.meant(name, hint)? {
            Meant::Unknown if !hint.is_empty() => self.meant(name, &[])?,
            meant => meant,
        };
        match meant {
            Meant::Unknown => Err(unknown()),
            Meant::Unclear(all) => {
                self.ran.insert("names");
                Err(Stop::Unclear {
                    what: format!("\"{name}\" is the name of more than one page"),
                    choices: all.into_iter().map(|n| n.slug).collect(),
                })
            }
            Meant::One(found) => {
                let page = self.page(found.page)?.ok_or_else(unknown)?;
                let thing = Thing::of(&page);
                let why = format!("\"{name}\" is {}{}", if found.alias { "another name of " } else { "" }, page.slug);
                let step = self.step(if found.alias { "names" } else { "links" }, why, vec![cite(&page, None, &found.text)], &[&thing]);
                Ok(Found { thing, note: page, because: vec![step] })
            }
        }
    }

    /// Without the names stage, a page answers only to its own title and slug.
    fn meant(&mut self, name: &str, hint: &[&str]) -> io::Result<Meant> {
        Ok(match names::resolve(self.view, name, hint)? {
            Meant::One(n) if n.alias && !self.asked.stages.names => Meant::Unknown,
            Meant::Unclear(all) if all[0].alias && !self.asked.stages.names => Meant::Unknown,
            meant => meant,
        })
    }

    /// Who a statement in a note means. None for the writer.
    fn who(&mut self, who: &Who, note: &Rc<Page>) -> io::Result<Option<Thing>> {
        Ok(match who {
            Who::Writer => None,
            // "Met in Lisbon" on somebody's own page is about them.
            Who::Open => matches!(note.kind.as_str(), "person" | "company").then(|| Thing::of(note)),
            Who::Named { name, link } => {
                if let Some(page) = link.as_ref().map(|l| self.target(l, note)).transpose()?.flatten() {
                    return Ok(Some(Thing::of(&page)));
                }
                if let Meant::One(found) = self.meant(name, &[])?
                    && let Some(page) = self.page(found.page)?
                {
                    if found.alias {
                        self.ran.insert("names");
                    }
                    return Ok(Some(Thing::of(&page)));
                }
                Some(Thing { page: None, name: name.clone() })
            }
        })
    }

    /// The page a link in a note leads to, if the caller can read it.
    fn target(&mut self, link: &str, note: &Page) -> io::Result<Option<Rc<Page>>> {
        let link = link.split(['#', '?']).next().unwrap_or_default().trim_end_matches(".md").trim_start_matches('/');
        let mut folder: Vec<&str> = note.slug.split('/').collect();
        folder.pop();
        let mut rest = link;
        loop {
            if let Some(next) = rest.strip_prefix("../") {
                folder.pop();
                rest = next;
            } else if let Some(next) = rest.strip_prefix("./") {
                rest = next;
            } else {
                break;
            }
        }
        let beside = folder.iter().copied().chain([rest]).collect::<Vec<_>>().join("/");
        for slug in [beside.as_str(), rest] {
            let named = self.view.named(&name_key(slug))?;
            if let Some(name) = named.iter().find(|n| n.source == note.source && n.slug == slug) {
                return self.page(name.page);
            }
        }
        Ok(None)
    }

    /// What a page's passages state, without sentences that repeat a replaced claim.
    fn statements(&mut self, page: &Rc<Page>, only: Option<&BTreeSet<u32>>) -> io::Result<Vec<Statement>> {
        let day = page.date.as_deref().and_then(|d| self.asked.zone.day(d));
        let facts = self.facts(page.number)?;
        let mut out = Vec::new();
        for (passage, text) in self.view.passages(page.number)? {
            if only.is_some_and(|only| !only.contains(&passage)) {
                continue;
            }
            for sentence in beliefs::sentences(&text) {
                let said = said::read(sentence, day);
                if said.is_empty() {
                    continue;
                }
                if beliefs::stale(sentence, &facts, self.asked.today) {
                    self.ran.insert("beliefs");
                    continue;
                }
                out.extend(said.into_iter().map(|said| Statement { said, page: page.clone(), passage, sentence: sentence.to_owned() }));
            }
        }
        Ok(out)
    }

    /// Statements in the passages that have some of these words. With a time, only notes from that time and notes without a date decide whether
    /// something may have been missed. A few from other times are read too: they show what came close, and some give a date in the text.
    fn search(&mut self, words: &str, when: Option<Span>) -> io::Result<Vec<Statement>> {
        const OTHER_TIMES: usize = 50;
        let all = self.view.pages(None)?;
        let mut sets = vec![(all.clone(), self.limits.passages)];
        if let Some(when) = when {
            let undated = &all - self.view.dated(&Span { from: None, to: None })?;
            sets = vec![(self.view.dated(&when)? | undated, self.limits.passages), (all, OTHER_TIMES)];
        }
        let mut places: Vec<(u32, u32)> = Vec::new();
        for (i, (within, most)) in sets.iter().enumerate() {
            let hits = self.view.find(words, within, *most)?;
            self.cut |= hits.more && i == 0;
            places.extend(hits.items.iter().map(|h| (h.page, h.number)));
        }
        self.read(places)
    }

    /// The statements in these passages, in an order that doesn't depend on page numbers.
    fn read(&mut self, places: Vec<(u32, u32)>) -> io::Result<Vec<Statement>> {
        let mut by_page: BTreeMap<Key, (Rc<Page>, BTreeSet<u32>)> = BTreeMap::new();
        for (number, passage) in places {
            if let Some(page) = self.page(number)? {
                by_page.entry(key(&page)).or_insert((page, BTreeSet::new())).1.insert(passage);
            }
        }
        let mut out = Vec::new();
        for (page, passages) in by_page.into_values() {
            if self.late() {
                break;
            }
            out.extend(self.statements(&page, Some(&passages))?);
        }
        Ok(out)
    }

    /// Who is at the other end: the caller, their organizations, or what a nested phrase finds.
    fn others(&mut self, tie: &Tie) -> Result<Vec<Found>, Stop> {
        let me = self.asked.me.map(|me| self.page(me)).transpose()?.flatten();
        let own = |page: Rc<Page>| Found { thing: Thing::of(&page), note: page, because: vec![] };
        Ok(match &tie.other {
            Other::Me => me.into_iter().map(own).collect(),
            Other::Us => {
                let mut out = Vec::new();
                for org in self.asked.us.clone() {
                    out.extend(self.page(org)?.map(own));
                }
                if let Some(me) = me {
                    if out.is_empty() {
                        for (org, _) in self.linked(&Thing::of(&me), "works_at", Way::From, None, Status::Now)? {
                            out.extend(org.page.map(own));
                        }
                    }
                    out.push(own(me));
                }
                out
            }
            Other::Page(want) => {
                let hint: &[&str] = match (tie.link, tie.from) {
                    ("attended", true) => kinds("meeting"),
                    (MET, _) | ("founded" | "advises" | "works_at" | "attended", false) => kinds("person"),
                    ("invested_in", false) => &[],
                    _ => kinds("company"),
                };
                self.want(want, hint)?
            }
            Other::Any => vec![],
        })
    }

    /// Everything with this link to one of the others, from stored links and from what notes say.
    fn tied(&mut self, tie: &Tie) -> Result<Pool, Stop> {
        let others = self.others(tie)?;
        let when = self.time(tie.when);
        let mut out = Pool::new();
        let mut add = |thing: Thing, note: &Rc<Page>, before: &[Step], step: Step| {
            let found = out.entry(thing.key()).or_insert_with(|| Found { thing, note: note.clone(), because: before.to_vec() });
            if !found.because.contains(&step) {
                found.because.push(step);
            }
        };
        for other in &others {
            if tie.link == MET {
                for (thing, step) in self.met(&other.thing, tie, when)? {
                    add(thing, &other.note, &other.because, step);
                }
                continue;
            }
            for (thing, step) in self.linked(&other.thing, tie.link, if tie.from { Way::To } else { Way::From }, when, tie.status)? {
                if let Some(step) = self.placed(step, &thing, tie)? {
                    add(thing, &other.note, &other.because, step);
                }
            }
        }
        for Told { thing, note, other, step } in self.told(tie, &others, when)? {
            add(thing, &note, other.map_or(&[], |i| &others[i].because), step);
        }
        Ok(out)
    }

    /// Finds the statements that make a tie, in notes. The writer of a note the caller may read is taken to be the caller's side.
    fn told(&mut self, tie: &Tie, others: &[Found], when: Option<Span>) -> Result<Vec<Told>, Stop> {
        let ours = matches!(tie.other, Other::Me | Other::Us);
        let words = if !tie.at.is_empty() {
            tie.at.join(" ")
        } else if ours {
            question::words_for(tie.link)
        } else {
            others.iter().map(|o| o.thing.name.as_str()).collect::<Vec<_>>().join(" ")
        };
        let mut fits = Vec::new();
        for s in self.search(&words, when)? {
            let same = links::same_relation(tie.link).contains(&s.said.link) || tie.link == s.said.link;
            if !same || !has_words(&format!("{} {}", s.sentence, s.page.title), &tie.at) {
                continue;
            }
            let ends = if tie.from {
                [(&s.said.from, &s.said.to), (&s.said.to, &s.said.from)]
            } else {
                [(&s.said.to, &s.said.from), (&s.said.from, &s.said.to)]
            };
            for (want, other) in ends.into_iter().take(if tie.link == MET { 2 } else { 1 }) {
                let Some(thing) = self.who(want, &s.page)? else {
                    continue;
                };
                let matched = match self.who(other, &s.page)? {
                    None if ours => None,
                    None => continue,
                    Some(o) => match others.iter().position(|x| x.thing.key() == o.key()) {
                        Some(i) => Some(i),
                        None => continue,
                    },
                };
                fits.push((thing, matched, s.clone()));
            }
        }
        let mut out = Vec::new();
        for (thing, matched, s) in &fits {
            let day = s.page.date.as_deref().and_then(|d| self.asked.zone.day(d)).map(|d| Span::of(d, d));
            let happened = s.said.when.or(day);
            let label = thing.label();
            let note = Thing::of(&s.page);
            let said = vec![cite(&s.page, Some(s.passage), &s.sentence)];
            let off = when.and_then(|when| match happened {
                Some(h) if when.holds(&h) => None,
                Some(h) if !when.touches(&h) => Some(format!("{} says this of {label}, but for {h} (asked: {when})", s.page.slug)),
                _ => Some(format!("{} says this of {label}, but not on which day (asked: {when})", s.page.slug)),
            });
            if s.said.denied {
                self.almost(format!("{} says this didn't happen with {label}", s.page.slug), said, &[&note, thing]);
                continue;
            }
            if let Some(why) = off {
                self.almost(why, said, &[&note, thing]);
                continue;
            }
            if links::can_end(tie.link) && when.is_none() && tie.status != Status::Ever && (tie.status == Status::Ended) != s.said.past {
                continue;
            }
            if let Some(no) = self.denied(thing, tie, happened, &s.page)? {
                self.ran.insert("beliefs");
                let no_said = cite(&no.page, Some(no.passage), &no.sentence);
                self.almost(format!("{} says this didn't happen with {label}", no.page.slug), vec![no_said], &[&note, &Thing::of(&no.page), thing]);
                continue;
            }
            let mut why = format!("{} says so", s.page.slug);
            if let Some(h) = happened {
                why += &format!(", for {h}");
            }
            if let Some(when) = when {
                why += &format!(" (asked: {when})");
            }
            if matched.is_none() {
                why += "; its writer is taken to be you";
            }
            let step = self.step("links", why, said, &[&note, thing]);
            out.push(Told { thing: thing.clone(), note: s.page.clone(), other: *matched, step });
        }
        Ok(out)
    }

    /// Another note that says this didn't happen, written on that day or later.
    fn denied(&mut self, thing: &Thing, tie: &Tie, happened: Option<Span>, note: &Rc<Page>) -> io::Result<Option<Statement>> {
        if !self.asked.stages.beliefs {
            return Ok(None);
        }
        let day = |p: &Page, zone: &crate::day::Zone| p.date.as_deref().and_then(|d| zone.day(d));
        let since = happened.and_then(|h| h.from).or(day(note, &self.asked.zone));
        // The passages that have both the name and one of these words come first, so a few are enough.
        const READ: usize = 20;
        let names = thing.page.iter().flat_map(|p| &p.aliases).fold(thing.name.clone(), |all, a| all + " " + a);
        let found = self.view.find(&format!("{names} {}", said::DENIALS), &self.view.pages(None)?, READ)?;
        for s in self.read(found.items.iter().map(|h| (h.page, h.number)).collect())? {
            let same_time = match (s.said.when, happened) {
                (Some(a), Some(b)) => a.touches(&b),
                _ => day(&s.page, &self.asked.zone).is_none_or(|d| since.is_none_or(|since| since <= d)),
            };
            if s.said.denied && s.said.link == tie.link && same_time {
                let ends = [self.who(&s.said.from, &s.page)?, self.who(&s.said.to, &s.page)?];
                if ends.iter().flatten().any(|t| t.key() == thing.key()) {
                    return Ok(Some(s));
                }
            }
        }
        Ok(None)
    }

    /// Things linked to `at` by stored links that fit a time and a status, and what says so.
    fn linked(&mut self, at: &Thing, link: &str, way: Way, when: Option<Span>, status: Status) -> io::Result<Vec<(Thing, Step)>> {
        let Some(at_page) = at.page.clone() else {
            return Ok(vec![]);
        };
        let mut by_page: BTreeMap<Key, (Thing, Vec<Link>)> = BTreeMap::new();
        for kind in links::same_relation(link) {
            let part = self.view.links(at_page.number, way, kind, self.limits.links)?;
            self.cut |= part.more;
            for mut l in part.items {
                let Some(other) = self.page(if way == Way::From { l.to } else { l.from })? else {
                    continue;
                };
                if *kind == "attended" && l.start.is_none() {
                    let meeting = if way == Way::From { &other } else { &at_page };
                    l.start = meeting.date.as_deref().and_then(|d| self.asked.zone.day(d)).map(|d| Span::of(d, d));
                }
                let mut facts = self.facts(at_page.number)?.to_vec();
                facts.extend(self.facts(other.number)?.iter().cloned());
                if !l.quote.is_empty() && beliefs::stale(&l.quote, &facts, self.asked.today) {
                    self.ran.insert("beliefs");
                    continue;
                }
                by_page.entry(key(&other)).or_insert_with(|| (Thing::of(&other), vec![])).1.push(l);
            }
        }
        let mut out = Vec::new();
        for (thing, statements) in by_page.into_values() {
            let (from, to) = if way == Way::From { (at, &thing) } else { (&thing, at) };
            let held = links::held(&statements.iter().collect::<Vec<_>>());
            let fits = links::fits(link, &held, when, status, self.asked.today);
            let mut used: Vec<Cite> = Vec::new();
            for l in &statements {
                if let Some(page) = self.page(l.said_in)? {
                    let c = cite(&page, None, &l.quote);
                    if !used.contains(&c) {
                        used.push(c);
                    }
                }
            }
            let mut why = format!("{} {link} {}", from.label(), to.label());
            if let Some(start) = held.iter().rev().find_map(|h| h.start) {
                why += &format!(", {start}");
            }
            if let Some(when) = when {
                why += &format!(" (asked: {when})");
            }
            match fits {
                Fits::Yes => {}
                Fits::Undated => {
                    self.almost(format!("{why}, but the day isn't known"), used, &[from, to]);
                    continue;
                }
                Fits::No if when.is_some() => {
                    self.almost(why, used, &[from, to]);
                    continue;
                }
                Fits::No => continue,
            }
            let step = self.step("links", why, used, &[from, to]);
            out.push((thing, step));
        }
        Ok(out)
    }

    /// The people who were at a meeting with this one, by stored links.
    fn met(&mut self, person: &Thing, tie: &Tie, when: Option<Span>) -> io::Result<Vec<(Thing, Step)>> {
        let mut out = Vec::new();
        for (meeting, first) in self.linked(person, "attended", Way::From, when, Status::Ever)? {
            if self.late() {
                break;
            }
            let Some(first) = self.placed(first, &meeting, tie)? else {
                continue;
            };
            for (other, second) in self.linked(&meeting, "attended", Way::To, None, Status::Ever)? {
                if other.key() == person.key() {
                    continue;
                }
                let mut step = first.clone();
                step.why = format!("{}; {}", first.why, second.why);
                step.used.extend(second.used.into_iter().filter(|c| !first.used.contains(c)));
                step.through.extend(second.through);
                out.push((other, step));
            }
        }
        Ok(out)
    }

    /// Adds where it happened to a step. None if nothing says it happened there.
    fn placed(&mut self, mut step: Step, thing: &Thing, tie: &Tie) -> io::Result<Option<Step>> {
        if tie.at.is_empty() || step.used.iter().any(|c| has_words(&c.quote, &tie.at)) {
            return Ok(Some(step));
        }
        let Some(page) = &thing.page else {
            return Ok(None);
        };
        Ok(self.says(page, &tie.at)?.map(|c| {
            step.used.push(c);
            step
        }))
    }

    /// The sentence on a page that has these words, unless it repeats a replaced claim.
    fn says(&mut self, page: &Rc<Page>, words: &[String]) -> io::Result<Option<Cite>> {
        if has_words(&page.title, words) {
            return Ok(Some(cite(page, None, &page.title)));
        }
        self.says_in_text(page, words)
    }

    fn says_in_text(&mut self, page: &Rc<Page>, words: &[String]) -> io::Result<Option<Cite>> {
        let facts = self.facts(page.number)?;
        for (n, text) in self.view.passages(page.number)? {
            if let Some(sentence) = beliefs::sentence_with(&text, words, &facts, self.asked.today) {
                return Ok(Some(cite(page, Some(n), sentence)));
            }
        }
        Ok(facts.iter().find(|f| current(f, self.asked.today) && has_words(&f.text, words)).map(|f| cite_fact(f, page)))
    }

    /// Keeps what is about these words, or looks for some if there is nothing yet.
    fn about(&mut self, pool: Option<Pool>, want: &Want) -> Result<Pool, Stop> {
        let words = want.about.join(" ");
        let pool = match pool {
            Some(pool) => pool,
            None => {
                let mut within = Pages::new();
                for kind in kinds(want.kind.unwrap_or_default()) {
                    within |= self.view.pages(Some(kind))?;
                }
                let hits = self.view.find(&words, &within, self.limits.passages)?;
                self.cut |= hits.more;
                let mut pool = Pool::new();
                for hit in hits.items {
                    if let Some(page) = self.page(hit.page)? {
                        pool.insert(key(&page), Found { thing: Thing::of(&page), note: page, because: vec![] });
                    }
                }
                pool
            }
        };
        let mut kept = Pool::new();
        for (k, mut f) in pool {
            let on_page = f.thing.page.clone().map(|p| self.says(&p, &want.about)).transpose()?.flatten();
            let said = on_page.or_else(|| f.because.iter().flat_map(|s| &s.used).find(|c| has_words(&c.quote, &want.about)).cloned());
            if let Some(c) = said {
                let step = self.step("links", format!("{} is about \"{words}\"", f.thing.label()), vec![c], &[&f.thing]);
                f.because.push(step);
                kept.insert(k, f);
            }
        }
        if kept.is_empty() { Err(Stop::Missing(format!("a {} about \"{words}\"", want.kind.unwrap_or("page")))) } else { Ok(kept) }
    }

    /// What this thing has a link of one kind to: by stored links, by its own page, or by the sentences that led to it.
    fn partners(&mut self, found: &Found, tie: &Tie) -> io::Result<Vec<(Option<Thing>, Step)>> {
        let when = self.time(tie.when);
        let mut out: Vec<(Option<Thing>, Step)> = Vec::new();
        for (thing, step) in self.linked(&found.thing, tie.link, if tie.from { Way::From } else { Way::To }, when, tie.status)? {
            out.push((Some(thing), step));
        }
        let mut told = Vec::new();
        for c in found.because.iter().flat_map(|s| &s.used) {
            if let (Some(passage), Some(page)) = (c.passage, self.page(c.number)?) {
                told.extend(self.statements(&page, Some(&BTreeSet::from([passage])))?.into_iter().filter(|s| s.sentence == c.quote));
            }
        }
        if let Some(page) = &found.thing.page {
            told.extend(self.statements(page, None)?);
        }
        for s in told {
            let (this, other) = if tie.from { (&s.said.from, &s.said.to) } else { (&s.said.to, &s.said.from) };
            let status = !links::can_end(tie.link) || tie.status == Status::Ever || (tie.status == Status::Ended) == s.said.past;
            if s.said.link != tie.link || s.said.denied || !status || self.who(this, &s.page)?.is_none_or(|t| t.key() != found.thing.key()) {
                continue;
            }
            let other = if *other == Who::Open { None } else { self.who(other, &s.page)? };
            if out.iter().any(|(o, _)| o.as_ref().map(Thing::key) == other.as_ref().map(Thing::key)) {
                continue;
            }
            let name = other.as_ref().map_or("something", |o| o.label());
            let why = format!("{} {} {name}, {} says", found.thing.label(), tie.link, s.page.slug);
            let note = Thing::of(&s.page);
            let mut through = vec![&note, &found.thing];
            through.extend(&other);
            let step = self.step("links", why, vec![cite(&s.page, Some(s.passage), &s.sentence)], &through);
            out.push((other, step));
        }
        Ok(out)
    }

    /// Keeps what does work like what `like` finds, and says how close it is.
    fn alike(&mut self, pool: Pool, like: &Want) -> Result<Pool, Stop> {
        let targets = self.want(like, &[])?;
        if targets.len() > 1 && !like.many {
            return Err(Stop::Unclear {
                what: format!("\"that {}\" fits more than one", like.kind.unwrap_or("page")),
                choices: targets.iter().map(|t| t.thing.name.clone()).collect(),
            });
        }
        let mut kept = Pool::new();
        for target in &targets {
            for (k, f) in &pool {
                if self.late() {
                    break;
                }
                let steps = self.closeness(f, target, &like.about)?;
                if !steps.is_empty() {
                    let found = kept.entry(k.clone()).or_insert_with(|| f.clone());
                    found.because.extend(target.because.iter().cloned());
                    found.because.extend(steps);
                }
            }
        }
        let names: Vec<&str> = targets.iter().map(|t| t.thing.label()).collect();
        if kept.is_empty() { Err(Stop::Missing(format!("work similar to {}", names.join(" or ")))) } else { Ok(kept) }
    }

    /// What this person or company does now that is like the target, and what says so. Empty if nothing is.
    fn closeness(&mut self, found: &Found, target: &Found, words: &[String]) -> Result<Vec<Step>, Stop> {
        let mut works: Vec<(Rc<Page>, Option<Step>)> = Vec::new();
        let tie = |link, status| Tie { link, from: true, other: Other::Any, when: None, status, at: vec![] };
        let left: Vec<Key> = self.partners(found, &tie("works_at", Status::Ended))?.into_iter().filter_map(|(t, _)| t).map(|t| t.key()).collect();
        for link in [tie("founded", Status::Ever), tie("works_at", Status::Now)] {
            for (thing, step) in self.partners(found, &link)? {
                let Some(thing) = thing else { continue };
                // The company they are compared with isn't similar to itself.
                if thing.key() == target.thing.key() {
                    return Ok(vec![]);
                }
                if let Some(page) = thing.page.clone().filter(|_| !left.contains(&thing.key())) {
                    works.push((page, Some(step)));
                }
            }
        }
        works.push((found.thing.page.clone().unwrap_or_else(|| found.note.clone()), None));
        let mut seen = Pages::new();
        works.retain(|(w, _)| seen.insert(w.number));
        let own = found.thing.page.clone();
        let facts = own.as_ref().map(|p| self.facts(p.number)).transpose()?.unwrap_or_default();
        let mut within: Pages = works.iter().map(|(w, _)| w.number).collect();
        within.extend(facts.iter().filter(|f| current(f, self.asked.today)).map(|f| f.number));
        let near = match &target.thing.page {
            Some(page) => self.view.like(page.number, &within, self.limits.passages)?,
            None => crate::Part { items: vec![], more: false },
        };
        self.cut |= near.more;
        let compared = !near.items.is_empty();
        for hit in near.items {
            if hit.score < self.limits.alike {
                break;
            }
            let why = |what: &str| format!("{what} is similar to {} ({:.2})", target.thing.label(), hit.score);
            if let Some(fact) = facts.iter().find(|f| f.number == hit.page) {
                let step = self.step(
                    "likeness",
                    why(&fact.text),
                    vec![cite_fact(fact, own.as_ref().unwrap_or(&found.note))],
                    &[&found.thing, &target.thing],
                );
                return Ok(vec![step]);
            }
            let Some((work, link)) = works.iter().find(|(w, _)| w.number == hit.page).cloned() else {
                continue;
            };
            let about = self.facts(work.number)?;
            let text = self.view.passages(work.number)?.into_iter().find(|(n, _)| *n == hit.number).map(|(_, t)| t).unwrap_or_default();
            if let Some(sentence) = beliefs::sentences(&text).find(|s| !beliefs::stale(s, &about, self.asked.today)) {
                let step = self.step("likeness", why(&work.slug), vec![cite(&work, Some(hit.number), sentence)], &[&Thing::of(&work), &target.thing]);
                return Ok(link.into_iter().chain([step]).collect());
            }
        }
        if compared || words.is_empty() {
            return Ok(vec![]);
        }
        // Without embeddings, only the question's own words can show it.
        for (work, link) in works {
            if let Some(cited) = self.says(&work, words)? {
                let why = format!("{} says \"{}\", like {}; there are no embeddings to compare", work.slug, words.join(" "), target.thing.label());
                let step = self.step("likeness", why, vec![cited], &[&Thing::of(&work), &target.thing]);
                return Ok(link.into_iter().chain([step]).collect());
            }
        }
        Ok(vec![])
    }

    /// For a question that isn't one for the steps: what the names in it stand for, what is believed about them, the pages its first
    /// results link to, and its time.
    fn plain(&mut self, why: String) -> io::Result<Outcome> {
        let words = when::words(&self.asked.text);
        let times = when::times(&words, self.asked.today);
        let mut outcome = self.outcome(Verdict::NotNeeded { why }, vec![]);
        if let [one] = &times[..]
            && !when::asks_length(&words)
        {
            outcome.time = self.time(Some(one.span));
        }
        let mut named: Vec<(Rc<Page>, usize, usize)> = Vec::new();
        let mut i = 0;
        while i < words.len() {
            let mut next = i + 1;
            for n in (1..=6.min(words.len() - i)).rev() {
                let part = &words[i..i + n];
                let looks_like_name = part.iter().any(|w| w.name || w.quoted || w.text.contains(['-', '/'])) || n > 2;
                if !looks_like_name || part.iter().all(|w| question::is_common(&w.text)) {
                    continue;
                }
                let said = self.asked.text[part[0].from..part[n - 1].to].to_owned();
                match self.named(&said, &[]) {
                    Ok(found) => {
                        outcome.trace.extend(found.because);
                        named.push((found.note, i, i + n));
                    }
                    Err(Stop::Io(e)) => return Err(e),
                    Err(Stop::Unclear { what, choices }) => outcome.verdict = Verdict::Unclear { what, choices },
                    Err(_) => continue,
                }
                next = i + n;
                break;
            }
            i = next;
        }
        let in_name = |i: usize| named.iter().any(|(_, a, b)| (*a..*b).contains(&i));
        let in_time = |i: usize| times.iter().any(|t| (t.first..=t.last).contains(&i));
        let content: Vec<String> = words
            .iter()
            .enumerate()
            .filter(|(i, w)| !question::is_common(&w.text) && !in_name(*i) && !in_time(*i))
            .map(|(_, w)| w.text.clone())
            .collect();
        let past = words.iter().any(|w| {
            matches!(w.text.as_str(), "previously" | "originally" | "formerly" | "used" | "history" | "changed" | "change" | "before" | "earlier")
        });
        for (page, ..) in named {
            outcome.trace.extend(self.believed(&page, &content, outcome.time, past)?);
        }
        if self.asked.stages.links {
            self.follow(&content, &mut outcome)?;
        }
        if words.iter().take(4).any(|w| matches!(w.text.as_str(), "list" | "every" | "all" | "each")) {
            self.count(&content, &mut outcome)?;
        }
        outcome.ran = self.ran.iter().copied().collect();
        outcome.complete = !self.cut;
        Ok(outcome)
    }

    /// The facts about a page that share a word with the question: those believed now, or at the time asked about.
    fn believed(&mut self, page: &Rc<Page>, words: &[String], time: Option<Span>, past: bool) -> io::Result<Vec<Step>> {
        const MOST: usize = 5;
        let facts = self.facts(page.number)?;
        let today = self.asked.today;
        let mut fit: Vec<(usize, &Fact)> = facts
            .iter()
            .filter(|f| match time {
                _ if past => true,
                Some(span) => beliefs::believed_in(f, &facts, &span),
                None => current(f, today),
            })
            .map(|f| (words.iter().filter(|w| has_words(&f.text, std::slice::from_ref(*w))).count(), f))
            .filter(|(n, _)| *n > 0)
            .collect();
        fit.sort_by(|(a, f), (b, g)| b.cmp(a).then(g.from.cmp(&f.from)).then(f.text.cmp(&g.text)));
        let mut out = Vec::new();
        for (_, f) in fit.into_iter().take(MOST) {
            let why = if current(f, today) {
                format!("believed now about {}{}", page.slug, f.from.map_or(String::new(), |d| format!(", since {d}")))
            } else {
                let next = beliefs::latest(f, &facts).filter(|n| n.number != f.number);
                format!("no longer believed about {}{}", page.slug, next.map_or(String::new(), |n| format!("; now: \"{}\"", n.text)))
            };
            out.push(self.step("beliefs", why, vec![cite_fact(f, page)], &[&Thing::of(page)]));
        }
        Ok(out)
    }

    /// Follows the links in the sentences of the first results that are about the question.
    fn follow(&mut self, words: &[String], outcome: &mut Outcome) -> io::Result<()> {
        const RESULTS: usize = 5;
        let shared = |text: &str| words.iter().filter(|w| has_words(text, std::slice::from_ref(*w))).count();
        let mut seen: Pages = self.asked.found.iter().take(RESULTS).map(|(p, _)| *p).collect();
        for (number, passage) in self.asked.found.iter().take(RESULTS) {
            let Some(page) = self.page(*number)? else {
                continue;
            };
            let Some((_, text)) = self.view.passages(*number)?.into_iter().find(|(n, _)| n == passage) else {
                continue;
            };
            let facts = self.facts(*number)?;
            for sentence in beliefs::sentences(&text).filter(|s| shared(s) >= 2.min(words.len()) && !beliefs::stale(s, &facts, self.asked.today)) {
                for (_, target) in said::links(sentence) {
                    let Some(to) = self.target(&target, &page)? else {
                        continue;
                    };
                    if outcome.linked.len() >= self.limits.linked || !seen.insert(to.number) {
                        continue;
                    }
                    let why = format!("{} links to {}", page.slug, to.slug);
                    outcome.trace.push(self.step("links", why, vec![cite(&page, Some(*passage), sentence)], &[&Thing::of(&page), &Thing::of(&to)]));
                    outcome.linked.push((*number, to.number));
                }
            }
        }
        Ok(())
    }

    /// For a question that wants everything: whether more passages fit than the caller asked for.
    fn count(&mut self, words: &[String], outcome: &mut Outcome) -> io::Result<()> {
        if words.is_empty() {
            return Ok(());
        }
        let hits = self.view.find(&words.join(" "), &self.view.pages(None)?, self.limits.passages)?;
        let mut fit = Pages::new();
        for hit in &hits.items {
            let text = self.view.passages(hit.page)?.into_iter().find(|(n, _)| *n == hit.number);
            if text.is_some_and(|(_, t)| has_words(&t, words)) {
                fit.insert(hit.page);
            }
        }
        if fit.len() > self.asked.count as u64 {
            self.cut = true;
            let why = format!("{} notes have all of \"{}\", and {} results were asked for", fit.len(), words.join(" "), self.asked.count);
            outcome.trace.push(self.step("links", why, vec![], &[]));
        }
        Ok(())
    }
}

fn words_of(name: &str) -> Vec<String> {
    name_key(name).split(' ').map(String::from).collect()
}

/// The part of the question that a tie stands for.
fn say(kind: Option<&str>, tie: &Tie) -> String {
    let other = match &tie.other {
        Other::Me => "you".into(),
        Other::Us => "your organization".into(),
        Other::Any => "anything".into(),
        Other::Page(w) => w.name.clone().unwrap_or_else(|| format!("that {}", w.kind.unwrap_or("page"))),
    };
    let what = kind.unwrap_or("page");
    let mut out = match (tie.link, tie.from) {
        (MET, _) => format!("a {what} who met {other}"),
        (link, true) => format!("a {what} with a \"{link}\" link to {other}"),
        (link, false) => format!("a {what} with a \"{link}\" link from {other}"),
    };
    if !tie.at.is_empty() {
        out += &format!(" in {}", tie.at.join(" "));
    }
    if let Some(when) = tie.when {
        out += &format!(", {when}");
    }
    out
}
