//! What there is to say about somebody or something at a glance, what happened to it and when, and what was changed lately.
//!
//! As in `links`, no answer has the number of a page or fact in it, no order comes from one, and nothing says how much there is that the caller
//! doesn't see.

use crate::links::{CONTEXT, Edge, Reading, STATES, Stand, Told, Ways, kind_of, short};
use crate::lookup::{Sort, aliases, micros};
use crate::recall::Name;
use gbrain_records::rows::{Fact, Page};
use gbrain_records::store::Result;
use gbrain_save::time::{instant, today};
use gbrain_steps::day::Day;
use gbrain_steps::name_key;
use serde::Deserialize;
use serde_json::{Value, json};
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, HashSet};

/// The same numbers as in src/core/verbs/entity-card.ts and src/core/mentions/referrers.ts.
const EDGES: usize = 10;
const THREADS: usize = 3;
const THREAD_DAYS: i32 = 90;
const OTHERS: usize = 3;
const GROUP_ROWS: usize = 10;
const CARD_ROWS: usize = 50;
const LINE: usize = 160;
const LEAD: usize = 200;
/// Pages with a link to or from somebody that are read for what they say happened to him, the last changed first.
const TELLERS: usize = 1000;
/// Pages that are looked at for what was changed lately.
const LATELY: usize = 20_000;

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Cards {
    pub names: Vec<String>,
    /// The source to look in first.
    pub first: Option<String>,
    /// Only who it is and how the page begins.
    pub brief: bool,
    /// For a name that nothing has: no pages that are called nearly so.
    pub exact: bool,
    /// Also the pages that link to it.
    pub linked: bool,
    /// How many of the facts about it.
    pub facts: usize,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct History {
    pub slug: String,
    pub first: Option<String>,
    /// The first and the last day.
    pub from: Option<String>,
    pub to: Option<String>,
    pub limit: usize,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Salient {
    /// Seconds since 1970.
    pub since: i64,
    pub prefixes: Vec<String>,
    pub limit: usize,
}

/// A page that a name can mean, in the order in which it's meant.
type Meant = (usize, u8, bool, Reverse<i64>, String, u64);

impl Reading<'_> {
    /// The sources that he reads, `first` before all others, then everybody's, then those that somebody owns.
    fn sources(&self, first: Option<&String>) -> Vec<String> {
        let access = self.brain.records.store().newest().access.clone();
        let mut all: Vec<String> = self.brain.lookup.sources().into_iter().collect();
        all.sort_by_cached_key(|s| (Some(s) != first, !access.is_everybodys(s), s.clone()));
        all
    }

    /// The pages that he can mean by this name, the likeliest first.
    fn meant(&self, name: &str, sources: &[String]) -> Result<Vec<Meant>> {
        let key = name_key(name);
        let mut all = Vec::new();
        for page in &self.brain.lookup.named(&key, &self.readable) {
            let Some(p) = self.snapshot.read_page(self.caller, page.into())? else { continue };
            let ends_so = p.slug.rsplit('/').next().is_some_and(|end| name_key(end) == key);
            let how = if aliases(&p).iter().any(|a| name_key(a) == key) {
                0
            } else if name_key(&p.slug) == key {
                1
            } else if name_key(&p.title) == key {
                2
            } else {
                3
            };
            let source = sources.iter().position(|s| *s == p.source).unwrap_or(sources.len());
            all.push((source, how, !ends_so, Reverse(changed(&p)), p.slug, u64::from(page)));
        }
        all.sort_unstable();
        Ok(all)
    }

    pub fn cards(&self, ask: &Cards, now: u64) -> Result<Told> {
        let sources = self.sources(ask.first.as_ref());
        let mut told = Told::default();
        for name in &ask.names {
            let mut pages = self.meant(name, &sources)?.into_iter().map(|m| m.5);
            let mut row = match pages.next() {
                Some(page) if ask.brief => self.brief(page)?,
                Some(page) => self.card(page, ask, now)?,
                None => None,
            };
            let others: Vec<(u64, Option<f32>)> = if row.is_some() { pages.take(OTHERS).map(|p| (p, None)).collect() } else if ask.exact { Vec::new() } else { self.near(name)? };
            let mut near = Vec::new();
            for (page, share) in others {
                near.extend(self.head(page)?.map(|h| json!({ "slug": h.slug, "title": h.title, "source_id": h.source, "share": share })));
            }
            let row = row.get_or_insert_with(|| json!({ "found": false }));
            (row["name"], row["others"]) = (json!(name), json!(near));
            told.rows.push(row.take());
        }
        Ok(told)
    }
    /// Pages whose name is like this one.
    fn near(&self, name: &str) -> Result<Vec<(u64, Option<f32>)>> {
        let mut all = Vec::new();
        for (page, share) in self.brain.lookup.like(name, &self.readable, OTHERS) {
            all.extend(self.head(page.into())?.map(|h| (share, h.slug.clone(), h.source.clone(), u64::from(page))));
        }
        all.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| (&a.1, &a.2).cmp(&(&b.1, &b.2))));
        Ok(all.into_iter().take(OTHERS).map(|a| (a.3, Some(a.0))).collect())
    }

    /// Who it is, and what the page says first.
    fn about(&self, page: u64) -> Result<Option<(Page, String, Value)>> {
        let Some(p) = self.snapshot.read_page(self.caller, page)? else { return Ok(None) };
        let text = self.snapshot.read_body(self.caller, page)?.map(|b| b.truth).unwrap_or_default();
        let mut aka: Vec<String> = aliases(&p);
        aka.sort_unstable();
        aka.dedup();
        let row = json!({
            "found": true, "slug": p.slug, "source_id": p.source, "title": p.title, "type": Some(&p.kind).filter(|k| !k.is_empty()), "aka": aka,
            "trust_tier": if p.trust.is_empty() { "unknown" } else { &p.trust },
        });
        Ok(Some((p, text, row)))
    }
    fn brief(&self, page: u64) -> Result<Option<Value>> {
        let Some((_, text, mut row)) = self.about(page)? else { return Ok(None) };
        row["lead"] = cut(&prose(&text).collect::<Vec<_>>().join(" "), LEAD).into();
        let from: BTreeSet<u64> = self.edges(page, Ways::In)?.into_iter().map(|e| e.from).collect();
        row["referenced_by_count"] = from.len().into();
        Ok(Some(row))
    }

    fn card(&self, page: u64, ask: &Cards, now: u64) -> Result<Option<Value>> {
        let Some((p, text, mut row)) = self.about(page)? else { return Ok(None) };
        row["summary"] = summary(&p, &text).into();
        row["updated_at"] = Some(&p.updated_at).filter(|t| !t.is_empty()).map_or(Value::Null, |t| json!(t));
        if let Some(status) = self.head(page)?.and_then(|h| h.status.clone()) {
            row["page_status"] = status.into();
        }

        let mut entries = self.snapshot.read_entries(self.caller, page)?;
        entries.sort_by(|a, b| (&b.date, &a.summary, &a.detail).cmp(&(&a.date, &b.summary, &b.detail)));
        row["last_timeline_date"] = entries.first().map_or(Value::Null, |e| json!(e.date));
        let name = Name { source_id: p.source.clone(), entity_slug: p.slug.clone() };
        let facts = self.brain.remembered_of(self.caller, &name, false, now)?;
        let mut threads: Vec<Value> = facts
            .iter()
            .filter(|r| r.fact.kind == "commitment")
            .take(THREADS)
            .map(|r| json!({ "kind": "commitment", "text": r.fact.text, "date": when(&r.fact), "trust_tier": r.fact.trust }))
            .collect();
        let first = Day::parse(&today(now)).map(|d| d.plus(-THREAD_DAYS));
        let lately = entries.iter().filter(|e| Day::parse(&e.date) >= first);
        threads.extend(lately.take(THREADS - threads.len()).map(|e| json!({ "kind": "recent_event", "text": e.summary, "date": e.date, "trust_tier": p.trust })));
        row["open_threads"] = threads.into();
        row["active_fact_count"] = facts.len().into();
        let access = self.brain.records.store().newest().access.clone();
        let told = facts.into_iter().take(ask.facts).map(|r| self.brain.told(&access, self.caller, r, None).map(|t| json!(t)));
        row["facts"] = told.collect::<Result<Vec<_>>>()?.into();

        let edges = self.edges(page, Ways::Both)?;
        let stands = self.stands(&edges, &today(now))?;
        let (typed, linking): (Vec<_>, Vec<_>) = edges.iter().zip(&stands).partition(|(e, _)| e.from == page || e.source != "mentions");
        row["backlink_count"] = typed.iter().filter(|(e, _)| e.to == page).count().into();
        row["edges"] = self.first_edges(page, &p.source, &typed)?.into();
        row["ties"] = self.ties(page, &typed)?.into();
        if ask.linked {
            let to_it: Vec<Edge> = typed.into_iter().chain(linking).filter(|(e, _)| e.to == page).map(|(e, _)| e.clone()).collect();
            let (count, groups) = self.linked(&to_it)?;
            (row["referenced_by_count"], row["referenced_by"]) = (count.into(), groups.into());
        }
        Ok(Some(row))
    }

    /// Those that start here before those that lead here, and each with what holds first and what ended last.
    fn first_edges(&self, page: u64, source: &str, typed: &[(&Edge, &Stand)]) -> Result<Vec<Value>> {
        let mut all = Vec::new();
        for (e, stand) in typed.iter().filter(|(e, _)| e.from != page || e.source != "mentions") {
            let is_in = e.from != page;
            let Some(other) = self.head(if is_in { e.from } else { e.to })? else { continue };
            let rank = match stand.status {
                "live" | "disputed" => 0,
                "event" | "reference" => 1,
                _ => 2,
            };
            all.push(((is_in, rank, &e.kind, other.slug.clone(), other.source.clone(), &e.context), e, stand));
        }
        all.sort_by(|a, b| a.0.cmp(&b.0));
        let told = all.into_iter().take(EDGES).map(|((is_in, _, _, slug, its, _), e, stand)| {
            let mut row = json!({ "type": e.kind, "direction": if is_in { "in" } else { "out" }, "slug": slug, "context": Some(short(&e.context, CONTEXT)).filter(|c| !c.is_empty()), "status": stand.status });
            if its != source {
                row["source_id"] = its.into();
            }
            if let Some((since, until)) = stand.stints.as_ref().and_then(|s| s.last()) {
                (row["since"], row["until"]) = (json!(since), json!(until));
            }
            row
        });
        Ok(told.collect())
    }
    /// What it belongs to or belonged to. Empty if nothing of that has ended.
    fn ties(&self, page: u64, typed: &[(&Edge, &Stand)]) -> Result<Vec<Value>> {
        let mut all = BTreeMap::new();
        for (e, stand) in typed.iter().filter(|(e, _)| e.from == page && STATES.contains(&&*e.kind)) {
            let Some(to) = self.head(e.to)? else { continue };
            let (since, until) = stand.stints.as_ref().and_then(|s| s.last()).cloned().unwrap_or_default();
            let row = json!({ "type": e.kind, "slug": to.slug, "title": to.title, "status": stand.status, "since": since, "until": until, "untilUpperBound": stand.by_then });
            all.insert((e.kind.clone(), to.slug.clone(), to.source.clone()), row);
        }
        Ok(if all.values().any(|t| t["status"].as_str().is_some_and(|s| s.starts_with("ended"))) { all.into_values().collect() } else { Vec::new() })
    }

    /// How many pages link to it, and the newest of each type.
    fn linked(&self, edges: &[Edge]) -> Result<(usize, Vec<Value>)> {
        let pages = self.linking(edges)?;
        let count = pages.len();
        let mut groups: Vec<(String, Vec<_>)> = Vec::new();
        for page in pages {
            let Some(kind) = self.head(page.3)?.map(|h| kind_of(&h).to_owned()) else { continue };
            // The type of the newest page comes first.
            match groups.iter_mut().find(|g| g.0 == kind) {
                Some(group) => group.1.push(page),
                None => groups.push((kind, vec![page])),
            }
        }
        groups.sort_by(|a, b| a.1[0].0.cmp(&b.1[0].0).then_with(|| a.0.cmp(&b.0)));
        let mut shown = vec![0; groups.len()];
        let mut left = CARD_ROWS;
        for level in 1..=GROUP_ROWS {
            for (group, shown) in groups.iter().zip(&mut shown) {
                if left > 0 && group.1.len() >= level {
                    (*shown, left) = (level, left - 1);
                }
            }
        }
        let mut told = Vec::new();
        for ((kind, pages), shown) in groups.into_iter().zip(shown) {
            let mut rows = Vec::new();
            for page in &pages[..shown] {
                rows.extend(self.linking_row(page.3)?);
            }
            let after = pages[..shown].last().filter(|_| shown < pages.len()).map(|p| [&p.0.0.1, &p.1, &p.2]);
            told.push(json!({ "type": kind, "total": pages.len(), "rows": rows, "after": after }));
        }
        Ok((count, told))
    }

    pub fn history(&self, ask: &History, now: u64) -> Result<Told> {
        let mut told = Told::default();
        let sources = self.sources(ask.first.as_ref());
        let place = |s: &str| sources.iter().position(|x| x == s).unwrap_or(sources.len());
        let mut all = Vec::new();
        for page in self.called(ask.slug.trim())? {
            all.extend(self.head(page)?.map(|h| (place(&h.source), page, h)));
        }
        let of = all.into_iter().min_by_key(|a| a.0);
        let name = match &of {
            Some((_, _, h)) => Some(Name { source_id: h.source.clone(), entity_slug: h.slug.clone() }),
            None => self.brain.sources_with(self.caller, ask.slug.trim())?.into_iter().min_by_key(|n| place(&n.source_id)),
        };
        let Some(name) = name else { return Ok(told) };
        let title = of.as_ref().map_or(&name.entity_slug, |(_, _, h)| &h.title);
        told.rows.push(json!({ "slug": name.entity_slug, "source_id": name.source_id, "title": title, "page": of.is_some() }));

        let within = |day: &str| {
            let day = Day::parse(day);
            day.is_some() && ask.from.as_ref().is_none_or(|f| day >= Day::parse(f)) && ask.to.as_ref().is_none_or(|t| day <= Day::parse(t))
        };
        let mut events: BTreeMap<_, Value> = BTreeMap::new();
        if let Some((_, page, _)) = &of {
            for (from, only) in [(*page, false)].into_iter().chain(self.tellers(*page, &mut told.cut)?.into_iter().map(|p| (p, true))) {
                let Some(h) = self.head(from)? else { continue };
                let entries = self.snapshot.read_entries(self.caller, from)?;
                let names = if only { self.names_of(*page)? } else { Vec::new() };
                for e in entries.into_iter().filter(|e| within(&e.date)) {
                    let said = [" ", &name_key(&e.summary), " ", &name_key(&e.detail), " "].concat();
                    if !only || names.iter().any(|n| said.contains(n)) {
                        let row = json!({ "kind": "timeline", "at": e.date, "text": e.summary, "status": "active", "source_id": h.source, "page_slug": h.slug });
                        events.insert((instant(&e.date), "timeline", h.source.clone(), h.slug.clone(), e.summary, e.detail), row);
                    }
                }
            }
        }
        let access = self.brain.records.store().newest().access.clone();
        for r in self.brain.remembered_of(self.caller, &name, true, now)? {
            let f = &r.fact;
            if !within(&f.valid_from) || r.by.is_none() && !f.expired_at.is_empty() {
                continue;
            }
            let is_over = instant(&f.valid_until).is_some_and(|end| end <= i64::try_from(now).unwrap_or(i64::MAX));
            let status = if r.by.is_some() { "superseded" } else if is_over { "ended" } else { "active" };
            let at = instant(&f.valid_from);
            let t = self.brain.told(&access, self.caller, r, None)?;
            let row = json!({ "kind": "fact", "at": t.valid_from, "text": t.fact, "status": status, "source_id": t.source_id, "page_slug": t.page, "fact_id": t.fact_id });
            events.insert((at, "fact", t.source_id, t.page.unwrap_or_default(), t.fact, t.fact_id), row);
        }
        told.cut |= events.len() > ask.limit;
        let skip = events.len().saturating_sub(ask.limit);
        told.rows.extend(events.into_values().skip(skip));
        Ok(told)
    }
    /// The pages that link to it or that it links to, the last changed first.
    fn tellers(&self, page: u64, is_cut: &mut bool) -> Result<Vec<u64>> {
        let ends = self.edges(page, Ways::Both)?.into_iter().map(|e| if e.from == page { e.to } else { e.from });
        let others: gbrain_search::Pages = ends.filter(|p| *p != page).filter_map(|p| u32::try_from(p).ok()).collect();
        let mut all = self.brain.lookup.listed(&others, Sort::UpdatedDesc, &[], None, TELLERS + 1);
        *is_cut |= all.len() > TELLERS;
        all.truncate(TELLERS);
        Ok(all.into_iter().map(u64::from).collect())
    }
    /// Its names as they stand between other words.
    fn names_of(&self, page: u64) -> Result<Vec<String>> {
        let Some(p) = self.snapshot.read_page(self.caller, page)? else { return Ok(Vec::new()) };
        let ending = p.slug.rsplit('/').next().unwrap_or_default().to_owned();
        let all: HashSet<String> = aliases(&p).into_iter().chain([p.title.clone(), ending]).map(|n| name_key(&n)).collect();
        Ok(all.into_iter().filter(|n| n.chars().count() > 1).map(|n| format!(" {n} ")).collect())
    }

    pub fn salient(&self, ask: &Salient, now: u64) -> Result<Told> {
        let wants_briefings = ask.prefixes.iter().any(|p| p.starts_with("briefings"));
        let all = self.brain.lookup.listed(&self.readable, Sort::UpdatedDesc, &ask.prefixes, None, LATELY);
        let mut told = Told { cut: all.len() == LATELY, ..Told::default() };
        let mut rows = Vec::new();
        for page in all.into_iter().map(u64::from) {
            let Some(p) = self.snapshot.read_page(self.caller, page)? else { continue };
            if changed(&p) < ask.since.saturating_mul(1_000_000) {
                told.cut = false;
                break;
            }
            if !wants_briefings && p.slug.starts_with("briefings/") {
                continue;
            }
            let takes = self.snapshot.read_takes(self.caller, page)?;
            let weight = takes.iter().map(|t| f64::from(t.weight)).sum::<f64>() / takes.len().max(1) as f64;
            let days = (now as f64 - changed(&p) as f64 / 1e6) / 86_400.0;
            let score = (1.0 + takes.len() as f64).ln() + 1.0 / (1.0 + days.max(0.0));
            rows.push((score, p, takes.len(), weight));
        }
        rows.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| (&a.1.source, &a.1.slug).cmp(&(&b.1.source, &b.1.slug))));
        told.rows = rows
            .into_iter()
            .take(ask.limit)
            .map(|(score, p, takes, weight)| {
                json!({
                    "slug": p.slug, "source_id": p.source, "title": p.title, "type": p.kind, "updated_at": p.updated_at, "emotional_weight": 0,
                    "take_count": takes, "take_avg_weight": weight, "score": score,
                })
            })
            .collect();
        Ok(told)
    }
}

fn changed(p: &Page) -> i64 {
    micros(&p.updated_at).unwrap_or(crate::lookup::UNKNOWN)
}
fn when(f: &Fact) -> &str {
    if f.valid_from.is_empty() { &f.created_at } else { &f.valid_from }
}

/// What a page says in words, without headings, comments and tables.
fn prose(text: &str) -> impl Iterator<Item = &str> {
    text.lines().map(str::trim).filter(|l| !l.is_empty() && !["#", "<!--", "|"].iter().any(|mark| l.starts_with(mark)))
}
fn summary(p: &Page, text: &str) -> String {
    if let Some(own) = p.frontmatter["summary"].as_str().filter(|s| !s.trim().is_empty()) {
        return cut(own, LINE);
    }
    let Some(line) = prose(text).next() else { return String::new() };
    let mut end = line.len();
    let mut before = ' ';
    for (at, c) in line.char_indices() {
        if c.is_whitespace() && matches!(before, '.' | '!' | '?') {
            end = at;
            break;
        }
        before = c;
    }
    cut(&line[..end], LINE)
}
/// One line, and not longer than this.
fn cut(text: &str, most: usize) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= most { line } else { format!("{}…", short(&line, most - 1).trim_end()) }
}
