#![forbid(unsafe_code)]

use std::collections::HashMap;

/// Deterministic 64-bit FNV-1a term hash (never 0).
#[inline]
pub fn term_hash(term: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in term.as_bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    if h == 0 { 1 } else { h }
}

/// Fast deterministic lowercase tokenizer returning `(total_tokens, Vec<(term_hash, tf)>)`.
/// Preserves `+` and `#` inside tokens (`c++`, `c#`, `f#`) and numeric identifiers.
pub fn tokenize_tf(text: &str) -> (u32, Vec<(u64, u16)>) {
    let mut counts: HashMap<u64, u16> = HashMap::new();
    let mut total: u32 = 0;
    let mut tok = String::with_capacity(32);

    let is_stopword = |s: &str| -> bool {
        matches!(
            s,
            "the" | "of" | "and" | "in" | "to" | "is" | "was" | "for" | "that" | "with"
            | "on" | "as" | "by" | "it" | "at" | "from" | "an" | "be" | "are" | "or"
            | "this" | "were" | "he" | "she" | "they" | "his" | "her" | "its" | "their"
            | "has" | "have" | "had" | "but" | "not" | "which" | "who" | "also" | "into"
            | "about" | "after" | "been" | "being" | "between" | "both" | "can" | "could"
            | "did" | "do" | "does" | "during" | "each" | "many" | "may" | "more" | "most"
            | "no" | "only" | "other" | "out" | "over" | "some" | "such" | "than" | "then"
            | "there" | "these" | "those" | "through" | "under" | "up" | "very" | "what"
            | "when" | "where" | "while" | "will" | "would" | "one" | "two" | "all"
        )
    };

    let flush = |tok: &mut String, counts: &mut HashMap<u64, u16>, total: &mut u32| {
        if !tok.is_empty() {
            if (tok.len() >= 2 && !is_stopword(tok)) || tok.bytes().all(|b| b.is_ascii_digit()) {
                let h = term_hash(tok);
                let e = counts.entry(h).or_insert(0);
                *e = e.saturating_add(1);
                *total = total.saturating_add(1);
            }
            tok.clear();
        }
    };

    for ch in text.chars() {
        if ch.is_alphanumeric() || ch == '+' || ch == '#' || ch == '_' {
            for lc in ch.to_lowercase() {
                tok.push(lc);
            }
        } else {
            flush(&mut tok, &mut counts, &mut total);
        }
    }
    flush(&mut tok, &mut counts, &mut total);

    let mut out: Vec<(u64, u16)> = counts.into_iter().collect();
    out.sort_unstable_by_key(|&(h, _)| h);
    (total, out)
}

/// Tokenizes a query into deduplicated `(term_hash, qtf)` pairs.
pub fn tokenize_query(query: &str) -> Vec<(u64, u16)> {
    tokenize_tf(query).1
}
