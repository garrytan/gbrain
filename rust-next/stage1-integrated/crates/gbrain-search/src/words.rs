//! Splits text into words. An index holds only a 64-bit hash of each word.

use std::borrow::Cow;
use std::collections::HashMap;
use unicode_normalization::{UnicodeNormalization, is_nfc};

/// FNV-1a.
fn hash(word: &str) -> u64 {
    word.bytes().fold(0xcbf2_9ce4_8422_2325, |h, b| (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3))
}

#[rustfmt::skip]
fn too_common(word: &str) -> bool {
    matches!(
        word,
        "the" | "of" | "and" | "in" | "to" | "is" | "was" | "for" | "that" | "with" | "on" | "as" | "by" | "it" | "at" | "from" | "an" | "be"
        | "are" | "or" | "this" | "were" | "he" | "she" | "they" | "his" | "her" | "its" | "their" | "has" | "have" | "had" | "but" | "not"
        | "which" | "who" | "also" | "into" | "about" | "after" | "been" | "being" | "between" | "both" | "can" | "could" | "did" | "do"
        | "does" | "during" | "each" | "many" | "may" | "more" | "most" | "no" | "only" | "other" | "out" | "over" | "some" | "such" | "than"
        | "then" | "there" | "these" | "those" | "through" | "under" | "up" | "very" | "what" | "when" | "where" | "while" | "will" | "would"
        | "one" | "two" | "all"
    )
}

/// The number of words in `text`, and each different word's hash with how often it occurs, in order of hash.
/// A letter with an accent is one word however it was typed: as one character, or with the mark after it.
/// Keeps `+`, `#` and `_` inside words, for `c++`, `f#` and `snake_case`.
pub fn count(text: &str) -> (u32, Vec<(u64, u32)>) {
    count_first(text, usize::MAX)
}

/// The same for only the first `most` different words.
pub fn count_first(text: &str, most: usize) -> (u32, Vec<(u64, u32)>) {
    let text = if is_nfc(text) { Cow::Borrowed(text) } else { Cow::Owned(text.nfc().collect()) };
    let mut counts: HashMap<u64, u32> = HashMap::new();
    let mut total = 0;
    let mut word = String::new();
    for c in text.chars().chain([' ']) {
        if c.is_alphanumeric() || matches!(c, '+' | '#' | '_') {
            word.extend(c.to_lowercase());
            continue;
        }
        if word.len() >= 2 && !too_common(&word) || !word.is_empty() && word.bytes().all(|b| b.is_ascii_digit()) {
            let hash = hash(&word);
            if counts.len() < most || counts.contains_key(&hash) {
                *counts.entry(hash).or_default() += 1;
                total += 1;
            }
        }
        word.clear();
    }
    let mut counts: Vec<_> = counts.into_iter().collect();
    counts.sort_unstable();
    (total, counts)
}
