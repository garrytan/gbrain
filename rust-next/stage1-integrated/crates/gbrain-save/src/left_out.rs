//! What a save leaves out of a page's timeline: the one rule for it, the same as in `src/core/persistence/timeline-kept.ts`, which says why. Both run
//! `test/fixtures/timeline-kept/examples.json`.
//!
//! A page is read as sections, one per `#` or `##` heading outside code. Its timeline is everything below the mark, a section called `## Timeline`, and
//! a section anywhere that holds dated entries. Each of those is either in the new text again or left out. In doubt it's left out.

use gbrain_pages::text::{blocks, closes, halves, is_dated, is_timeline_mark, lines, opens, space, timeline_heading, trim};
use gbrain_pages::{between, is_entry, is_own_note};
use std::collections::{HashMap, HashSet};

const TIMELINE: &str = "## timeline";

/// A line that says something, and what happened in it, without its day, its source and its citation.
struct Said {
    text: String,
    key: String,
    is_code: bool,
    /// It's an entry.
    has_day: bool,
}
/// `is_bare`: nothing at all stands in it. `has_days`: it has a dated line. `has_stored`: one that GBrain stores. `has_entries`: it holds entries
/// of the timeline.
/// `is_doubtful`: one way to read the marks of code puts its heading in an example.
#[allow(clippy::struct_excessive_bools)]
#[derive(Default)]
struct Section {
    name: String,
    is_named: bool,
    said: Vec<Said>,
    is_bare: bool,
    has_days: bool,
    has_stored: bool,
    has_entries: bool,
    is_below: bool,
    is_written: bool,
    is_doubtful: bool,
    from: usize,
    to: usize,
    joined: Option<(usize, usize)>,
}
impl Section {
    fn is_kept(&self) -> bool {
        !self.said.is_empty() && (self.is_below || self.name == TIMELINE || self.has_entries)
    }
    /// The timeline's own name, with more words or without.
    fn is_called_so(&self) -> bool {
        timeline_heading(&self.name).is_some()
    }
    /// It's an entry itself: `## 2026-04-01 — Signed the lease`.
    fn is_day(&self) -> bool {
        has_full_day(self.name.trim_start_matches(['#', ' ']))
    }
    /// Nothing in it has a day, so it can't stand for a section that has.
    fn is_text(&self) -> bool {
        !self.has_days && !self.is_bare
    }
    /// The same for a section of the old page. A list of years above the mark is no list of entries.
    fn was_text(&self) -> bool {
        self.is_text() || self.has_days && !self.has_stored && !self.is_below && !self.is_called_so()
    }
}
#[derive(Clone, Copy, PartialEq)]
enum Held {
    Not,
    /// In a block that closes.
    Closed,
    /// In one that never does.
    Open,
}
/// `marks`: the lines that begin the timeline, and any further mark below the first one.
struct Outline<'a> {
    lines: Vec<&'a str>,
    table: Vec<bool>,
    hidden: Vec<bool>,
    marks: Vec<usize>,
    held: Vec<Held>,
    sections: Vec<Section>,
    /// Every line that says something, and whether it stands in code.
    said: Vec<(String, bool)>,
}

/// The lines of a closed block, where every mark of code can be trusted.
fn code_lines(text: &str) -> Vec<bool> {
    let all = blocks(text, true);
    let mut next = all.iter().peekable();
    let inside = |(at, _): (usize, &str)| {
        while next.next_if(|b| b.end <= at).is_some() {}
        next.peek().is_some_and(|b| b.start <= at)
    };
    let mut out: Vec<bool> = lines(text).map(inside).collect();
    out.resize(text.split('\n').count(), false);
    out
}

/// The text behind the signs of a list.
fn past_signs(line: &str) -> &str {
    let line = line.trim_start_matches(space);
    let after = line.strip_prefix(['-', '*', '+']).or_else(|| digits(line, 1, 9)?.strip_prefix(['.', ')']));
    after.filter(|rest| rest.starts_with(space)).map_or(line, past_signs)
}
/// What stands in code if its marks are paired line by line, as they are and as inside a list.
fn held_lines(all: &[&str]) -> Vec<Held> {
    let mut held = vec![Held::Not; all.len()];
    for in_a_list in [false, true] {
        let mut open = None;
        for (i, line) in all.iter().enumerate() {
            let line = if in_a_list { past_signs(line) } else { line };
            match open {
                None => open = opens(line).map(|marks| (i, marks)),
                Some((from, marks)) if closes(line, marks) => {
                    held[from..=i].fill(Held::Closed);
                    open = None;
                }
                Some(_) => {}
            }
        }
        if let Some((from, _)) = open {
            held[from..].iter_mut().filter(|h| **h == Held::Not).for_each(|h| *h = Held::Open);
        }
    }
    held
}

fn is_comment(line: &str) -> bool {
    line.len() > 6 && line.starts_with("<!--") && line.ends_with("-->")
}
/// The marks of GBrain's own tables in a line: the kind, whether it ends there, and the mark.
fn table_marks(line: &str) -> Vec<(&str, bool, &str)> {
    let mark = |(at, _): (usize, &str)| {
        let end = at + line[at..].find(" -->")? + 4;
        let (kind, side) = line[at..end - 4].strip_prefix("<!--- gbrain:")?.split_once(':')?;
        (matches!(kind, "facts" | "takes" | "links") && matches!(side, "begin" | "end")).then(|| (kind, side == "end", &line[at..end]))
    };
    line.match_indices("<!--- gbrain:").filter_map(mark).collect()
}
/// The lines of GBrain's own tables, which are kept by themselves. And what is hidden: from the first mark of a kind to its last, or to the end of the
/// page if they don't come in pairs, once one of them is no such table. Other readers don't see what stands there, so it can't go back in the open.
fn tables_of(all: &[&str], code: &[bool]) -> (Vec<bool>, Vec<bool>) {
    let (mut table, mut hidden) = (vec![false; all.len()], vec![false; all.len()]);
    let is_row = |line: &str| line.is_empty() || line.starts_with('|') || is_comment(line) && !is_timeline_mark(line);
    let in_line = |(at, line): (usize, &&'_ str)| {
        let alone = |mark: &str| !code[at] && trim(line) == mark;
        table_marks(line).into_iter().map(|(kind, ends, mark)| (at, kind.to_owned(), ends, alone(mark))).collect::<Vec<_>>()
    };
    let marks: Vec<_> = all.iter().enumerate().flat_map(in_line).collect();
    let mut clean = vec![false; marks.len()];
    for i in 1..marks.len() {
        let ((from, its, begin_ends, begin_alone), (to, kind, ends, alone)) = (&marks[i - 1], &marks[i]);
        let is_pair = *begin_alone && !begin_ends && *alone && *ends && its == kind;
        if is_pair && (*from..*to).all(|at| !code[at] && is_row(trim(all[at]))) {
            clean[i - 1..=i].fill(true);
            table[*from..=*to].fill(true);
        }
    }
    for kind in ["facts", "takes", "links"] {
        let all_its = || (0..marks.len()).filter(|i| marks[*i].1 == kind);
        let in_code = all_its().filter(|i| !clean[*i]).all(|i| code[marks[i].0]);
        let its: Vec<_> = all_its().filter(|i| !in_code || !clean[*i]).map(|i| &marks[i]).collect();
        if let [first, .., last] | [first @ last] = &its[..]
            && !all_its().all(|i| clean[i])
        {
            let is_paired = its.len() % 2 == 0 && its.iter().enumerate().all(|(n, mark)| mark.2 == (n % 2 == 1) && (in_code || mark.3));
            hidden[first.0..if is_paired { last.0 + 1 } else { all.len() }].fill(true);
        }
    }
    (table, hidden)
}

fn digits(text: &str, least: usize, most: usize) -> Option<&str> {
    let n = text.bytes().take_while(u8::is_ascii_digit).take(most).count();
    (n >= least).then(|| &text[n..])
}
/// The text after a day at its front.
fn past_day(text: &str) -> Option<&str> {
    let chinese = || {
        let month = digits(text, 4, 4)?.strip_prefix('年')?;
        let day = digits(digits(month, 1, 2)?.strip_prefix('月')?, 1, 2)?;
        Some(day.strip_prefix('日').unwrap_or(day))
    };
    chinese().or_else(|| {
        let mut rest = digits(text, 4, 4)?;
        for _ in 0..2 {
            rest = rest.strip_prefix('-').and_then(|r| digits(r, 2, 2)).unwrap_or(rest);
        }
        Some(rest)
    })
}
/// The places of `[Source: …]`.
fn cited(text: &str) -> Vec<(usize, usize)> {
    let (small, mut out, mut at) = (text.to_ascii_lowercase(), Vec::new(), 0);
    while let Some(from) = small[at..].find("[source:").map(|n| at + n) {
        let Some(end) = small[from..].find(']').map(|n| from + n + 1) else {
            break;
        };
        out.push((from, end));
        at = end;
    }
    out
}
/// The text begins with a whole day.
fn has_full_day(text: &str) -> bool {
    let Some(rest) = digits(text, 4, 4) else {
        return false;
    };
    let two = |rest: &str, sign| rest.strip_prefix(sign).and_then(|r| digits(r, 2, 2)).map(str::len);
    let chinese = || digits(digits(rest.strip_prefix('年')?, 1, 2)?.strip_prefix('月')?, 1, 2);
    two(rest, '-').is_some_and(|n| two(&rest[rest.len() - n..], '-').is_some()) || chinese().is_some()
}
/// `may_be_code`: one way to read the marks of code puts it in a block that closes.
fn said_of(line: &str, is_code: bool, may_be_code: bool) -> Option<Said> {
    let line = trim(line);
    if opens(line).is_some() || !is_code && is_comment(line) {
        return None;
    }
    let bare = line.trim_start_matches(|c| space(c) || matches!(c, '-' | '*' | '+' | '#'));
    let words: Vec<&str> = bare.split(|c| space(c) || c == '*').filter(|w| !w.is_empty()).collect();
    let text = words.join(" ");
    if text.is_empty() {
        return None;
    }
    let mut key = match past_day(&text) {
        Some(rest) => {
            let what = rest.trim_start_matches(|c| space(c) || matches!(c, ':' | '|' | '-' | '–' | '—'));
            let has_bar = rest[..rest.len() - what.len()].contains('|');
            let dash = between(what).filter(|_| has_bar);
            dash.map_or(what, |(at, n)| &what[at + n..]).to_owned()
        }
        None => text.clone(),
    };
    for (from, end) in cited(&key).into_iter().rev() {
        let from = key[..from].trim_end_matches(space).len();
        key.replace_range(from..end, "");
    }
    let key = trim(&key).to_owned();
    Some(Said { key: if key.is_empty() { text.clone() } else { key }, text, is_code: is_code || may_be_code, has_day: false })
}
/// A bullet whose source has a day.
fn has_cited_day(line: &str) -> bool {
    let line = line.trim_start_matches(space);
    let is_bullet = line.strip_prefix(['-', '*', '+']).is_some_and(|r| r.starts_with(space));
    let has_day = |(from, end): (usize, usize)| {
        let inner = line[from + "[source:".len()..end - 1].trim_end_matches(space).as_bytes();
        inner.len() >= 10
            && inner[inner.len() - 10..].iter().enumerate().all(|(i, b)| if matches!(i, 4 | 7) { *b == b'-' } else { b.is_ascii_digit() })
    };
    is_bullet && cited(line).into_iter().any(has_day)
}
/// A `#` or `##` heading, in small letters.
fn heading(line: &str) -> Option<String> {
    let line = line.trim_end_matches(space);
    let bare = line.trim_start_matches(' ');
    let words = bare.trim_start_matches('#');
    let marks = bare.len() - words.len();
    let is_one = line.len() - bare.len() <= 3 && matches!(marks, 1 | 2) && (words.is_empty() || words.starts_with(space));
    is_one.then(|| {
        let words = words.split(space).filter(|w| !w.is_empty()).map(str::to_lowercase);
        [bare[..marks].to_owned()].into_iter().chain(words).collect::<Vec<_>>().join(" ")
    })
}

fn outline<'a>(all: Vec<&'a str>, code: &[bool], marks: Vec<usize>) -> Outline<'a> {
    let (held, (table, hidden)) = (held_lines(&all), tables_of(&all, code));
    let (mut sections, mut said): (Vec<Section>, Vec<(String, bool)>) = (Vec::new(), Vec::new());
    // Nothing but dated lines so far.
    let mut is_list = true;
    let end = |sections: &mut Vec<Section>, to: usize, is_list: bool| {
        if let Some(last) = sections.last_mut() {
            last.to = to;
            last.has_entries = last.has_stored || is_list && last.has_days && (last.is_below || last.is_called_so());
        }
    };
    let open = |name: String, is_named: bool, from: usize| Section {
        name,
        is_named,
        is_bare: true,
        is_below: marks.first().is_some_and(|m| from >= *m),
        is_doubtful: held[from] != Held::Not,
        from,
        to: all.len(),
        ..Section::default()
    };
    // Entries may stand above every heading.
    if !marks.contains(&0) {
        sections.push(open(String::new(), true, 0));
    }
    for (i, line) in all.iter().enumerate() {
        if marks.contains(&i) {
            end(&mut sections, i, is_list);
            sections.push(open(TIMELINE.into(), false, i));
            is_list = true;
            continue;
        }
        if let Some(name) = heading(line).filter(|_| !code[i]) {
            // The heading right below a mark belongs to it.
            let its = sections.last_mut().filter(|s| !s.is_named);
            if let Some(its) = its.filter(|s| all[s.from + 1..i].iter().all(|l| trim(l).is_empty())) {
                (its.name, its.is_named) = (name, true);
                continue;
            }
            end(&mut sections, i, is_list);
            sections.push(open(name, true, i));
            is_list = true;
            continue;
        }
        let mut says = if table[i] { None } else { said_of(line, code[i], held[i] == Held::Closed) };
        said.extend(says.as_ref().map(|s| (s.text.clone(), s.is_code)));
        let Some(own) = sections.last_mut().filter(|_| !trim(line).is_empty()) else {
            continue;
        };
        let is_note = !code[i] && is_own_note(line);
        own.is_written |= is_note;
        own.is_bare &= says.is_none() && !table[i] && opens(trim(line)).is_none();
        let is_stored = !code[i] && !table[i] && (is_entry(line) || has_cited_day(line));
        own.has_stored |= is_stored;
        let goes_on = own.has_days && line.len() - line.trim_start_matches(space).len() >= 2;
        let is_bullet = is_stored || !code[i] && is_dated(line);
        let has_day = is_bullet || !code[i] && says.as_ref().is_some_and(|s| has_full_day(&s.text));
        own.has_days |= has_day;
        if let Some(said) = &mut says {
            said.has_day = has_day;
        }
        if !is_bullet && (code[i] || !goes_on) && !is_note {
            is_list = false;
        }
        own.said.extend(says);
    }
    end(&mut sections, all.len(), is_list);
    Outline { lines: all, table, hidden, marks, held, sections, said }
}

fn markers<'a>(all: &'a [&str], code: &'a [bool]) -> impl Iterator<Item = usize> + 'a {
    (0..all.len()).filter(|i| !code[*i] && is_timeline_mark(all[*i]))
}
/// `above` and `below` are the page's two halves.
fn stored<'a>(above: &'a str, below: &'a str) -> Outline<'a> {
    let mut all: Vec<&str> = above.split('\n').collect();
    let mut code = code_lines(above);
    if trim(below).is_empty() {
        return outline(all, &code, Vec::new());
    }
    let (from, rest, in_rest) = (all.len(), below.split('\n').collect::<Vec<_>>(), code_lines(below));
    let marks = std::iter::once(from).chain(markers(&rest, &in_rest).map(|i| from + 1 + i)).collect();
    all.push("<!-- timeline -->");
    code.push(false);
    all.extend(rest);
    code.extend(in_rest);
    let mut page = outline(all, &code, marks);
    // Where nothing stands below a heading, the heading is what the page says: `## 2026-04-01 — Signed the lease`.
    for section in page.sections.iter_mut().filter(|s| s.is_below && s.is_named && s.is_bare && !s.is_called_so()) {
        let from = section.from + usize::from(page.marks.contains(&section.from));
        let heading = page.lines[from..].iter().find(|l| !trim(l).is_empty());
        if let Some(said) = heading.and_then(|l| said_of(l, false, false)) {
            page.said.push((said.text.clone(), false));
            section.said.push(said);
            section.is_bare = false;
        }
    }
    page
}
fn sent(text: &str) -> Outline<'_> {
    let (all, code) = (text.split('\n').collect::<Vec<_>>(), code_lines(text));
    let first = all.iter().position(|l| !trim(l).is_empty()).unwrap_or(all.len());
    let is_rule = |i: &usize| {
        let next = || all[i + 1..].iter().find(|l| !trim(l).is_empty());
        *i > first && !code[*i] && trim(all[*i]) == "---" && next().is_some_and(|l| timeline_heading(l) == Some(""))
    };
    let mut marks: Vec<usize> = markers(&all, &code).collect();
    if marks.is_empty() {
        marks.extend((0..all.len()).find(is_rule));
    }
    outline(all, &code, marks)
}

fn keys(section: &Section) -> HashSet<&str> {
    section.said.iter().map(|l| &*l.key).collect()
}

/// Does the new text bring a timeline of its own, so that it counts as it is? With a mark it does. A mark that could stand in an example does only if the
/// old one could too, or if everything that stood below the old one is there. A `---` counts only above the heading that the old one has, with entries if
/// that had some, and never if entries stand above the old mark. If the same heading stands above the old mark too, it needs a line of the one below, and
/// if the old one has a mark further down it never counts: then the `---` is a rule in the page's text.
fn brings_its_own(was: &Outline, now: &Outline) -> bool {
    let Some((mark, mine)) = now.marks.first().and_then(|m| Some((*m, now.sections.iter().find(|s| s.from == *m)?))) else {
        return false;
    };
    let stood = was.marks.first().copied();
    let has = keys(mine);
    let is_his = |s: &Section| {
        if s.said.is_empty() { has.is_empty() } else { s.said.iter().any(|l| has.contains(&*l.key)) }
    };
    if trim(now.lines[mark]) == "---" {
        let old = was.sections.iter().find(|s| Some(s.from) == stood).filter(|old| old.is_named && old.name == mine.name);
        let has_entries = was.sections.iter().any(|s| s.is_kept() && (s.is_day() || !s.was_text()) && (!s.is_below || mine.is_text()));
        let Some(old) = old.filter(|_| was.marks.len() == 1 && !has_entries) else {
            return false;
        };
        let mut above = was.sections.iter().filter(|s| !s.is_below && s.name == mine.name).peekable();
        let needs_a_line = above.peek().is_some() && !has.is_empty();
        if needs_a_line && !is_his(old) || above.any(is_his) {
            return false;
        }
    }
    let held = now.held[mark];
    fn below<'a>(all: &'a Outline) -> impl Iterator<Item = &'a Said> {
        all.sections.iter().filter(|s| s.is_below).flat_map(|s| &s.said)
    }
    let count = |all| {
        let mut count: HashMap<&str, usize> = HashMap::new();
        below(all).for_each(|l| *count.entry(&l.text).or_default() += 1);
        count
    };
    let (stays, known) = (count(now), count(was));
    let is_whole = !known.is_empty() && known.iter().all(|(text, n)| stays.get(text).is_some_and(|m| m >= n));
    if held == Held::Not || is_whole || stood.is_none_or(|m| was.held[m] != held) {
        return held == Held::Not || is_whole;
    }
    let keys: HashSet<&str> = below(was).map(|l| &*l.key).collect();
    held == Held::Open || below(now).any(|l| keys.contains(&*l.key))
}

/// An empty `## Timeline` or `## History` takes everything away, unless the page had it empty too.
fn empties(was: &Outline, now: &Outline) -> bool {
    [TIMELINE, "## history"].iter().any(|name| {
        let old = || was.sections.iter().filter(|s| s.name == *name);
        let sent = now.sections.iter().filter(|s| s.name == *name && s.is_bare && !s.is_doubtful).count();
        sent >= old().filter(|s| s.is_bare).count() + old().filter(|s| s.has_days).count().max(1)
    })
}

/// The sections of one name that the new text has again, by what they say or by standing where they stood.
fn came_back(was: &[&Section], now: &[&Section]) -> HashSet<usize> {
    let mut owners: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, old) in was.iter().enumerate() {
        for line in &old.said {
            let all = owners.entry(&line.key).or_default();
            if all.last() != Some(&i) {
                all.push(i);
            }
        }
    }
    let (mut back, mut shared, mut fresh) = (HashSet::new(), HashSet::new(), Vec::new());
    for section in now {
        let keys = keys(section);
        let of: HashSet<usize> = keys.iter().filter_map(|k| owners.get(k)).flatten().copied().collect();
        if of.is_empty() && !section.is_doubtful {
            fresh.push(*section);
        }
        for i in &of {
            let old = was[*i];
            if section.is_doubtful && !old.is_doubtful {
                continue;
            }
            shared.insert(*i);
            if (old.was_text() || !section.is_text()) && (of.len() == 1 || old.said.iter().all(|l| keys.contains(&*l.key))) {
                back.insert(*i);
            }
        }
    }
    let gone: Vec<usize> = (0..was.len()).filter(|i| !was[*i].said.is_empty() && !shared.contains(i)).collect();
    let silent = |all: &[&Section]| all.iter().filter(|s| s.said.is_empty()).count();
    let places = fresh.len() - silent(&fresh) + silent(&fresh).saturating_sub(silent(was));
    let text = fresh.iter().filter(|s| s.is_text()).count();
    let entries = gone.iter().filter(|i| !was[**i].was_text()).count();
    let has_heading = now.iter().any(|s| !s.is_doubtful);
    // Nothing says that other text above every heading is an edit of it.
    for i in gone.iter().filter(|i| !was[**i].name.is_empty()) {
        let is_text = was[*i].was_text();
        let has_place = places >= gone.len() && (is_text || places >= text + entries);
        // Text above the mark is the page's own: new words under its heading are an edit of it.
        if has_place || is_text && !was[*i].is_below && has_heading {
            back.insert(*i);
        }
    }
    back
}

/// What a section says, with GBrain's tables taken out of it.
fn text_of(all: &Outline, section: &Section) -> String {
    let from = section.from + usize::from(all.marks.contains(&section.from));
    let parts = [Some((from, section.to)), section.joined.map(|(from, to)| (from + 1, to))];
    let part = |(from, to): (usize, usize)| {
        let said: Vec<&str> = (from..to).filter(|i| !all.table[*i]).map(|i| all.lines[i]).collect();
        let first = said.iter().position(|l| !trim(l).is_empty()).unwrap_or(said.len());
        said[first..].join("\n").trim_end_matches(space).to_owned()
    };
    parts.into_iter().flatten().map(part).collect::<Vec<_>>().join("\n\n")
}

/// `is_first`: the first part stood right below the mark. `is_hidden`: other readers don't see all of the parts.
#[derive(Default)]
pub struct LeftOut {
    pub parts: Vec<String>,
    pub is_first: bool,
    pub is_hidden: bool,
}
/// The sections of the page's timeline that the new text leaves out, each as it stood. Both texts
/// are the ones below the fields. `named`: the heading of a section that he changes by its name, so it counts as sent.
pub fn left_out(page: &str, new: &str, named: Option<&str>) -> LeftOut {
    let (above, below) = halves(page);
    let mut was = stored(&above, &below);
    let now = sent(new);
    // Entries that GBrain wrote under the text's own `## Timeline`, and the ones below the mark, are one timeline once it came with one of those.
    let rest = was.sections.iter().position(|s| was.marks.first() == Some(&s.from) && !s.is_named);
    let written = was.sections.iter().position(|s| s.name == TIMELINE && s.is_written && !s.is_below);
    if let (Some(rest), Some(written)) = (rest, written) {
        let mut came: HashSet<&str> = now.sections.iter().filter(|s| s.name == TIMELINE).flat_map(keys).collect();
        for line in &was.sections[written].said {
            came.remove(&*line.key);
        }
        let said = &was.sections[rest].said;
        if said.is_empty() || said.iter().any(|l| came.contains(&*l.key)) {
            let rest = was.sections.remove(rest);
            was.sections[written].joined = Some((rest.from, rest.to));
            was.sections[written].said.extend(rest.said);
        }
    }
    let was = was;
    let kept: Vec<&Section> = was.sections.iter().filter(|s| s.is_kept()).collect();
    if kept.is_empty() || brings_its_own(&was, &now) || empties(&was, &now) {
        return LeftOut::default();
    }
    // An entry that came only inside a code block is an example. Code may come back as text.
    let count = |all: &[(String, bool)]| {
        let mut count = HashMap::new();
        for (text, is_code) in all {
            *count.entry((text.clone(), true)).or_insert(0_usize) += 1;
            *count.entry((text.clone(), false)).or_insert(0) += usize::from(!is_code);
        }
        count
    };
    let (before, after) = (count(&was.said), count(&now.said));
    // An entry above every heading may have moved into the timeline, where it stood too.
    let came = |l: &Said, is_above_all: bool| {
        let line = (l.text.clone(), l.is_code);
        let least = if is_above_all { 1 } else { before[&line] };
        after.get(&line).is_some_and(|n| *n >= least)
    };
    fn by_name(all: &[Section]) -> HashMap<&str, Vec<&Section>> {
        let mut out: HashMap<&str, Vec<&Section>> = HashMap::new();
        for section in all {
            out.entry(&section.name).or_default().push(section);
        }
        out
    }
    let (old, sent) = (by_name(&was.sections), by_name(&now.sections));
    let names: HashSet<&str> = kept.iter().map(|s| &*s.name).collect();
    let mut back: HashSet<usize> = HashSet::new();
    for name in names {
        let all = &old[name];
        back.extend(came_back(all, sent.get(name).map_or(&[], |s| s)).into_iter().map(|i| all[i].from));
    }
    let is_named = |s: &Section| named.is_some_and(|n| s.name.trim_start_matches('#').trim() == n);
    // Below the mark, a section with a name of its own is no timeline by that name: it came back if its entries did.
    let has_entries = |s: &Section| !s.is_below || s.is_called_so() || s.said.iter().filter(|l| l.has_day).all(|l| came(l, false));
    let is_sent = |s: &Section| back.contains(&s.from) && has_entries(s) || is_named(s) || s.said.iter().all(|l| came(l, s.name.is_empty()));
    let left: Vec<&Section> = kept.into_iter().filter(|s| !is_sent(s)).collect();
    let is_first = left.first().is_some_and(|s| was.marks.first() == Some(&s.from));
    let is_hidden = |s: &&Section| [Some((s.from, s.to)), s.joined].into_iter().flatten().any(|(from, to)| was.hidden[from..to].contains(&true));
    LeftOut { is_hidden: left.iter().any(is_hidden), parts: left.into_iter().map(|s| text_of(&was, s)).collect(), is_first }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_examples_of_both_engines() {
        let all: serde_json::Value = serde_json::from_str(include_str!("../../../../../test/fixtures/timeline-kept/examples.json")).unwrap();
        for case in all.as_array().unwrap() {
            let text = |key: &str| case[key].as_str().unwrap();
            let left: Vec<&str> = case["left"].as_array().unwrap().iter().map(|l| l.as_str().unwrap()).collect();
            let out = left_out(text("page"), text("sent"), None);
            assert_eq!(out.parts, left, "{}", text("name"));
            assert_eq!(out.is_hidden, case["hidden"] == true, "{}", text("name"));
            let windows = |key: &str| text(key).replace('\n', "\r\n");
            let read = left_out(&windows("page"), &windows("sent"), None).parts;
            assert_eq!(read, left.iter().map(|l| l.replace('\n', "\r\n")).collect::<Vec<_>>(), "{} with \\r\\n", text("name"));
        }
    }
}
