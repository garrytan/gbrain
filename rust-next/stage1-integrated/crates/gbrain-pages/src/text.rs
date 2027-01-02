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

/// A line of marks that can open or close a block of code. `is_bare`: nothing stands behind them. `is_deep`: more than three spaces stand before them.
struct Marks {
    mark: char,
    run: usize,
    is_bare: bool,
    is_deep: bool,
}
fn marks(line: &str) -> Option<Marks> {
    let line = line.strip_suffix('\n').unwrap_or(line);
    let line = line.strip_suffix('\r').unwrap_or(line);
    let marks = line.trim_start_matches(space);
    let mark = marks.chars().next().filter(|c| matches!(c, '`' | '~'))?;
    let rest = marks.trim_start_matches(mark);
    let run = marks.len() - rest.len();
    let is_one = run >= 3 && !rest.contains(['\r', '\u{2028}', '\u{2029}']) && !(mark == '`' && rest.contains('`'));
    let before = &line[..line.len() - marks.len()];
    is_one.then(|| Marks { mark, run, is_bare: rest.chars().all(|c| matches!(c, ' ' | '\t')), is_deep: before.len() > 3 || before.contains(|c| c != ' ') })
}
/// The marks that open a block of code, and how many.
pub fn opens(line: &str) -> Option<(char, usize)> {
    marks(line).filter(|m| !m.is_deep).map(|m| (m.mark, m.run))
}
pub fn closes(line: &str, open: (char, usize)) -> bool {
    marks(line).is_some_and(|m| !m.is_deep && m.is_bare && m.mark == open.0 && m.run >= open.1)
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

/// For each line of `text.split('\n')`, whether it stands in a block of code that can be trusted.
pub fn code_lines(text: &str) -> Vec<bool> {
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
/// The lines where a heading is an example: a block of code holds them that is closed later, at whatever depth it stands. Below a line in it that could have
/// opened another one they're no example any more, and a block that never closes holds none: a missing mark must not hide a timeline.
fn examples(all: &[&str]) -> Vec<bool> {
    let mut out = vec![false; all.len()];
    let mut open: Option<(usize, Marks, Option<usize>)> = None;
    for (i, line) in all.iter().enumerate() {
        let Some(now) = marks(line) else { continue };
        match &mut open {
            None => open = Some((i, now, None)),
            Some((_, first, _)) if now.mark != first.mark || now.run < first.run => {}
            Some((_, _, doubt)) if !now.is_bare => *doubt = doubt.or(Some(i)),
            Some((from, _, doubt)) => {
                out[*from..=doubt.unwrap_or(i)].fill(true);
                open = None;
            }
        }
    }
    out
}

/// Where the timeline begins and ends, in lines. With `is_mark` its first line is the mark above it, otherwise its heading.
pub struct Dated {
    pub lines: Range<usize>,
    pub is_mark: bool,
}
/// The one rule for what a page's timeline is, the same as in `src/core/timeline-lines.ts`, which says why. Both run
/// `test/fixtures/timeline-lines/pages.json`.
pub fn dated(body: &str) -> Option<Dated> {
    let (all, code) = (body.split('\n').collect::<Vec<_>>(), code_lines(body));
    let first = all.iter().position(|l| !trim(l).is_empty())?;
    let is_mark = |i: &usize| {
        let next = || all[i + 1..].iter().find(|l| !trim(l).is_empty());
        let is_rule = || trim(all[*i]) == "---" && *i > first && next().is_some_and(|l| timeline_heading(l) == Some(""));
        !code[*i] && (is_timeline_mark(all[*i]) || is_rule())
    };
    if let Some(from) = (first..all.len()).find(is_mark) {
        return Some(Dated { lines: from..all.len(), is_mark: true });
    }
    // A heading alone is enough if there is nothing below it but dated lines.
    let example = examples(&all);
    let end = |from: usize| {
        let mut has_dated = false;
        for (i, line) in all.iter().enumerate().skip(from + 1) {
            let bare = trim(line);
            if bare.strip_prefix("##").is_some_and(|r| r.starts_with(space)) {
                return has_dated.then_some(i);
            }
            let is_further = || has_dated && line.chars().take_while(|c| space(*c)).count() >= 2;
            if is_dated(line) {
                has_dated = true;
            } else if !bare.is_empty() && !is_further() {
                return None;
            }
        }
        has_dated.then_some(all.len())
    };
    let heading = |from: usize| (!example[from] && timeline_heading(all[from]).is_some()).then(|| end(from)).flatten().map(|to| from..to);
    (first + 1..all.len()).find_map(heading).map(|lines| Dated { lines, is_mark: false })
}
/// Where the line starts that marks the timeline.
pub fn timeline_mark(body: &str) -> Option<usize> {
    let found = dated(body).filter(|d| d.is_mark)?;
    lines(body).nth(found.lines.start).map(|l| l.0)
}

/// What a page says, and its timeline.
pub fn halves(body: &str) -> (String, String) {
    let Some(Dated { lines: Range { start, end }, is_mark }) = dated(body) else {
        return (trim(body).into(), String::new());
    };
    let all: Vec<&str> = body.split('\n').collect();
    let truth = [&all[..start], &all[end..]].concat().join("\n");
    (trim(&truth).into(), trim(&all[start + usize::from(is_mark)..end].join("\n")).into())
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

#[cfg(test)]
mod tests {
    use super::{halves, timeline_mark};

    #[test]
    fn the_pages_of_both_engines() {
        let all: serde_json::Value = serde_json::from_str(include_str!("../../../../../test/fixtures/timeline-lines/pages.json")).unwrap();
        for case in all.as_array().unwrap() {
            let text = |key: &str| case[key].as_str().unwrap();
            assert_eq!(halves(text("page")), (text("truth").into(), text("timeline").into()), "{}", text("name"));
            let windows = |key: &str| text(key).replace('\n', "\r\n");
            assert_eq!(halves(&windows("page")), (windows("truth"), windows("timeline")), "{} with \\r\\n", text("name"));
        }
    }

    #[test]
    fn the_mark_is_found_where_its_line_starts() {
        assert_eq!(timeline_mark("Ä\n\n---\n\n## Timeline\n"), Some(4));
        assert_eq!(timeline_mark("Ä\n\n## Timeline\n- 2026-08-01: x\n"), None);
    }
}
