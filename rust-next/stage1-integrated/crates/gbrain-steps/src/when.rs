//! Reads the times in a question: "last year", "in March 2025", "two weeks ago". Each resolves against the day the request gives.
//!
//! A phrase counts only if it names a time. "How long" and "how many days" ask for a length, and words in quotes are names.

use crate::day::{Day, Span};

/// A word of the question, in lower case, with where it stands.
#[derive(Clone, Debug)]
pub struct Word {
    pub text: String,
    pub from: usize,
    pub to: usize,
    /// Written with a capital, or not a Latin letter at all.
    pub name: bool,
    pub quoted: bool,
    /// As written.
    said: String,
}

impl Word {
    pub fn said(&self) -> &str {
        &self.said
    }
}

/// Splits a question. Keeps `-`, `/`, `.` and `&` inside a word, and makes `'s` a word of its own.
pub fn words(text: &str) -> Vec<Word> {
    let mut out: Vec<Word> = Vec::new();
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let end = |i: usize| chars.get(i).map_or(text.len(), |(at, _)| *at);
    let mut quoted = None;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i].1;
        let close = match c {
            '"' => Some('"'),
            '“' => Some('”'),
            '‘' => Some('’'),
            // An apostrophe is a quote only before a word and after one.
            '\'' if i == 0 || chars[i - 1].1.is_whitespace() => Some('\''),
            _ => None,
        };
        let ends = |i: usize| !matches!(chars[i].1, '\'' | '’') || chars.get(i + 1).is_none_or(|(_, c)| !c.is_alphanumeric());
        if quoted == Some(c) && ends(i) {
            quoted = None;
            i += 1;
            continue;
        }
        if quoted.is_none() && close.is_some_and(|close| (i + 1..chars.len()).any(|k| chars[k].1 == close && ends(k))) {
            quoted = close;
            i += 1;
            continue;
        }
        let possessive = matches!(c, '\'' | '’') && i > 0 && chars[i - 1].1.is_alphanumeric();
        if possessive {
            let s = chars.get(i + 1).is_some_and(|(_, c)| matches!(c, 's' | 'S')) && chars.get(i + 2).is_none_or(|(_, c)| !c.is_alphanumeric());
            let bare = chars[i - 1].1 == 's' && chars.get(i + 1).is_none_or(|(_, c)| c.is_whitespace());
            if s || bare {
                let to = if s { i + 2 } else { i + 1 };
                out.push(Word { text: "'s".into(), from: chars[i].0, to: end(to), name: false, quoted: quoted.is_some(), said: "'s".into() });
                i = to;
                continue;
            }
        }
        if !c.is_alphanumeric() {
            i += 1;
            continue;
        }
        let start = i;
        while i < chars.len() {
            let c = chars[i].1;
            let next = chars.get(i + 1).is_some_and(|(_, c)| c.is_alphanumeric());
            let inside = matches!(c, '-' | '/' | '.' | '&' | '\u{301}'..='\u{36f}') && (next || !c.is_ascii());
            // `don't` and `O'Example` stay whole, `Alice's` doesn't.
            let letters = chars[i + 1..].iter().take_while(|(_, c)| c.is_alphanumeric()).count();
            let apostrophe = matches!(c, '\'' | '’') && next && !(letters == 1 && matches!(chars[i + 1].1, 's' | 'S'));
            if !(c.is_alphanumeric() || inside || apostrophe) {
                break;
            }
            i += 1;
        }
        let said = &text[chars[start].0..end(i)];
        let name = !c.is_lowercase() && !c.is_numeric();
        out.push(Word {
            text: said.to_lowercase().replace('’', "'"),
            from: chars[start].0,
            to: end(i),
            name,
            quoted: quoted.is_some(),
            said: said.to_owned(),
        });
    }
    out
}

/// A time that the question names, and which of its words said so.
#[derive(Clone, Debug, PartialEq)]
pub struct Time {
    pub first: usize,
    pub last: usize,
    pub span: Span,
}

/// How far back "just" and "recently" reach.
const JUST: i32 = 90;

/// Every time in the question. Overlapping readings keep the longest.
pub fn times(words: &[Word], today: Day) -> Vec<Time> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < words.len() {
        match read(words, i, today).filter(|(n, _)| words[i..i + n].iter().all(|w| !w.quoted)) {
            Some((n, span)) => {
                out.push(Time { first: i, last: i + n - 1, span });
                i += n;
            }
            None => i += 1,
        }
    }
    // "in March and April" and "from May 3 to May 9" are one time.
    let mut joined: Vec<Time> = Vec::new();
    for time in out {
        if let Some(before) = joined.last_mut()
            && time.first == before.last + 2
            && matches!(words[before.last + 1].text.as_str(), "and" | "or" | "to" | "through" | "until" | "till")
            && let (Some(a), Some(b), Some(c), Some(d)) = (before.span.from, before.span.to, time.span.from, time.span.to)
        {
            let to = if words[before.last + 1].text == "to" && d < a { b } else { b.max(d) };
            *before = Time { first: before.first, last: time.last, span: Span::of(a.min(c), to) };
            continue;
        }
        joined.push(time);
    }
    joined
}

/// The question asks how long something took, so a date in it is an end point and not where to look.
pub fn asks_length(words: &[Word]) -> bool {
    words.windows(2).any(|w| w[0].text == "how" && w[1].text == "long")
        || words.windows(4).any(|w| {
            w[0].text == "how"
                && matches!(w[1].text.as_str(), "many" | "much")
                && matches!(w[2].text.trim_end_matches('s'), "day" | "week" | "month" | "year" | "time")
                && matches!(
                    w[3].text.as_str(),
                    "ago"
                        | "passed"
                        | "elapsed"
                        | "before"
                        | "after"
                        | "since"
                        | "between"
                        | "until"
                        | "had"
                        | "have"
                        | "has"
                        | "were"
                        | "was"
                        | "is"
                        | "are"
                )
        })
}

fn month(word: &str) -> Option<u32> {
    const MONTHS: [&str; 12] =
        ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
    if word == "sept" {
        return Some(9);
    }
    MONTHS.iter().position(|m| *m == word || (word.len() == 3 && m.starts_with(word))).map(|i| i as u32 + 1)
}

fn weekday(word: &str) -> Option<i32> {
    ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].iter().position(|d| *d == word).map(|i| i as i32)
}

fn year(word: &str) -> Option<i32> {
    word.parse().ok().filter(|y| (1900..=2199).contains(y) && word.len() == 4)
}

fn day_number(word: &str) -> Option<u32> {
    let digits = ["st", "nd", "rd", "th"].iter().find_map(|end| word.strip_suffix(end)).unwrap_or(word);
    digits.parse().ok().filter(|d| (1..=31).contains(d) && digits.len() <= 2)
}

fn number(word: &str) -> Option<i32> {
    const NUMBERS: [&str; 12] = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
    match word {
        "a" | "an" => Some(1),
        "couple" => Some(2),
        "few" | "several" => Some(3),
        _ => NUMBERS.iter().position(|n| *n == word).map(|i| i as i32 + 1).or_else(|| word.parse().ok().filter(|n| (1..1000).contains(n))),
    }
}

/// The latest year in which this month isn't after today.
fn year_of(month: u32, today: Day) -> i32 {
    let (y, m, _) = today.ymd();
    if month <= m { y } else { y - 1 }
}

/// Reads a time that starts at word `i`: how many words it takes, and what it means.
fn read(words: &[Word], i: usize, today: Day) -> Option<(usize, Span)> {
    let at = |n: usize| words.get(i + n).map_or("", |w| w.text.as_str());
    match at(0) {
        "before" | "until" | "till" | "by" => {
            let (n, span) = plain(words, i + 1, today)?;
            let to = if at(0) == "before" { span.from?.plus(-1) } else { span.to? };
            return Some((n + 1, Span { from: None, to: Some(to) }));
        }
        "after" | "since" => {
            let (n, span) = plain(words, i + 1, today)?;
            let from = if at(0) == "after" { span.to?.plus(1) } else { span.from? };
            return Some((n + 1, Span { from: Some(from), to: None }));
        }
        "between" | "from" => {
            let (n, a) = plain(words, i + 1, today)?;
            if matches!(at(n + 1), "and" | "to" | "through" | "until") {
                let (m, b) = plain(words, i + n + 2, today)?;
                // In "between March and June 2025" the year belongs to both, and "between November and January 2026" starts in the year before.
                let (mut from, to) = (a.from?, b.to?);
                let given = |from: usize, n: usize| (from..from + n).any(|k| year(at(k)).is_some());
                if month(at(1)).is_some() && !given(1, n) && given(n + 2, m) {
                    let (_, month, day) = from.ymd();
                    from = Day::new(to.ymd().0, month, day)?;
                }
                if from > to {
                    let (y, month, day) = from.ymd();
                    from = Day::new(y - 1, month, day)?;
                }
                return Some((n + m + 2, Span::of(from, to)));
            }
            return None;
        }
        "just" | "recently" | "lately" => return Some((1, Span::of(today.plus(-JUST), today))),
        _ => {}
    }
    plain(words, i, today)
}

fn plain(words: &[Word], i: usize, today: Day) -> Option<(usize, Span)> {
    let at = |n: usize| words.get(i + n).map_or("", |w| w.text.as_str());
    let (y, m, d) = today.ymd();
    let one = |day: Day| Span::of(day, day);
    // 2025-03-04, 2025/3/4
    let mut parts = at(0).split(['-', '/']);
    if let (Some(a), Some(b), Some(c), None) = (parts.next(), parts.next(), parts.next(), parts.next())
        && let (Some(y), Ok(m), Ok(d)) = (year(a), b.parse(), c.parse())
    {
        return Day::new(y, m, d).map(|day| (1, one(day)));
    }
    // 2025-03
    if let Some((a, b)) = at(0).split_once('-')
        && let (Some(y), Ok(m)) = (year(a), b.parse::<u32>())
        && b.len() == 2
    {
        return Span::month(y, m).map(|span| (1, span));
    }
    match at(0) {
        "today" | "tonight" => return Some((1, one(today))),
        "yesterday" => return Some((1, one(today.plus(-1)))),
        "tomorrow" => return Some((1, one(today.plus(1)))),
        "in" | "during" | "throughout" | "on" | "around" | "of" => {
            if let Some(y) = year(at(1)) {
                return Span::year(y).map(|span| (2, span));
            }
            // "in May" is a month; "may" alone is a verb.
            if let Some(month) = month(at(1)) {
                let (n, span) = with_month(words, i + 1, month, today)?;
                return Some((n + 1, span));
            }
            if at(0) == "of" {
                return None;
            }
            // "in the spring" is the last one that ended.
            if at(1) == "the"
                && let Some(span) = season(at(2), -1, today)
            {
                return Some((3, span));
            }
            let (n, span) = plain(words, i + 1, today)?;
            return Some((n + 1, span));
        }
        "early" | "mid" | "late" => {
            let month = month(at(1))?;
            let (n, span) = with_month(words, i + 1, month, today)?;
            return Some((n + 1, span));
        }
        _ => {}
    }
    if at(0).len() == 2 && at(0).starts_with('q') {
        let quarter: u32 = at(0)[1..].parse().ok().filter(|q| (1..=4).contains(q))?;
        let skip = usize::from(at(1) == "of");
        let y = year(at(1 + skip))?;
        return Some((2 + skip, Span::of(Day::new(y, quarter * 3 - 2, 1)?, Span::month(y, quarter * 3)?.to?)));
    }
    let bare = words.get(i).is_some_and(|w| w.name) && at(0) != "may";
    if let Some(month) = month(at(0)).filter(|_| bare || year(at(1)).is_some() || day_number(at(1)).is_some()) {
        return with_month(words, i, month, today);
    }
    // 4 March 2025, the 4th of March
    let the = usize::from(at(0) == "the");
    if let Some(day) = day_number(at(the)) {
        let of = usize::from(at(the + 1) == "of");
        if let Some(month) = month(at(the + 1 + of)) {
            let n = the + 2 + of;
            let y = year(at(n));
            return Day::new(y.unwrap_or_else(|| year_of(month, today)), month, day).map(|day| (n + usize::from(y.is_some()), one(day)));
        }
    }
    // last year, the past week, this summer, last Tuesday
    let (lead, lead_words) = match (at(0), at(1)) {
        ("the" | "this", "past") => (if at(0) == "the" { "rolling" } else { "last" }, 2),
        ("the", "last") => ("rolling", 2),
        ("last" | "this" | "next", _) => (at(0), 1),
        ("past", _) => ("rolling", 1),
        _ => ("", 0),
    };
    if lead_words > 0 {
        let step = match lead {
            "next" => 1,
            "this" => 0,
            _ => -1,
        };
        let unit = at(lead_words);
        // "the last three months"
        if let Some(n) = number(unit).filter(|_| lead != "this") {
            let days = unit_days(at(lead_words + 1))?;
            let (from, to) = if lead == "next" { (today, today.plus(n * days)) } else { (today.plus(-n * days), today) };
            return Some((lead_words + 2, Span::of(from, to)));
        }
        let n = lead_words + 1;
        if lead == "rolling"
            && let Some(days) = unit_days(unit)
        {
            return Some((n, Span::of(today.plus(-days), today)));
        }
        let monday = today.plus(-today.weekday());
        let span = match unit {
            "week" => Span::of(monday.plus(7 * step), monday.plus(7 * step + 6)),
            "weekend" => {
                let saturday = monday.plus(5 + 7 * step);
                Span::of(saturday, saturday.plus(1))
            }
            "month" => {
                let months = y * 12 + m as i32 - 1 + step;
                Span::month(months.div_euclid(12), months.rem_euclid(12) as u32 + 1)?
            }
            "year" => Span::year(y + step)?,
            "night" if lead == "last" => one(today.plus(-1)),
            "morning" | "afternoon" | "evening" if lead == "this" => one(today),
            "spring" | "summer" | "fall" | "autumn" | "winter" => season(unit, step, today)?,
            _ => {
                if let Some(month) = month(unit) {
                    let known = year(at(n));
                    let y = known.unwrap_or(if step == 0 { y } else { year_of(month, today) + i32::from(step == 1) });
                    return Some((n + usize::from(known.is_some()), Span::month(y, month)?));
                }
                let target = weekday(unit)?;
                let back = (today.weekday() - target).rem_euclid(7);
                one(match step {
                    1 => today.plus(7 - back),
                    0 => today.plus(-back),
                    _ => today.plus(if back == 0 { -7 } else { -back }),
                })
            }
        };
        return Some((n, span));
    }
    if let Some(target) = weekday(at(0)) {
        return Some((1, one(today.plus(-(today.weekday() - target).rem_euclid(7)))));
    }
    // two weeks ago, a couple of months ago
    let lead = usize::from(at(0) == "a" && matches!(at(1), "few" | "couple"));
    let count = at(lead);
    let n = number(count)?;
    let of = usize::from(at(lead + 1) == "of");
    let unit = at(lead + 1 + of);
    if at(lead + 2 + of) != "ago" {
        return None;
    }
    let loose = i32::from(matches!(count, "few" | "couple" | "several"));
    let around = |day: Day, days: i32| Span::of(day.plus(-days), day.plus(days));
    let span = match unit.trim_end_matches('s') {
        "day" => around(today.plus(-n), 1 + loose),
        "week" => around(today.plus(-7 * n), 3),
        "month" => {
            let months = y * 12 + m as i32 - 1 - n;
            around(Day::new(months.div_euclid(12), months.rem_euclid(12) as u32 + 1, d.min(28))?, 15)
        }
        "year" => Span::year(y - n)?,
        _ => return None,
    };
    Some((lead + 3 + of, span))
}

fn unit_days(unit: &str) -> Option<i32> {
    Some(match unit.trim_end_matches('s') {
        "day" => 1,
        "week" => 7,
        "month" => 30,
        "year" => 365,
        _ => return None,
    })
}

/// Reads on from a month: a day, a year, both or neither.
fn with_month(words: &[Word], i: usize, month: u32, today: Day) -> Option<(usize, Span)> {
    let at = |n: usize| words.get(i + n).map_or("", |w| w.text.as_str());
    if let Some(day) = day_number(at(1)) {
        let y = year(at(2));
        let day = Day::new(y.unwrap_or_else(|| year_of(month, today)), month, day)?;
        return Some((2 + usize::from(y.is_some()), Span::of(day, day)));
    }
    let y = year(at(1));
    Some((1 + usize::from(y.is_some()), Span::month(y.unwrap_or_else(|| year_of(month, today)), month)?))
}

/// A whole season. "Last" is the latest one that has ended. Winter belongs to the year it starts in.
fn season(name: &str, step: i32, today: Day) -> Option<Span> {
    let (y, ..) = today.ymd();
    let span = |year: i32| {
        let (start, end) = match name {
            "spring" => (3, 5),
            "summer" => (6, 8),
            "fall" | "autumn" => (9, 11),
            "winter" => (12, 2),
            _ => return None,
        };
        Some(Span::of(Day::new(year, start, 1)?, Span::month(if end < start { year + 1 } else { year }, end)?.to?))
    };
    let fits = |s: &Span| match step {
        1 => s.from > Some(today),
        0 => s.from <= Some(today) && Some(today) <= s.to,
        _ => s.to < Some(today),
    };
    let ended = |s: &Span| s.to < Some(today);
    let years = [y - 2, y - 1, y, y + 1];
    let mut spans: Vec<Span> = years.iter().filter_map(|y| span(*y)).collect();
    if step == 1 {
        return spans.into_iter().find(fits);
    }
    spans.reverse();
    spans.iter().find(|s| fits(s)).or_else(|| spans.iter().find(|s| ended(s))).copied()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spans(text: &str) -> Vec<String> {
        times(&words(text), Day::new(2026, 12, 22).unwrap()).iter().map(|t| t.span.to_string()).collect()
    }

    #[test]
    fn each_time_in_a_question_is_read_on_its_own() {
        assert_eq!(
            spans("Who's the founder I met in Seoul last year working on something similar to that robotics company we just funded?"),
            ["2025-01-01 to 2025-12-31", "2026-09-23 to 2026-12-22"]
        );
        assert_eq!(spans("who did I meet between November and January 2026"), ["2025-11-01 to 2026-01-31"]);
        assert_eq!(spans("what did we decide before March 2025?"), ["2025-02-28 or earlier"]);
        assert_eq!(spans("the June deadline since 2024-05-01"), ["2026-06-01 to 2026-06-30", "2024-05-01 or later"]);
        assert_eq!(spans("the last three months"), ["2026-09-23 to 2026-12-22"]);
        assert_eq!(spans("what may happen in may"), ["2026-05-01 to 2026-05-31"]);
        assert_eq!(spans("who joined between March and June 2025"), ["2025-03-01 to 2025-06-30"]);
        assert_eq!(spans("what did we ship in the spring"), ["2026-03-01 to 2026-05-31"]);
        assert_eq!(spans("in the office this week"), ["2026-12-21 to 2026-12-27"]);
        for quoted in ["notes on \"last year\" the film", "the song 'last year'", "Alice's 'it's last year' song"] {
            assert_eq!(spans(quoted), Vec::<String>::new());
        }
        assert_eq!(spans("a few people in two rooms"), Vec::<String>::new());
    }

    #[test]
    fn words_keep_names_whole() {
        let said = |t: &str| words(t).into_iter().map(|w| w.text).collect::<Vec<_>>();
        assert_eq!(
            said("Who's Alice O’Example's boss at acme-example.io?"),
            ["who", "'s", "alice", "o'example", "'s", "boss", "at", "acme-example.io"]
        );
        assert_eq!(said("the founders' notes don't"), ["the", "founders", "'s", "notes", "don't"]);
    }
}
