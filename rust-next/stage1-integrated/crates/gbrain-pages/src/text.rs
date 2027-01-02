//! Lines, code and the two halves of a page's text.

use std::borrow::Cow;
use std::ops::Range;

pub use gbrain_records::slug::space;

pub fn trim(s: &str) -> &str {
    s.trim_matches(space)
}
/// Each line with its line break, and where it starts.
pub fn lines(text: &str) -> impl Iterator<Item = (usize, &str)> {
    text.split_inclusive('\n').scan(0, |at, line| {
        let start = *at;
        *at += line.len();
        Some((start, line))
    })
}
/// Cuts `now` off the front, whatever its case is.
pub fn after<'a>(text: &'a str, start: &str) -> Option<&'a str> {
    let (front, rest) = text.split_at_checked(start.len())?;
    front.eq_ignore_ascii_case(start).then_some(rest)
}

/// The marks that open a block of code, and how many.
pub fn opens(line: &str) -> Option<(char, usize)> {
    let bare = line.trim_end_matches(['\n', '\r']);
    let marks = bare.trim_start_matches(' ');
    let mark = marks.chars().next().filter(|c| matches!(c, '`' | '~'))?;
    let run = marks.chars().take_while(|c| *c == mark).count();
    let is_one = bare.len() - marks.len() <= 3 && run >= 3;
    (is_one && !(mark == '`' && marks[run..].contains('`'))).then_some((mark, run))
}
pub fn closes(line: &str, open: (char, usize)) -> bool {
    let bare = line.trim_end_matches(['\n', '\r', ' ', '\t']);
    let marks = bare.trim_start_matches(' ');
    bare.len() - marks.len() <= 3 && marks.len() >= open.1 && marks.chars().all(|c| c == open.0)
}
/// Code between backticks in one line.
fn spans(line: &str) -> Vec<Range<usize>> {
    let bytes = line.as_bytes();
    let run = |from: usize| bytes[from..].iter().take_while(|b| **b == b'`').count();
    let (mut out, mut at) = (Vec::new(), 0);
    while let Some(start) = line[at..].find('`').map(|n| at + n) {
        let n = run(start);
        at = start + n;
        if bytes[..start]
            .iter()
            .rev()
            .take_while(|b| **b == b'\\')
            .count()
            % 2
            == 1
        {
            continue;
        }
        let mut from = at;
        while let Some(end) = line[from..].find('`').map(|n| from + n) {
            from = end + run(end);
            if from - end == n {
                out.push(start..from);
                at = from;
                break;
            }
        }
    }
    out
}

/// The blocks of code. With `sure`, one only counts if all of them are closed and none holds a line that could open one: a stray mark further up would
/// turn what is code and what isn't around.
pub fn blocks(text: &str, sure: bool) -> Vec<Range<usize>> {
    let mut blocks = Vec::new();
    let (mut open, mut odd) = (None::<(usize, (char, usize))>, false);
    for (at, line) in lines(text) {
        match open {
            Some((from, marks)) if closes(line, marks) => {
                blocks.push(from..at + line.len());
                open = None;
            }
            Some((_, marks)) => {
                odd |= opens(line).is_some_and(|m| m.0 == marks.0 && m.1 >= marks.1)
            }
            None => open = opens(line).map(|marks| (at, marks)),
        }
    }
    if sure && (odd || open.is_some()) {
        return Vec::new();
    }
    blocks.extend(open.map(|(from, _)| from..text.len()));
    blocks
}

/// The text with spaces instead of code, as long as before.
pub fn without_code(text: &str, sure: bool) -> Cow<'_, str> {
    if !text.contains(['`', '~']) {
        return text.into();
    }
    let blocks = blocks(text, sure);
    let mut next = blocks.iter().peekable();
    let mut in_lines = Vec::new();
    for (at, line) in lines(text) {
        while next.next_if(|b| b.end <= at).is_some() {}
        if next.peek().is_none_or(|b| at < b.start) {
            in_lines.extend(spans(line).into_iter().map(|s| at + s.start..at + s.end));
        }
    }
    let mut out = text.as_bytes().to_vec();
    for b in blocks.into_iter().chain(in_lines).flatten() {
        if !matches!(out[b], b'\n' | b'\r') {
            out[b] = b' ';
        }
    }
    String::from_utf8(out).map_or_else(|_| text.into(), Cow::Owned)
}

/// `## Timeline` or `## History`, and what comes after the word.
pub fn timeline_heading(line: &str) -> Option<&str> {
    let line = trim(line).strip_prefix("##")?;
    let word = line.trim_start_matches(space);
    let rest = after(word, "timeline").or_else(|| after(word, "history"))?;
    let ends = !rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_');
    (word.len() < line.len() && ends).then_some(rest)
}
/// The line that stands above a timeline.
pub fn is_timeline_mark(line: &str) -> bool {
    let line = trim(line);
    let mut words = line.split(space).filter(|w| !w.is_empty());
    matches!(line, "<!-- timeline -->" | "<!--timeline-->")
        || words.next() == Some("---") && words.next().is_some_and(|w| w.eq_ignore_ascii_case("timeline")) && words.next() == Some("---") && words.next().is_none()
}
/// `- 2024-05-01: …`, or only a year.
pub fn is_dated(line: &str) -> bool {
    let line = line.trim_start_matches(space);
    let Some(rest) = line
        .strip_prefix(['-', '*', '+'])
        .filter(|r| r.starts_with(space))
    else {
        return false;
    };
    let rest = rest.trim_start_matches(space).trim_start_matches('*');
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    digits == 4 && !rest[4..].starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
}

/// What a page says, and its timeline.
pub fn halves(body: &str) -> (String, String) {
    let plain = without_code(body, true);
    let seen: Vec<&str> = plain.split('\n').collect();
    let all: Vec<&str> = body.split('\n').collect();
    let first = all
        .iter()
        .position(|l| !trim(l).is_empty())
        .unwrap_or(all.len());
    let parts = |timeline: Range<usize>, skip: usize| {
        let truth: Vec<&str> = all[..timeline.start]
            .iter()
            .chain(&all[timeline.end..])
            .copied()
            .collect();
        let timeline = all[timeline.start + skip..timeline.end].join("\n");
        (trim(&truth.join("\n")).into(), trim(&timeline).into())
    };
    let begins = |i: usize| {
        let line = trim(seen[i]);
        if is_timeline_mark(line) {
            return true;
        }
        let next = || seen[i + 1..].iter().find(|l| !trim(l).is_empty());
        line == "---" && i > first && next().is_some_and(|l| timeline_heading(l) == Some(""))
    };
    if let Some(i) = (0..seen.len()).find(|i| begins(*i)) {
        return parts(i..all.len(), 1);
    }
    // A heading alone is enough if there is nothing below it but dated lines.
    let seen = without_code(body, false);
    let seen: Vec<&str> = seen.split('\n').collect();
    for i in (first + 1..seen.len()).filter(|i| timeline_heading(seen[*i]).is_some()) {
        let mut dated = 0;
        let mut end = all.len();
        for (j, line) in all.iter().enumerate().skip(i + 1) {
            let bare = trim(line);
            if bare
                .strip_prefix("##")
                .is_some_and(|r| r.starts_with(space))
            {
                end = j;
                break;
            }
            let indent = line.len() - line.trim_start_matches(space).len();
            if is_dated(line) {
                dated += 1;
            } else if !bare.is_empty() && (dated == 0 || indent < 2) {
                dated = 0;
                break;
            }
        }
        if dated > 0 {
            return parts(i..end, 0);
        }
    }
    (trim(body).into(), String::new())
}

/// The first heading, for a page whose fields give no title.
pub fn heading(body: &str) -> Option<String> {
    let seen = without_code(body, false);
    let title = |(at, line): (usize, &str)| {
        line.strip_prefix('#').filter(|l| l.starts_with(space))?;
        let whole = trim(&body[at + 1..at + line.len()]);
        let open = whole.trim_end_matches('#');
        let title = if open.ends_with(space) {
            trim(open)
        } else {
            whole
        };
        (!title.is_empty()).then(|| title.to_string())
    };
    lines(&seen).find_map(title)
}
