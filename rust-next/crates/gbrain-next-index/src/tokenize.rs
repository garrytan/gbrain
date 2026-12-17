//! Multilingual Unicode NFC tokenizer with ASCII fast path, CJK unigrams & bigrams
//! (exact parity with `src/core/cjk.ts` and `src/core/search/query-cache.ts:112-129`),
//! Korean particle stripping, and rare-identifier preservation.

use std::borrow::Cow;
use std::collections::HashMap;
use std::collections::HashSet;

use unicode_normalization::UnicodeNormalization;

/// Maximum UTF-8 byte length of any emitted lexical token.
pub const MAX_TOKEN_BYTES: usize = 128;
/// CJK character density threshold matching `src/core/cjk.ts`.
pub const CJK_DENSITY_THRESHOLD: f64 = 0.30;
/// Bigram-Dice threshold matching `src/core/search/query-cache.ts:112`.
pub const CACHE_TEXT_GUARD_DICE_THRESHOLD: f64 = 0.50;
const KO_PARTICLES: &str = "에서는 에게서 으로는 으로서 에서 에게 한테 까지 부터 보다 처럼 마다 조차 라도 이나 으로 로서 은 는 이 가 을 를 에 의 로 와 과 도 만";

/// Returns true iff `c` is in the BMP CJK ranges from `src/core/cjk.ts`.
#[inline]
pub const fn is_cjk_char(c: char) -> bool {
    matches!(c, '\u{4E00}'..='\u{9FFF}' | '\u{3040}'..='\u{309F}' | '\u{30A0}'..='\u{30FF}' | '\u{AC00}'..='\u{D7AF}')
}

/// Returns true iff `s` contains any BMP CJK character (`src/core/cjk.ts:hasCJK`).
pub fn has_cjk(s: &str) -> bool {
    s.chars().any(is_cjk_char)
}
fn cjk_stats(s: &str) -> (usize, usize, usize) {
    let (mut non_ws, mut cjk, mut runs, mut in_run) = (0, 0, 0, false);
    for c in s.chars() {
        if c.is_whitespace() {
            in_run = false;
        } else {
            non_ws += 1;
            cjk += usize::from(is_cjk_char(c));
            if !in_run {
                runs += 1;
                in_run = true;
            }
        }
    }
    (non_ws, cjk, runs)
}

/// Returns true iff CJK characters make up at least 30% of non-whitespace characters.
pub fn is_cjk_dominant(s: &str) -> bool {
    let (n, c, _) = cjk_stats(s);
    n > 0 && (c as f64 / n as f64) >= CJK_DENSITY_THRESHOLD
}

/// CJK-aware word count matching `src/core/cjk.ts:countCJKAwareWords`.
pub fn count_cjk_aware_words(s: &str) -> usize {
    let (n, c, runs) = cjk_stats(s);
    if n > 0 && (c as f64 / n as f64) >= CJK_DENSITY_THRESHOLD {
        n
    } else {
        runs
    }
}

/// Strips a trailing Korean postposition when the remaining stem has `>= 2` characters.
pub fn strip_korean_particle(term: &str) -> &str {
    let n = term.chars().count();
    KO_PARTICLES
        .split(' ')
        .find_map(|p| {
            term.strip_suffix(p)
                .filter(|_| n.saturating_sub(p.chars().count()) >= 2)
        })
        .unwrap_or(term)
}

/// Normalizes text for the cache bigram-Dice guard (NFKC, lowercase, collapsed whitespace).
pub fn normalize_guard_text(s: &str) -> String {
    let (mut out, mut ws) = (String::with_capacity(s.len()), true);
    for c in s.nfkc() {
        if c.is_whitespace() {
            if !ws {
                out.push(' ');
                ws = true;
            }
        } else {
            out.extend(c.to_lowercase());
            ws = false;
        }
    }
    out.trim_end().to_owned()
}

/// Code-point character-bigram multiset skipping space-spanning bigrams.
pub fn char_bigrams(normalized: &str) -> HashMap<String, usize> {
    let chs: Vec<char> = normalized.chars().collect();
    chs.windows(2)
        .filter(|w| w[0] != ' ' && w[1] != ' ')
        .fold(HashMap::new(), |mut g, w| {
            *g.entry(w.iter().collect()).or_insert(0) += 1;
            g
        })
}

/// Sørensen–Dice coefficient over character-bigram multisets (`0.0..=1.0`).
pub fn bigram_dice(a: &str, b: &str) -> f64 {
    let (na, nb) = (normalize_guard_text(a), normalize_guard_text(b));
    if na == nb {
        return 1.0;
    }
    let (ga, gb) = (char_bigrams(&na), char_bigrams(&nb));
    let (sa, sb): (usize, usize) = (ga.values().sum(), gb.values().sum());
    if sa == 0 || sb == 0 {
        return 0.0;
    }
    let inter: usize = ga
        .iter()
        .filter_map(|(g, &n)| gb.get(g).map(|&m| n.min(m)))
        .sum();
    (2.0 * inter as f64) / (sa + sb) as f64
}

/// Normalizes text to Unicode NFC with an allocation-free ASCII fast path.
#[inline]
pub fn normalize_nfc(s: &str) -> Cow<'_, str> {
    if s.is_ascii() {
        Cow::Borrowed(s)
    } else {
        Cow::Owned(s.nfc().collect())
    }
}
fn to_lower(s: &str) -> String {
    if s.is_ascii() {
        s.to_ascii_lowercase()
    } else {
        s.to_lowercase()
    }
}
pub(crate) fn is_sep(c: char) -> bool {
    matches!(c, '_' | '-' | '/' | '.' | ':')
}
fn push_cap(out: &mut Vec<String>, mut tok: String) {
    if tok.len() > MAX_TOKEN_BYTES {
        tok.truncate(tok.floor_char_boundary(MAX_TOKEN_BYTES));
    }
    if !tok.is_empty() {
        out.push(tok);
    }
}
fn emit_cjk(run: &mut Vec<char>, is_query: bool, out: &mut Vec<String>) {
    if run.is_empty() {
        return;
    }
    if is_query && run.len() > 2 && run.iter().all(|&c| matches!(c, '\u{AC00}'..='\u{D7AF}')) {
        let s: String = run.iter().collect();
        let st = strip_korean_particle(&s);
        if st.len() < s.len() {
            *run = st.chars().collect();
        }
    }
    out.extend(run.iter().map(char::to_string));
    out.extend(run.windows(2).map(|w| w.iter().collect()));
    run.clear();
}
fn split_camel(seg: &str, out: &mut Vec<String>) {
    let chs: Vec<char> = seg.chars().collect();
    let (mut start, mut split) = (0_usize, false);
    for i in 1..chs.len() {
        let (p, c) = (chs[i - 1], chs[i]);
        let next_low = chs.get(i + 1).is_some_and(|n| n.is_lowercase());
        if (p.is_lowercase() && c.is_uppercase())
            || (p.is_uppercase() && c.is_uppercase() && next_low)
        {
            split = true;
            push_cap(out, to_lower(&chs[start..i].iter().collect::<String>()));
            start = i;
        }
    }
    if split && start < chs.len() {
        push_cap(out, to_lower(&chs[start..].iter().collect::<String>()));
    }
}
fn emit_span(span: &str, split_camel_parts: bool, out: &mut Vec<String>) {
    let trimmed = span.trim_matches(|c: char| !c.is_alphanumeric());
    if trimmed.is_empty() {
        return;
    }
    let (whole, mut buf) = (to_lower(trimmed), Vec::with_capacity(8));
    push_cap(&mut buf, whole.clone());
    if let Some((_, base)) = whole.rsplit_once('/')
        && !base.is_empty()
        && base != whole
        && base.contains('.')
    {
        push_cap(&mut buf, base.to_owned());
    }
    for seg in trimmed.split(is_sep).filter(|s| !s.is_empty()) {
        let sl = to_lower(seg);
        if sl != whole {
            push_cap(&mut buf, sl);
        }
        if split_camel_parts {
            split_camel(seg, &mut buf);
        }
    }
    let mut seen = HashSet::with_capacity(buf.len());
    for t in buf {
        if seen.insert(t.clone()) {
            out.push(t);
        }
    }
}
fn tokenize_internal(text: &str, is_query: bool, split_camel_parts: bool) -> Vec<String> {
    let norm = normalize_nfc(text);
    let (mut out, mut cjk, mut span) = (Vec::with_capacity(32), Vec::new(), None::<usize>);
    for (i, ch) in norm.char_indices() {
        if is_cjk_char(ch) {
            if let Some(s) = span.take() {
                emit_span(&norm[s..i], split_camel_parts, &mut out);
            }
            cjk.push(ch);
        } else {
            emit_cjk(&mut cjk, is_query, &mut out);
            if ch.is_alphanumeric() || is_sep(ch) {
                span.get_or_insert(i);
            } else if let Some(s) = span.take() {
                emit_span(&norm[s..i], split_camel_parts, &mut out);
            }
        }
    }
    emit_cjk(&mut cjk, is_query, &mut out);
    if let Some(s) = span {
        emit_span(&norm[s..], split_camel_parts, &mut out);
    }
    out
}

/// Tokenizes document text for indexing.
pub fn tokenize_text(text: &str) -> Vec<String> {
    tokenize_internal(text, false, true)
}

/// Tokenizes a search query (including Korean postposition stripping).
pub fn tokenize_query(query: &str) -> Vec<String> {
    tokenize_internal(query, true, true)
}

pub(crate) fn tokenize_atomic_required(text: &str, is_query: bool) -> Vec<String> {
    tokenize_internal(text, is_query, false)
        .into_iter()
        .filter(|t| !t.chars().any(is_sep))
        .collect()
}

/// Parses quoted exact phrases (`"..."`) and unquoted terms from a raw query string.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedQuery {
    /// Quoted exact phrases extracted in order of appearance.
    pub phrases: Vec<String>,
    /// Deduplicated query tokens preserving order of appearance.
    pub unique_terms: Vec<String>,
    /// Full query tokens (including repeats).
    pub all_tokens: Vec<String>,
}

/// Parses a search query into quoted exact phrases and deduplicated lexical terms.
pub fn parse_query(raw: &str) -> ParsedQuery {
    let (mut phrases, mut buf, mut chars) =
        (Vec::new(), String::with_capacity(raw.len()), raw.chars());
    let mut seen_p = HashSet::new();
    while let Some(c) = chars.next() {
        if c == '"' && chars.as_str().contains('"') {
            let p: String = chars.by_ref().take_while(|&pc| pc != '"').collect();
            let tr = p.trim();
            if !tr.is_empty() {
                if phrases.len() < 16 && seen_p.insert(tr.to_owned()) {
                    phrases.push(tr.to_owned());
                }
                buf.extend([" ", tr, " "]);
            }
        } else if c == '"' {
            buf.push(' ');
        } else {
            buf.push(c);
        }
    }
    let all_tokens = tokenize_query(&buf);
    let (mut unique_terms, mut seen) = (Vec::with_capacity(all_tokens.len()), HashSet::new());
    for t in &all_tokens {
        if seen.insert(t.as_str()) {
            unique_terms.push(t.clone());
        }
    }
    ParsedQuery {
        phrases,
        unique_terms,
        all_tokens,
    }
}

pub(crate) fn extract_unquoted_atomic_terms(raw: &str) -> Vec<String> {
    let (mut buf, mut chars, mut seen_p) = (
        String::with_capacity(raw.len()),
        raw.chars(),
        HashSet::new(),
    );
    while let Some(c) = chars.next() {
        if c == '"' && chars.as_str().contains('"') {
            let p: String = chars.by_ref().take_while(|&pc| pc != '"').collect();
            let tr = p.trim();
            if tr.is_empty()
                || seen_p.contains(tr)
                || (seen_p.len() < 16 && seen_p.insert(tr.to_owned()))
            {
                buf.push(' ');
            } else {
                buf.extend([" ", tr, " "]);
            }
        } else if c == '"' {
            buf.push(' ');
        } else {
            buf.push(c);
        }
    }
    tokenize_atomic_required(&buf, true)
}

fn split_phrase_words(s: &str) -> Vec<String> {
    normalize_nfc(s)
        .split(|c: char| !c.is_alphanumeric() && c != '_' && c != '-')
        .map(|w| w.trim_matches(|c| c == '_' || c == '-'))
        .filter(|w| !w.is_empty())
        .map(to_lower)
        .collect()
}
fn match_one_phrase(
    nt: &str,
    words_opt: &mut Option<Vec<String>>,
    text: &str,
    phrase: &str,
) -> bool {
    let tr = phrase.trim();
    if tr.is_empty() {
        return false;
    }
    let np = normalize_guard_text(tr);
    if !np.is_empty() {
        let (fc, lc) = (np.chars().next(), np.chars().last());
        let ok = |edge: Option<char>, adj: Option<char>| {
            edge.is_some_and(is_cjk_char)
                || adj.is_none_or(|c| !c.is_alphanumeric() || is_cjk_char(c))
        };
        let (step, mut from) = (fc.map_or(1, char::len_utf8), 0_usize);
        while let Some(pos) = nt[from..].find(&np) {
            let (s, e) = (from + pos, from + pos + np.len());
            if ok(fc, nt[..s].chars().next_back()) && ok(lc, nt[e..].chars().next()) {
                return true;
            }
            from = s + step;
        }
    }
    if !has_cjk(tr) {
        let tt = words_opt.get_or_insert_with(|| split_phrase_words(text));
        let pt = split_phrase_words(tr);
        return !pt.is_empty() && tt.windows(pt.len()).any(|w| w == pt.as_slice());
    }
    false
}
/// Verifies exact phrase presence inside hydrated chunk text.
pub fn contains_exact_phrase(text: &str, phrase: &str) -> bool {
    let nt = normalize_guard_text(text);
    let mut words = None;
    match_one_phrase(&nt, &mut words, text, phrase)
}
pub(crate) fn matches_all_phrases(text: &str, phrases: &[String]) -> bool {
    let nt = normalize_guard_text(text);
    let mut words = None;
    phrases
        .iter()
        .all(|p| match_one_phrase(&nt, &mut words, text, p))
}
