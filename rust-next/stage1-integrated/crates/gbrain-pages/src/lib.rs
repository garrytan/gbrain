//! From a page's file to the rows of the store: its fields, text, facts, takes, timeline, links and the passages that search looks through.
//!
//! The same for a save, for a commit from outside, and for a brain that is made again from its repositories. So nothing here asks what time it is or
//! what else there is. The files look as today's GBrain writes them.

mod head;
mod links;
mod passages;
mod slug;
pub mod storage;
pub mod tables;
pub mod text;
mod trust;

use gbrain_records::files::{Pages, Shown, Text};
use gbrain_records::rows::{Body, Fact, Page, Take, TimelineEntry, Withdrawal};
use gbrain_records::trust::{USER, lower};
use gbrain_records::withdrawals;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::ops::Range;
use tables::{FACTS, LINKS, Row, TAKES, is_day, time_of_day};
use text::{space, trim};

pub use head::{Fields, fields};
pub use slug::slug;

/// Reads the pages of a source.
#[derive(Clone, Copy, Debug, Default)]
pub struct Files;
impl Pages for Files {
    fn slug(&self, path: &str) -> Option<String> {
        slug::is_page(path).then(|| slug(path))
    }
    fn read(&self, source: &str, path: &str, bytes: &[u8]) -> Result<Option<Text>, String> {
        page(source, path, bytes)
    }
    fn marked_private(&self, bytes: &[u8]) -> Result<Vec<u8>, String> {
        let text = std::str::from_utf8(bytes).map_err(|_| "it isn't UTF-8")?;
        let bare = text.strip_prefix('\u{feff}').unwrap_or(text);
        let start = &text[..text.len() - bare.len()];
        Ok([start, &head::marked_private(bare)?].concat().into())
    }
    fn says_private(&self, bytes: &[u8]) -> Result<Option<bool>, String> {
        let text = String::from_utf8_lossy(bytes);
        let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
        match head::split(text) {
            Ok((fields, _)) => visibility(&fields),
            Err(why) if text::lines(text).any(|(_, l)| head::is_mark(l)) => Err(why),
            Err(_) => Ok(None),
        }
    }
    fn without(&self, page: &Page, body: &Body, is_private: &dyn Fn(&str) -> bool) -> Shown {
        without_claims(page, body, is_private)
    }
    fn withdrawal(
        &self,
        source: &str,
        path: &str,
        bytes: &[u8],
    ) -> Option<Result<Withdrawal, String>> {
        path.starts_with(withdrawals::FOLDER)
            .then(|| withdrawal(source, path, bytes))
    }
}

/// The name of the file has to fit what is in it, so nobody can hide one behind another.
fn withdrawal(source: &str, path: &str, bytes: &[u8]) -> Result<Withdrawal, String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "it isn't UTF-8")?;
    let (fields, _) = head::split(text)?;
    let field = |k: &str| match fields.get(k) {
        Some(Value::String(s)) => s.clone(),
        _ => String::new(),
    };
    let w = Withdrawal {
        source: source.into(),
        visibility: field("visibility"),
        subject: field("subject"),
        fingerprint: field("fingerprint"),
        withdrawn_on: field("withdrawn_on"),
    };
    let is_print = |c: char| c.is_ascii_digit() || matches!(c, 'a'..='f');
    if !matches!(&*w.visibility, "world" | "private")
        || w.subject.is_empty()
        || w.fingerprint.len() != 64
        || !w.fingerprint.chars().all(is_print)
        || !is_day(&w.withdrawn_on)
    {
        return Err("a field of this withdrawal is missing or can't be read".into());
    }
    if w.path() != path {
        return Err(format!("this withdrawal belongs into {}", w.path()));
    }
    Ok(w)
}

/// Where facts are that no page is about, and private ones.
fn is_holding(slug: &str) -> bool {
    let last = |name| slug == name || slug.strip_suffix(name).is_some_and(|s| s.ends_with('/'));
    last("memory/unattributed") || last("memory/private")
}
/// A day long gone, for a claim that is struck out and says nowhere since when.
const LONG_AGO: &str = "0001-01-01";

/// Shipped GBrain lets a page name its readers. Here only its owner reads one that does, also if it says that it's for everybody.
const READERS: &str = "readable_by";
fn says_who_reads(fields: &Map<String, Value>) -> bool {
    let is_it = |k: &String| k == READERS || k.eq_ignore_ascii_case("visibility");
    fields.keys().any(is_it)
}
/// Whether its fields say that it's private or for everybody.
fn visibility(fields: &Map<String, Value>) -> Result<Option<bool>, String> {
    let mut all = fields
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case("visibility"));
    match all.next().map(|(k, v)| (&k[..], v.as_str(), v)) {
        None => Ok(fields.contains_key(READERS).then_some(true)),
        Some(("visibility", Some(v @ ("private" | "world")), _)) if all.next().is_none() => {
            Ok(Some(v == "private" || fields.contains_key(READERS)))
        }
        // Taking it for "not private" would open the page.
        Some((_, _, v)) => Err(format!(
            "its visibility is {v}, and only `visibility: private` and `visibility: world` say who may read it"
        )),
    }
}

fn page(source: &str, path: &str, bytes: &[u8]) -> Result<Option<Text>, String> {
    let whole = String::from_utf8_lossy(bytes);
    let whole = whole
        .strip_prefix('\u{feff}')
        .unwrap_or(&whole)
        .replace('\0', "");
    let (mut fields, body) = head::split(&whole)?;
    let text = |v: Option<Value>| match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => trim(&s).to_string(),
        Some(v) => v.to_string(),
    };
    fields.remove("slug");
    let (title, kind) = (text(fields.remove("title")), text(fields.remove("type")));
    if slug::is_note(path) && title.is_empty() && kind.is_empty() && !says_who_reads(&fields) {
        return Ok(None);
    }
    if visibility(&fields)? == Some(true) {
        fields.insert("visibility".into(), "private".into());
    }
    if let Some(tags) = fields
        .remove("tags")
        .map(|t| tags(&t))
        .filter(|t| !t.is_empty())
    {
        fields.insert("tags".into(), tags.into());
    }
    let slug = slug(path);
    let title = Some(title)
        .filter(|t| !t.is_empty())
        .or_else(|| text::heading(body))
        .or_else(|| head::title_below(body));
    let kind = if kind.is_empty() {
        usual_kind(path).into()
    } else {
        kind
    };
    let hash = Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();

    let mut out = Text::default();
    let day = day_of(&fields, &slug);
    let Rows {
        facts: fact_rows,
        takes: take_rows,
        hidden,
        private,
    } = rows(body, &|_| false, &mut out);
    let is_private = |r: &&Row| !r.get("visibility").eq_ignore_ascii_case("world");
    let closed = fact_rows.iter().filter(is_private);
    out.private.extend(closed.map(|r| r.claim().0.to_string()));
    let mut head = fields.clone();
    head.insert("type".into(), kind.as_str().into());
    let trust = trust::of_page(&head).to_string();
    (out.content.facts, out.content.merged) = facts(
        &fact_rows,
        &slug,
        &trust,
        day.as_deref().unwrap_or_default(),
        &mut out.skipped,
    );
    let takes = takes(&take_rows, &mut out.skipped);
    if !private.is_empty() {
        out.content.body.open = Some(text::halves(&without(body, private)));
    }
    let open = without(body, hidden);
    out.content.takes = Some(takes);
    out.content.links = links::all(
        &slug,
        &kind,
        &fields,
        body,
        &without(&open, around(&open, &LINKS).into_iter().collect()),
        &mut out.skipped,
    );
    if !fields.contains_key("quarantine") {
        let (truth, timeline) = text::halves(&open);
        out.content.chunks = passages::of_both(&truth, &timeline);
    }
    let (truth, timeline) = text::halves(&open);
    out.content.entries = entries(&format!("{truth}\n{timeline}"));
    (out.content.body.truth, out.content.body.timeline) = text::halves(body);
    out.content.page = Page {
        source: source.into(),
        slug,
        kind,
        title: title.unwrap_or_else(|| title_from(path)),
        trust,
        frontmatter: Value::Object(fields),
        content_hash: hash.clone(),
        revision: hash,
        ..Page::default()
    };
    Ok(Some(out))
}

/// What is in a page's tables of facts and takes, and where it says what isn't for everybody.
#[derive(Default)]
struct Rows {
    facts: Vec<Row>,
    takes: Vec<Row>,
    /// What is in no passage and no link.
    hidden: Vec<Range<usize>>,
    /// The part of it that whoever doesn't own the page isn't given at all.
    private: Vec<Range<usize>>,
}
/// `closed`: claims that are private though the table calls them open.
fn rows(body: &str, closed: &dyn Fn(&str) -> bool, out: &mut Text) -> Rows {
    let seen = text::without_code(body, true);
    let mut found = Rows::default();
    let mut table = |kind: &tables::Kind| {
        let is_facts = kind.columns == FACTS.columns;
        let mut unreadable = |line: &str| {
            let says = |c: &str| trim(c).eq_ignore_ascii_case("private");
            if is_facts && line.split('|').any(says) {
                out.private.push(trim(line).into());
            }
        };
        let all = tables::read(body, &seen, kind).unwrap_or_else(|why| {
            let it = around(body, kind);
            body[it.clone().unwrap_or_default()]
                .lines()
                .for_each(&mut unreadable);
            found.private.extend(it.clone().filter(|_| is_facts));
            found.hidden.extend(it);
            out.skipped.push(why);
            Vec::new()
        });
        let mut rows = Vec::new();
        for t in all {
            if is_facts {
                t.skipped
                    .iter()
                    .for_each(|s| unreadable(&body[s.0.clone()]));
                let is_closed = |r: &&Row| !is_open(r) || closed(r.claim().0);
                let lines = t.rows.iter().filter(is_closed).map(|r| &r.line);
                let lines = lines.chain(t.skipped.iter().map(|s| &s.0));
                found.private.extend(lines.cloned());
            } else {
                found.hidden.push(t.all);
            }
            out.skipped.extend(t.skipped.into_iter().map(|s| s.1));
            rows.extend(t.rows);
        }
        rows
    };
    (found.facts, found.takes) = (table(&FACTS), table(&TAKES));
    found.hidden.extend(found.private.iter().cloned());
    found
}
/// The same page again. Its text is there in two halves by now.
fn without_claims(page: &Page, body: &Body, closed: &dyn Fn(&str) -> bool) -> Shown {
    let (truth, whole) = (
        body.truth.len(),
        format!("{}\n\n{}", body.truth, body.timeline),
    );
    let found = rows(&whole, closed, &mut Text::default());
    let half = |hidden: &[Range<usize>], from: usize, to: usize| {
        let inside = hidden
            .iter()
            .map(|r| r.start.clamp(from, to)..r.end.clamp(from, to));
        let inside = inside.map(|r| r.start - from..r.end - from).collect();
        trim(&without(&whole[from..to], inside)).to_string()
    };
    let halves =
        |hidden: &[Range<usize>]| (half(hidden, 0, truth), half(hidden, truth, whole.len()));
    let (truth, timeline) = halves(&found.hidden);
    let none = Map::new();
    let fields = page.frontmatter.as_object().unwrap_or(&none);
    let open = format!("{truth}\n\n{timeline}");
    let open = without(&open, around(&open, &LINKS).into_iter().collect());
    let (slug, kind) = (&page.slug, &page.kind);
    Shown {
        open: halves(&found.private),
        chunks: if fields.contains_key("quarantine") {
            Vec::new()
        } else {
            passages::of_both(&truth, &timeline)
        },
        links: links::all(slug, kind, fields, &whole, &open, &mut Vec::new()),
        entries: entries(&format!("{truth}\n{timeline}")),
    }
}

fn tags(v: &Value) -> Vec<String> {
    let one = |v: &Value| match v {
        Value::String(s) => Some(s.clone()),
        Value::Bool(_) | Value::Number(_) => Some(v.to_string()),
        _ => None,
    };
    let all: Vec<String> = match v {
        Value::Array(all) => all.iter().filter_map(one).collect(),
        Value::String(s) => s.split(',').map(|t| trim(t).to_string()).collect(),
        _ => Vec::new(),
    };
    all.into_iter().filter(|t| !t.is_empty()).collect()
}
/// `people/alice-example.md` is called Alice Example.
fn title_from(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    let name = name
        .rsplit_once('.')
        .map_or(name, |(n, _)| n)
        .replace(['-', '_'], " ");
    let mut before = ' ';
    let big = trim(&name).chars().map(|c| {
        let starts = !before.is_ascii_alphanumeric();
        before = c;
        if starts { c.to_ascii_uppercase() } else { c }
    });
    let title: String = big.collect();
    if title.is_empty() {
        "Untitled".into()
    } else {
        title
    }
}
/// What a page is, by the folder it's in, if it doesn't say.
fn usual_kind(path: &str) -> &'static str {
    const KINDS: [(&str, &str); 32] = [
        ("writing", "writing"),
        ("wiki/analysis", "analysis"),
        ("wiki/guides", "guide"),
        ("wiki/guide", "guide"),
        ("wiki/hardware", "hardware"),
        ("wiki/architecture", "architecture"),
        ("wiki/concepts", "concept"),
        ("wiki/concept", "concept"),
        ("people", "person"),
        ("person", "person"),
        ("companies", "company"),
        ("company", "company"),
        ("deals", "deal"),
        ("deal", "deal"),
        ("yc", "yc"),
        ("civic", "civic"),
        ("projects", "project"),
        ("project", "project"),
        ("sources", "source"),
        ("source", "source"),
        ("media", "media"),
        ("emails", "email"),
        ("email", "email"),
        ("slack", "slack"),
        ("cal", "calendar-event"),
        ("calendar", "calendar-event"),
        ("notes", "note"),
        ("note", "note"),
        ("meetings", "meeting"),
        ("meeting", "meeting"),
        ("life/events", "event"),
        ("life/diary", "diary"),
    ];
    let path = format!("/{}", path.to_lowercase());
    let found = KINDS
        .iter()
        .find(|(folder, _)| path.contains(&format!("/{folder}/")));
    found.map_or("concept", |f| f.1)
}
/// The day a page is about.
fn day_of(fields: &Map<String, Value>, slug: &str) -> Option<String> {
    let day = |t: &str| t.get(..10).filter(|d| is_day(d)).map(Into::into);
    let field = |name| fields.get(name)?.as_str().and_then(day);
    let last = slug.rsplit('/').next().unwrap_or(slug);
    ["event_date", "date", "published"]
        .into_iter()
        .find_map(field)
        .or_else(|| day(last))
}

/// A row that everybody who reads the page may read.
fn is_open(row: &Row) -> bool {
    row.get("visibility").eq_ignore_ascii_case("world") && !(is_forgotten(row) && !row.claim().1)
}
fn is_forgotten(row: &Row) -> bool {
    text::after(row.get("context"), "forgotten")
        .is_some_and(|r| r.trim_start_matches(space).starts_with(':'))
}
/// From the first marker of a table that can't be read to the last. If that one opens a table, it's the whole rest, and if the first one closes one, the
/// rows above it are in it too.
pub fn around(body: &str, kind: &tables::Kind) -> Option<Range<usize>> {
    let (begin, end) = (kind.begin(), kind.end());
    let mut from = [body.find(&begin), body.find(&end)]
        .into_iter()
        .flatten()
        .min()?;
    if body[from..].starts_with(&end) {
        let is_row = |line: &&str| trim(line).is_empty() || trim(line).starts_with('|');
        let above = body[..from].split_inclusive('\n').rev();
        from -= above.take_while(is_row).map(str::len).sum::<usize>();
    }
    let last = body.rfind(&end).map(|at| at + end.len());
    let to = last.filter(|at| !body[*at..].contains(&begin));
    Some(from..to.unwrap_or(body.len()))
}
fn without(body: &str, mut hidden: Vec<Range<usize>>) -> String {
    hidden.sort_by_key(|r| r.start);
    let (mut out, mut at) = (String::with_capacity(body.len()), 0);
    for r in hidden {
        out += &body[at..r.start.max(at)];
        at = r.end.max(at);
    }
    out += &body[at..];
    out
}

/// What a row has that the store has no field for.
fn rest(row: &Row, columns: &[(&str, &str)], number: u64) -> Value {
    let mut kept = json!({ "row_num": number });
    for (column, name) in columns.iter().filter(|(c, _)| !row.get(c).is_empty()) {
        kept[*name] = row.get(column).into();
    }
    kept
}

type AboutWhom = (Fact, Option<String>);
type Merged = (Fact, Option<String>, u64);

/// Their `superseded_by` is the number of a row. Each comes with the name of whom it is about. Then the open rows that say the same as an earlier
/// one, with the number of that.
fn facts(
    rows: &[Row],
    slug: &str,
    page_trust: &str,
    day: &str,
    skipped: &mut Vec<String>,
) -> (Vec<AboutWhom>, Vec<Merged>) {
    // `2024` and `2024-05` are the day they begin. With its time, or what ends today would have ended last night.
    let date = |text: &str| {
        let whole = format!(
            "{text}{}",
            "-01-01"
                .get(text.len().saturating_sub(4)..)
                .unwrap_or_default()
        );
        let day = whole.get(..10).filter(|d| is_day(d)).unwrap_or_default();
        match text.get(10..).and_then(time_of_day) {
            Some(time) if !day.is_empty() => format!("{day}T{time}"),
            _ => day.to_string(),
        }
    };
    let mut out = Vec::<(Fact, Option<String>)>::new();
    let (mut saying, mut merged) = (BTreeMap::<String, Vec<usize>>::new(), Vec::new());
    for (row, number) in rows.iter().zip(tables::numbers(rows)) {
        let (claim, active) = row.claim();
        let kind = row.get("kind").to_lowercase();
        let confidence = tables::number(row.get("confidence")).filter(|n| (0.0..=1.0).contains(n));
        let visibility = row.get("visibility").to_lowercase();
        let value = row.get("claim_value");
        let who = row.get("attributed_to").to_lowercase();
        let entity = Some(slug::slug(row.get("entity"))).filter(|e| !e.is_empty());
        let wrong = match (number, confidence) {
            (None, _) => "has no number of its own",
            (_, None) => "has a confidence that isn't between 0 and 1",
            _ if !matches!(
                &*kind,
                "event" | "preference" | "commitment" | "belief" | "fact" | "idea"
            ) =>
            {
                "is of a kind that isn't known"
            }
            _ if !matches!(&*visibility, "private" | "world") => "says neither private nor world",
            _ if !matches!(
                &*row.get("notability").to_lowercase(),
                "high" | "medium" | "low"
            ) =>
            {
                "is neither high, medium nor low"
            }
            _ if !value.is_empty() && tables::amount(value).is_none() => {
                "has a value that isn't a number"
            }
            _ if !matches!(&*who, "" | "user" | "assistant" | "other") => {
                "says that somebody unknown said it"
            }
            _ if claim.is_empty() => "claims nothing",
            _ if entity.is_some() && !is_holding(slug) => {
                "names whom it is about, which only counts on memory/unattributed"
            }
            _ => "",
        };
        let (Some(number), Some(confidence)) = (number, confidence) else {
            skipped.push(format!("row {:?} of the facts table {wrong}", row.get("#")));
            continue;
        };
        if !wrong.is_empty() {
            skipped.push(format!("row {number} of the facts table {wrong}"));
            continue;
        }
        let context = row.get("context").to_lowercase();
        let by = (!active)
            .then(|| context.split("superseded by #").nth(1))
            .flatten();
        let by = by.map_or(0, |t| {
            t[..t.len() - t.trim_start_matches(|c: char| c.is_ascii_digit()).len()]
                .parse()
                .unwrap_or(0)
        });
        let from = Some(date(row.get("valid_from")))
            .filter(|d| !d.is_empty())
            .unwrap_or_else(|| day.into());
        let mut kept = rest(
            row,
            &[
                ("source", "source"),
                ("context", "context"),
                ("notability", "notability"),
                ("claim_metric", "claim_metric"),
                ("claim_unit", "claim_unit"),
                ("claim_period", "claim_period"),
                ("attributed_to", "attributed_to"),
            ],
            number,
        );
        if let Some(n) = tables::amount(value) {
            kept["claim_value"] = n.into();
        }
        let (note, said) = origin(row.get("context"));
        if let Some(said) = said {
            kept["content_origin"] = said.into();
        }
        let about = entity.or_else(|| (!is_holding(slug)).then(|| slug.to_string()));
        let until = date(row.get("valid_until"));
        // What was over and is true again is another one.
        let same = |(f, a): &(Fact, Option<String>)| {
            let said_by = |k: &Value| k["attributed_to"].as_str().unwrap_or_default().to_string();
            let (one, other) = (said_by(&f.kept), said_by(&kept));
            *a == about
                && f.visibility == visibility
                && f.valid_until == until
                && f.expired_at.is_empty()
                && f.kept["source"] == kept["source"]
                && (one == other || one.is_empty() || other.is_empty())
        };
        let with_claim = saying.entry(claim.to_string()).or_default();
        // Private ones are never one, or nothing would tell later that one of them was opened.
        let mut first = with_claim
            .iter()
            .filter(|_| active && visibility == "world");
        let first = first.find(|at| same(&out[**at])).copied();
        let fact = Fact {
            text: claim.into(),
            kind,
            visibility,
            #[allow(clippy::cast_possible_truncation)]
            confidence: confidence as f32,
            trust: lower(page_trust, note).into(),
            valid_from: from,
            valid_until: until,
            superseded_by: by,
            // Below, once all rows are known.
            expired_at: if active {
                String::new()
            } else {
                LONG_AGO.into()
            },
            kept,
            ..Fact::default()
        };
        if let Some(at) = first {
            let first = out[at].0.kept["row_num"].as_u64();
            merged.push((fact, about, first.unwrap_or_default()));
            continue;
        }
        with_claim.push(out.len());
        out.push((fact, about));
    }
    let mut begun = BTreeMap::new();
    for (f, _) in &out {
        let n = f.kept["row_num"].as_u64().unwrap_or(0);
        begun.entry(n).or_insert_with(|| f.valid_from.clone());
    }
    for (f, _) in out.iter_mut().filter(|(f, _)| !f.expired_at.is_empty()) {
        // The file says when it ended, or when what replaced it began. Otherwise it's only known that it's over.
        let next = begun.get(&f.superseded_by);
        let end = [Some(&f.valid_until), next]
            .into_iter()
            .flatten()
            .find(|d| !d.is_empty());
        if let Some(end) = end {
            f.expired_at.clone_from(end);
        }
    }
    (out, merged)
}

/// How far a fact is trusted at most by the note at the end of its `context`, and whether the user said it.
fn origin(context: &str) -> (&'static str, Option<&'static str>) {
    match context.rsplit(" | ").next() {
        Some("origin: outside text") => ("external_untrusted", None),
        Some("origin: agent") => ("agent_written", None),
        Some("origin: user, told to an agent") => ("agent_written", Some("user_said")),
        _ => (USER, None),
    }
}

fn takes(rows: &[Row], skipped: &mut Vec<String>) -> Vec<Take> {
    let (mut out, mut numbers) = (Vec::new(), BTreeSet::new());
    for row in rows {
        let (claim, active) = row.claim();
        let kind = row.get("kind").to_lowercase();
        let weight = row.get("weight");
        let weight = weight.strip_suffix('%').map_or_else(
            || tables::number(weight),
            |w| tables::number(w).map(|n| n / 100.0),
        );
        let number = row.number().filter(|n| !numbers.contains(n));
        let is_known = matches!(&*kind, "fact" | "take" | "bet" | "hunch");
        numbers.extend(number);
        let (Some(number), Some(weight), true) = (number, weight, is_known) else {
            skipped.push(format!("row {:?} of the takes table has no number of its own, or a weight or kind that isn't known", row.get("#")));
            continue;
        };
        // It only keeps its number from being used again.
        if claim == "(removed)" && !active && row.get("source") == "removed" {
            continue;
        }
        let since = row.get("since");
        let (since, until) = since
            .split_once('→')
            .or_else(|| since.split_once("->"))
            .map_or((since, ""), |(a, b)| (trim(a), trim(b)));
        let mut kept = rest(
            row,
            &[
                ("source", "source"),
                ("resolved", "resolved_at"),
                ("evidence", "resolved_source"),
                ("unit", "resolved_unit"),
                ("by", "resolved_by"),
            ],
            number,
        );
        let quality = row.get("quality").to_lowercase();
        if matches!(
            &*quality,
            "correct" | "incorrect" | "partial" | "unresolvable"
        ) {
            if matches!(&*quality, "correct" | "incorrect") {
                kept["resolved_outcome"] = (quality == "correct").into();
            }
            kept["resolved_quality"] = quality.into();
        }
        if let Some(n) = tables::number(row.get("value")) {
            kept["resolved_value"] = n.into();
        }
        out.push(Take {
            claim: claim.into(),
            kind,
            holder: row.get("who").into(),
            // In steps of a twentieth: nobody knows it better.
            #[allow(clippy::cast_possible_truncation)]
            weight: ((weight.clamp(0.0, 1.0) * 20.0).round() / 20.0) as f32,
            active,
            since: since.into(),
            until: until.into(),
            kept,
            ..Take::default()
        });
    }
    out
}

/// Written as `2024-05-01`, even if there is no such day.
fn like_a_day(text: &str) -> bool {
    let fits = |(i, b): (usize, u8)| {
        if matches!(i, 4 | 7) {
            b == b'-'
        } else {
            b.is_ascii_digit()
        }
    };
    text.len() == 10 && text.bytes().enumerate().all(fits)
}
/// A dated line: `- **2024-05-01** | from whom — what`, `### 2024-05-01 — what` or `- 2024年5月1日 | …`. Gives the day, the rest, and whether a bar is
/// between them.
fn dated(line: &str) -> Option<(String, &str, bool)> {
    let line = trim(line);
    let dash = |c: char| matches!(c, '-' | '–' | '—');
    let (day, rest) = if let Some(rest) = line.strip_prefix("###").filter(|r| r.starts_with(space))
    {
        let rest = rest.trim_start_matches(space);
        let (day, rest) = rest.split_at_checked(10)?;
        (
            day.to_string(),
            rest.trim_start_matches(space)
                .strip_prefix(dash)?
                .trim_start_matches(dash),
        )
    } else {
        let line = line
            .strip_prefix('-')
            .map_or(line, |l| l.trim_start_matches(space));
        let (bold, line) = line.strip_prefix("**").map_or((false, line), |l| (true, l));
        let (day, rest) =
            if let Some((y, rest)) = line.split_once('年').filter(|(y, _)| y.len() == 4) {
                let (m, rest) = rest.split_once('月')?;
                let d = rest.len() - rest.trim_start_matches(|c: char| c.is_ascii_digit()).len();
                let (d, rest) = rest.split_at(d);
                let rest = rest.strip_prefix('日').unwrap_or(rest);
                (
                    format!("{y}-{m:0>2}-{d:0>2}"),
                    rest.strip_prefix("**").unwrap_or(rest),
                )
            } else {
                let (day, rest) = line.split_at_checked(10).filter(|_| bold)?;
                (day.to_string(), rest.strip_prefix("**")?)
            };
        let rest = rest.trim_start_matches(space);
        let text = rest.trim_start_matches(|c| dash(c) || c == '|');
        if text.len() == rest.len() {
            return None;
        }
        return (like_a_day(&day) && !trim(text).is_empty()).then(|| {
            (
                day,
                trim(text),
                rest[..rest.len() - text.len()].contains('|'),
            )
        });
    };
    (like_a_day(&day) && !trim(rest).is_empty()).then(|| (day, trim(rest), false))
}
/// A line that is an entry for sure: see `dated`.
pub fn is_entry(line: &str) -> bool {
    dated(line).is_some()
}
/// What GBrain wrote above an entry that it had only in its database.
pub fn is_own_note(line: &str) -> bool {
    trim(line).starts_with("<!-- gbrain:materialized v1 ")
}
/// What happened on which day, in the order it's written.
pub fn entries(text: &str) -> Vec<TimelineEntry> {
    let mut out: Vec<TimelineEntry> = Vec::new();
    let all: Vec<&str> = text.split('\n').collect();
    let mut i = 0;
    while let Some(line) = all.get(i) {
        i += 1;
        let Some((date, what, bar)) = dated(line) else {
            continue;
        };
        if !is_day(&date)
            || text::after(what, "referenced in")
                .is_some_and(|r| r.trim_start_matches(space).starts_with('['))
        {
            // The day somebody linked here, and not one on which something happened.
            continue;
        }
        let is_heading = trim(line).starts_with("###");
        let at = if bar { between(what) } else { None };
        let (source, summary) = at.map_or(("markdown", what), |(at, n)| {
            (trim(&what[..at]), trim(&what[at + n..]))
        });
        let mut detail = Vec::new();
        while let Some(next) = all.get(i) {
            let bare = trim(next);
            let marks = next.len() - next.trim_start_matches('#').len();
            if dated(next).is_some()
                || is_own_note(next)
                || (1..=6).contains(&marks) && next[marks..].starts_with(space)
                || bare.is_empty() && !detail.is_empty()
            {
                break;
            }
            if !bare.is_empty() {
                if !is_heading && next.starts_with(['-', '*', '#']) {
                    break;
                }
                detail.push(bare);
            }
            i += 1;
        }
        let e = TimelineEntry {
            date,
            source: source.into(),
            summary: summary.into(),
            detail: detail.join(" "),
            ..TimelineEntry::default()
        };
        if !out
            .iter()
            .any(|o| (&o.date, &o.source, &o.summary) == (&e.date, &e.source, &e.summary))
        {
            out.push(e);
        }
    }
    out
}
/// The dash between who said it and what happened, and how long it is. One in a link is none.
pub fn between(text: &str) -> Option<(usize, usize)> {
    let (mut deep, mut before) = (0_usize, None);
    for (at, c) in text.char_indices() {
        let after = text[at + c.len_utf8()..].chars().next();
        match c {
            '[' | '(' => deep += 1,
            ']' | ')' => deep = deep.saturating_sub(1),
            '—' | '–' | '-'
                if deep == 0 && before.is_some_and(space) && after.is_some_and(space) =>
            {
                return Some((at, c.len_utf8()));
            }
            _ => {}
        }
        before = Some(c);
    }
    None
}
