//! Facts, takes and links that a page keeps in a table, in the form of today's GBrain.
//!
//! A row that can't be read is left out and reported, so one slip of the pen doesn't cost the others.

use crate::text::{lines, trim};
use std::borrow::Cow;
use std::collections::BTreeSet;
use std::ops::Range;

/// One kind of table.
pub struct Kind {
    name: &'static str,
    /// In the usual order. A table whose header has the first of them in this order can have rows that go on with the next.
    pub columns: &'static [&'static str],
    /// How many of them every table has.
    needed: usize,
}
pub const FACTS: Kind = Kind {
    name: "facts",
    columns: &[
        "#",
        "claim",
        "kind",
        "confidence",
        "visibility",
        "notability",
        "valid_from",
        "valid_until",
        "source",
        "context",
        "claim_metric",
        "claim_value",
        "claim_unit",
        "claim_period",
        "attributed_to",
        "entity",
    ],
    needed: 9,
};
pub const TAKES: Kind = Kind {
    name: "takes",
    columns: &[
        "#", "claim", "kind", "who", "weight", "since", "source", "resolved", "quality",
        "evidence", "value", "unit", "by",
    ],
    needed: 6,
};
pub const LINKS: Kind = Kind {
    name: "links",
    columns: &[
        "to",
        "type",
        "source",
        "valid_from",
        "valid_until",
        "context",
    ],
    needed: 1,
};

impl Kind {
    pub fn begin(&self) -> String {
        format!("<!--- gbrain:{}:begin -->", self.name)
    }
    pub fn end(&self) -> String {
        format!("<!--- gbrain:{}:end -->", self.name)
    }
}

#[derive(Debug)]
pub struct Row {
    layout: Vec<&'static str>,
    cells: Vec<String>,
    /// Where they are in its line, from bar to bar.
    places: Vec<Range<usize>>,
    /// Its line in the text, with the line break.
    pub line: Range<usize>,
}
impl Row {
    /// Empty if the row has no such cell.
    pub fn get(&self, column: &str) -> &str {
        let at = self.layout.iter().position(|c| *c == column);
        at.and_then(|i| self.cells.get(i))
            .map_or("", String::as_str)
    }
    /// Which of its cells has this column, and how many there are. It may have fewer than the table has columns.
    pub fn place(&self, column: &str) -> (Option<usize>, usize) {
        let at = self.layout.iter().position(|c| *c == column);
        (at, self.places.len())
    }
    /// Where a cell is in its line, without the bars.
    pub fn cell(&self, column: &str) -> Option<Range<usize>> {
        self.places.get(self.place(column).0?).cloned()
    }
    /// The number in its first column, from 1.
    pub fn number(&self) -> Option<u64> {
        let text = self.get("#");
        let digits = text.len() - text.trim_start_matches(|c: char| c.is_ascii_digit()).len();
        text[..digits].parse().ok().filter(|n| *n > 0)
    }
    /// The claim, and whether it's still believed. `~~struck out~~` is not.
    pub fn claim(&self) -> (&str, bool) {
        let claim = self.get("claim");
        match claim
            .strip_prefix("~~")
            .and_then(|c| c.strip_suffix("~~"))
            .filter(|c| !c.is_empty())
        {
            Some(struck) => (trim(struck), false),
            None => (claim, true),
        }
    }
}
#[derive(Debug, Default)]
pub struct Table {
    pub columns: Vec<&'static str>,
    /// The two lines above the rows, if the table has them.
    pub header: Range<usize>,
    pub rows: Vec<Row>,
    /// Lines in it that aren't rows, or can't be read as one, and why.
    pub skipped: Vec<(Range<usize>, String)>,
    /// All of it, markers included.
    pub all: Range<usize>,
}

/// All tables of this kind. `seen` is the text without code. An error means that nothing in them can be relied on.
pub fn read(text: &str, seen: &str, kind: &Kind) -> Result<Vec<Table>, String> {
    let (begin, end, name) = (kind.begin(), kind.end(), kind.name);
    let (mut out, mut at) = (Vec::new(), 0);
    loop {
        let next = |mark: &str| seen[at..].find(mark).map(|n| at + n);
        let (from, to) = match (next(&begin), next(&end)) {
            (None, None) => return Ok(out),
            (Some(from), Some(to)) if from < to => (from, to),
            _ => return Err(format!("a marker of the {name} table is missing")),
        };
        if seen[from + begin.len()..to].contains(&begin) {
            return Err(format!("a marker of the {name} table is missing"));
        }
        at = to + end.len();
        out.push(one(text, from + begin.len()..to, from..at, kind)?);
    }
}
fn one(text: &str, inner: Range<usize>, all: Range<usize>, kind: &Kind) -> Result<Table, String> {
    let (start, to, name) = (inner.start, inner.end, kind.name);
    let mut t = Table {
        header: to..to,
        all,
        ..Table::default()
    };
    for (at, line) in lines(&text[start..to]) {
        let line_at = start + at..start + at + line.len();
        if trim(line).is_empty() {
            continue;
        }
        let Some((cells, places)) = cells(line) else {
            t.skipped
                .push((line_at, format!("a line in the {name} table isn't a row")));
            continue;
        };
        if t.columns.is_empty() {
            t.columns = columns(&cells, kind)?;
            t.header = line_at;
            continue;
        }
        if cells
            .iter()
            .all(|c| !c.is_empty() && c.chars().all(|c| matches!(c, '-' | ':' | ' ' | '\n')))
        {
            if t.rows.is_empty() {
                t.header.end = line_at.end;
            }
            continue;
        }
        let usual = t.columns[..] == kind.columns[..t.columns.len().min(kind.columns.len())];
        let layout = if usual {
            kind.columns.to_vec()
        } else {
            t.columns.clone()
        };
        if cells.iter().skip(layout.len()).any(|c| !c.is_empty()) {
            t.skipped.push((
                line_at,
                format!("a row of the {name} table has more cells than columns"),
            ));
        } else if t
            .columns
            .iter()
            .skip(cells.len())
            .any(|c| kind.columns[..kind.needed].contains(c))
        {
            t.skipped.push((
                line_at,
                format!("a row of the {name} table has too few cells"),
            ));
        } else {
            t.rows.push(Row {
                layout,
                cells,
                places,
                line: line_at,
            });
        }
    }
    if t.columns.is_empty() && !(t.skipped.is_empty()) {
        return Err(format!("the {name} table has no header"));
    }
    Ok(t)
}
fn columns(cells: &[String], kind: &Kind) -> Result<Vec<&'static str>, String> {
    let mut out: Vec<&'static str> = Vec::new();
    for cell in cells {
        let cell = if kind.name == "takes" && cell.eq_ignore_ascii_case("holder") {
            "who"
        } else {
            cell
        };
        match kind.columns.iter().find(|c| cell.eq_ignore_ascii_case(c)) {
            Some(c) if !out.contains(c) => out.push(c),
            _ => {
                return Err(format!(
                    "the {} table has a column that is unknown or there twice",
                    kind.name
                ));
            }
        }
    }
    match kind.columns[..kind.needed]
        .iter()
        .find(|c| !out.contains(c))
    {
        Some(c) => Err(format!("the {} table has no column {c:?}", kind.name)),
        None => Ok(out),
    }
}
/// `None` if the line isn't a row.
fn cells(line: &str) -> Option<(Vec<String>, Vec<Range<usize>>)> {
    let inner = trim(line).strip_prefix('|').filter(|l| l.contains('|'))?;
    let start = line.find('|')? + 1;
    let (mut from, to) = (start, start + inner.len());
    let mut places = Vec::new();
    for at in inner.match_indices('|').map(|m| start + m.0) {
        if !line[from..at].ends_with('\\') {
            places.push(from..at);
            from = at + 1;
        }
    }
    // A bar at the end closes the last cell.
    if from < to {
        places.push(from..to);
    }
    let text = |at: &Range<usize>| shown(trim(&line[at.clone()].replace("\\|", "|"))).into_owned();
    Some((places.iter().map(text).collect(), places))
}
/// A cell as it was before it was written: `<br>` is a line break, and `gbrain&#58;facts:begin` one of the markers.
pub fn shown(cell: &str) -> Cow<'_, str> {
    if !cell.contains(['<', '&']) {
        return cell.into();
    }
    let (mut out, mut rest) = (String::new(), cell);
    while let Some(at) = rest.find(['<', '&']) {
        out += &rest[..at];
        let here = &rest[at..];
        let line_break = crate::text::after(here, "<br").and_then(|r| {
            let r = r.trim_start_matches(crate::text::space);
            r.strip_prefix('/').unwrap_or(r).strip_prefix('>')
        });
        let more = here[1..].strip_prefix("amp;");
        if let Some(r) = line_break {
            out.push('\n');
            rest = r;
        } else if let Some(r) = here
            .strip_prefix("&#58;")
            .filter(|r| out.ends_with("gbrain") && is_marker(r))
        {
            out.push(':');
            rest = r;
        } else if let Some(r) = more.filter(|r| {
            out.ends_with("gbrain")
                && r.trim_start_matches("amp;")
                    .strip_prefix("#58;")
                    .is_some_and(is_marker)
        }) {
            // One step less far from a marker.
            let n = r.find('#').unwrap_or(0);
            out += "&";
            out += &r[..n + 4];
            rest = &r[n + 4..];
        } else {
            out.push_str(&here[..1]);
            rest = &here[1..];
        }
    }
    out += rest;
    out.into()
}
fn is_marker(text: &str) -> bool {
    let rest = [&FACTS, &TAKES, &LINKS]
        .iter()
        .find_map(|k| text.strip_prefix(k.name)?.strip_prefix(':'));
    rest.is_some_and(|r| r.starts_with("begin") || r.starts_with("end"))
}

/// A number and nothing else.
pub fn number(text: &str) -> Option<f64> {
    let plain = text
        .bytes()
        .all(|b| b.is_ascii_digit() || matches!(b, b'.' | b'e' | b'E' | b'+' | b'-'));
    (plain && !text.ends_with('.'))
        .then(|| text.parse().ok())
        .flatten()
        .filter(|n: &f64| n.is_finite())
}
/// Also `$1,250.5`, `900k` and `2.5M`.
pub fn amount(text: &str) -> Option<f64> {
    let (minus, text) = text
        .strip_prefix('-')
        .map_or((1.0, text.strip_prefix('+').unwrap_or(text)), |t| (-1.0, t));
    let text = text.strip_prefix(['$', '€', '£']).unwrap_or(text);
    let (text, times) = match text.chars().last()?.to_ascii_lowercase() {
        'k' => (&text[..text.len() - 1], 1e3),
        'm' => (&text[..text.len() - 1], 1e6),
        'b' => (&text[..text.len() - 1], 1e9),
        _ => (text, 1.0),
    };
    let text = trim(text);
    let whole = text.split(['.', 'e', 'E']).next()?;
    let mut groups = whole.split(',');
    let first = groups.next()?.len();
    let mut more = groups.peekable();
    if more.peek().is_some() && !((1..=3).contains(&first) && more.all(|g| g.len() == 3))
        || text[whole.len()..].contains(',')
        || text.starts_with(['+', '-'])
    {
        return None;
    }
    number(&text.replace(',', ""))
        .map(|n| minus * n * times)
        .filter(|n| n.is_finite())
}
/// A day there is, written as `2024-05-01`.
pub fn is_day(text: &str) -> bool {
    let b = text.as_bytes();
    let digits = |r: Range<usize>| {
        text.get(r)
            .filter(|t| t.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|t| t.parse::<u32>().ok())
    };
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return false;
    }
    let (Some(y), Some(m), Some(d)) = (digits(0..4), digits(5..7), digits(8..10)) else {
        return false;
    };
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    let days = match m {
        2 => 28 + u32::from(leap),
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => 0,
    };
    (1..=days).contains(&d)
}
/// The number of each row. After a merge in Git two can have the same: the later one gets the next number that is free. Not if a row says that it was
/// replaced by that number, because nobody knows which of the two did.
pub fn numbers(rows: &[Row]) -> Vec<Option<u64>> {
    let mut last = rows.iter().filter_map(Row::number).max().unwrap_or(0);
    let named = |n: u64| {
        let by = format!("superseded by #{n}");
        rows.iter().any(|r| {
            let context = r.get("context").to_lowercase();
            context.match_indices(&by).any(|(at, _)| {
                let after = &context[at + by.len()..];
                !after.starts_with(|c: char| c.is_ascii_digit())
            })
        })
    };
    let mut taken = BTreeSet::new();
    let mut next = |n: u64| {
        if taken.insert(n) {
            return Some(n);
        }
        last = last.checked_add(1).filter(|_| !named(n))?;
        taken.insert(last);
        Some(last)
    };
    rows.iter().map(|r| next(r.number()?)).collect()
}
/// The time in what follows a day, as in `T10:30:00Z`: hours and minutes, and perhaps seconds, parts of one and a zone.
pub fn time_of_day(rest: &str) -> Option<&str> {
    let time = rest.strip_prefix(['T', 't', ' '])?;
    let is_number = |t: &str| !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit());
    let two = |t: &str, below: u32| {
        t.len() == 2 && is_number(t) && t.parse::<u32>().is_ok_and(|n| n < below)
    };
    let (clock, zone) = time.split_at(time.find(['Z', 'z', '+', '-']).unwrap_or(time.len()));
    let (clock, is_part) = match clock.split_once('.') {
        Some((clock, part)) => (clock, is_number(part)),
        None => (clock, true),
    };
    let is_clock = match clock.split(':').collect::<Vec<_>>()[..] {
        [h, m] => two(h, 24) && two(m, 60),
        [h, m, s] => two(h, 24) && two(m, 60) && two(s, 60),
        _ => false,
    };
    let is_zone = matches!(zone, "" | "Z" | "z")
        || match zone[1..].split_once(':').or_else(|| zone[1..].split_at_checked(2)) {
            Some((h, m)) => two(h, 24) && two(m, 60),
            None => false,
        };
    (is_clock && is_part && is_zone).then_some(time)
}
