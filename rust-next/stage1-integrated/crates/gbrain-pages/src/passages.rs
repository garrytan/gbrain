//! Cuts a text into passages of about 300 words that search looks through, each beginning with the end of the one before.
//!
//! It cuts where today's GBrain cuts, so that a brain that moves over needs few new embeddings.

use crate::text::{space, trim};
use gbrain_records::rows::Chunk;

/// Words in one passage. A bit more is allowed, to keep a paragraph whole.
const WORDS: usize = 300;
const MOST: usize = 450;
/// How many words of the passage before are repeated.
const AGAIN: usize = 50;
/// A passage of plain letters can have so many. Any other character counts as three, because models take more tokens for it.
const LONGEST: usize = 6000;

/// Where to cut, from the best place to the worst.
const CUTS: [&[&str]; 4] = [
    &["\n\n"],
    &["\n"],
    &[". ", "! ", "? ", ".\n", "!\n", "?\n", "。", "！", "？"],
    &["; ", ": ", ", ", "；", "：", "，", "、"],
];

fn is_cjk(c: char) -> bool {
    matches!(c, '\u{4e00}'..='\u{9fff}' | '\u{3040}'..='\u{30ff}' | '\u{ac00}'..='\u{d7a3}')
}
/// Chinese and Japanese have no spaces, so there each character counts as a word.
#[derive(Clone, Copy, Default)]
struct Count {
    letters: usize,
    cjk: usize,
    runs: usize,
    starts: bool,
    ends: bool,
}
impl Count {
    fn of(text: &str) -> Self {
        let mut n = Self {
            starts: text.chars().next().is_some_and(|c| !space(c)),
            ..Self::default()
        };
        for c in text.chars() {
            if space(c) {
                n.ends = false;
                continue;
            }
            n.letters += c.len_utf16();
            n.cjk += usize::from(is_cjk(c));
            n.runs += usize::from(!n.ends);
            n.ends = true;
        }
        n
    }
    fn and(self, next: Self) -> Self {
        Self {
            letters: self.letters + next.letters,
            cjk: self.cjk + next.cjk,
            runs: self.runs + next.runs - usize::from(self.ends && next.starts),
            ..Self {
                starts: self.starts,
                ends: next.ends,
                ..next
            }
        }
    }
    fn is_cjk(self) -> bool {
        self.letters > 0 && self.cjk * 10 >= self.letters * 3
    }
    fn words(self) -> usize {
        if self.is_cjk() {
            self.letters
        } else {
            self.runs
        }
    }
}
fn words(text: &str) -> usize {
    Count::of(text).words()
}

pub fn of_both(truth: &str, timeline: &str) -> Vec<Chunk> {
    [of(truth, "compiled_truth"), of(timeline, "timeline")].concat()
}
pub fn of(text: &str, half: &str) -> Vec<Chunk> {
    let text = trim(text);
    let mut whole = Vec::new();
    if words(text) <= WORDS {
        whole.push(text.to_string());
    } else {
        let mut pieces = Vec::new();
        split(text, 0, &mut pieces);
        let mut before = String::new();
        for run in together(&pieces) {
            whole.push(format!("{}{run}", ending(&before)));
            before = run;
        }
    }
    let mut out = Vec::new();
    for text in &whole {
        short(trim(text), &mut out);
    }
    out.into_iter()
        .filter(|t| !t.is_empty())
        .map(|t| Chunk {
            text: t.into(),
            source: half.into(),
            ..Chunk::default()
        })
        .collect()
}

fn split<'a>(text: &'a str, level: usize, out: &mut Vec<&'a str>) {
    let Some(cuts) = CUTS.get(level) else {
        return by_words(text, out);
    };
    let (mut parts, mut rest) = (Vec::new(), text);
    while !rest.is_empty() {
        let next = cuts
            .iter()
            .filter_map(|c| rest.find(c).map(|at| (at, c.len())))
            .min_by_key(|(at, _)| *at);
        let (part, more) = rest.split_at(next.map_or(rest.len(), |(at, n)| at + n));
        if !trim(part).is_empty() {
            parts.push(part);
        }
        rest = more;
    }
    if parts.len() <= 1 {
        return split(text, level + 1, out);
    }
    for p in parts {
        if words(p) > WORDS {
            split(p, level + 1, out);
        } else {
            out.push(p);
        }
    }
}
fn by_words<'a>(text: &'a str, out: &mut Vec<&'a str>) {
    // Where each word begins. What is before the first is left out.
    let mut starts = Vec::new();
    let mut before = true;
    for (at, c) in text.char_indices() {
        if before && !space(c) {
            starts.push(at);
        }
        before = space(c);
    }
    let units = |from: usize| text[from..].chars().map(char::len_utf16).sum::<usize>();
    if starts.len() == 1 && units(starts[0]) > WORDS {
        // One word without an end, such as a paragraph in Chinese.
        let (mut from, mut n) = (0, 0);
        for (at, c) in text.char_indices() {
            if n + c.len_utf16() > WORDS {
                out.push(&text[from..at]);
                (from, n) = (at, 0);
            }
            n += c.len_utf16();
        }
        out.push(&text[from..]);
        return;
    }
    for some in 0..starts.len().div_ceil(WORDS) {
        let to = starts
            .get((some + 1) * WORDS)
            .copied()
            .unwrap_or(text.len());
        out.push(&text[starts[some * WORDS]..to]);
    }
}
fn together(pieces: &[&str]) -> Vec<String> {
    let mut out: Vec<(String, Count)> = Vec::new();
    for p in pieces {
        let n = Count::of(p);
        match out.last_mut() {
            Some((text, had)) if had.and(n).words() <= MOST => {
                *text += p;
                *had = had.and(n);
            }
            _ => out.push(((*p).into(), n)),
        }
    }
    out.into_iter().map(|o| o.0).collect()
}
/// Its last words, from the beginning of a sentence if there is one early enough.
fn ending(text: &str) -> &str {
    let cjk = Count::of(text).is_cjk();
    if words(text) <= AGAIN {
        return "";
    }
    let (mut n, mut from, mut in_word) = (0, text.len(), false);
    for (at, c) in text.char_indices().rev() {
        let letter = !space(c);
        if cjk {
            n += if letter { c.len_utf16() } else { 0 };
            from = at;
            if n >= AGAIN {
                break;
            }
        } else {
            if !letter && in_word {
                n += 1;
                if n == AGAIN {
                    break;
                }
            }
            if letter {
                from = at;
            }
            in_word = letter;
        }
    }
    let last = &text[from..];
    let end = last.char_indices().find_map(|(at, c)| {
        let rest = &last[at + c.len_utf8()..];
        let next = rest.trim_start_matches(space);
        let stops = matches!(c, '.' | '!' | '?') && next.len() < rest.len()
            || cjk && matches!(c, '。' | '！' | '？');
        stops.then_some((at, next))
    });
    match end {
        Some((at, next)) if at * 2 < last.len() && !next.is_empty() => next,
        _ => last,
    }
}

fn size(c: char) -> usize {
    if c.is_ascii() { 1 } else { 3 }
}
/// Cuts what is too long for a model wherever that is, and repeats a tenth.
fn short<'a>(text: &'a str, out: &mut Vec<&'a str>) {
    let mut rest = text;
    loop {
        let (mut n, mut again, mut end) = (0, rest.len(), None);
        for (at, c) in rest.char_indices() {
            if n + size(c) > LONGEST {
                end = Some(at);
                break;
            }
            if n < LONGEST - LONGEST / 12 {
                again = at;
            }
            n += size(c);
        }
        let Some(end) = end else {
            out.push(trim(rest));
            return;
        };
        out.push(trim(&rest[..end]));
        rest = &rest[again..];
    }
}
