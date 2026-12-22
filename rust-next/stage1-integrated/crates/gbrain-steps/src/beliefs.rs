//! Which facts are believed now, and which words repeat one that isn't.

use crate::day::{Day, Span};
use crate::{Fact, name_key};

/// Believed on that day.
pub fn current(fact: &Fact, today: Day) -> bool {
    !fact.expired && fact.replaced_by.is_none() && fact.until.is_none_or(|d| today < d) && fact.from.is_none_or(|d| d <= today)
}

/// Believed at some point in `span`. A replaced fact was believed until the one that replaced it began.
pub fn believed_in(fact: &Fact, all: &[Fact], span: &Span) -> bool {
    let next = fact.replaced_by.and_then(|n| all.iter().find(|f| f.number == n)).and_then(|f| f.from);
    let end = fact.until.into_iter().chain(next).min();
    if fact.expired && end.is_none() {
        return false;
    }
    Span { from: fact.from, to: end.map(|d| d.plus(-1)) }.touches(span)
}

/// What replaced a fact in the end, following the whole chain. None if the chain runs in a circle or leaves what is known.
pub fn latest<'a>(fact: &'a Fact, all: &'a [Fact]) -> Option<&'a Fact> {
    let mut at = fact;
    for _ in 0..=all.len() {
        match at.replaced_by {
            None => return Some(at),
            Some(next) => at = all.iter().find(|f| f.number == next)?,
        }
    }
    None
}

/// The first sentence of `text` that has all of `words`, without sentences that repeat a claim no longer believed.
pub fn sentence_with<'a>(text: &'a str, words: &[String], facts: &[Fact], today: Day) -> Option<&'a str> {
    sentences(text).find(|s| has_words(s, words) && !stale(s, facts, today))
}

/// Every one of `words` is in `text`, in some form.
pub fn has_words(text: &str, words: &[String]) -> bool {
    let key = name_key(text);
    let has: Vec<&str> = key.split(' ').collect();
    words.iter().all(|w| name_key(w).split(' ').all(|k| has.iter().any(|h| same_word(h, k))))
}

/// The sentence repeats a claim that was replaced or ran out, and no current fact says the same.
pub fn stale(sentence: &str, facts: &[Fact], today: Day) -> bool {
    let said = format!(" {} ", name_key(sentence));
    let repeats = |f: &&Fact| {
        let claim = name_key(&f.text);
        !claim.is_empty() && (said.contains(&format!(" {claim} ")) || (said.trim().len() >= 12 && format!(" {claim} ").contains(&said)))
    };
    facts.iter().filter(|f| !current(f, today)).any(|f| repeats(&f)) && !facts.iter().filter(|f| current(f, today)).any(|f| repeats(&f))
}

pub fn sentences(text: &str) -> impl Iterator<Item = &str> {
    let mut from = 0;
    let bytes = text.as_bytes();
    std::iter::from_fn(move || {
        while from < text.len() {
            let end = (from..text.len())
                .find(|&i| bytes[i] == b'\n' || (matches!(bytes[i], b'.' | b'!' | b'?') && bytes.get(i + 1).is_none_or(u8::is_ascii_whitespace)));
            let to = end.map_or(text.len(), |i| i + 1);
            let sentence = text[from..to].trim();
            from = to;
            if !sentence.is_empty() {
                return Some(sentence);
            }
        }
        None
    })
}

/// The same word in another form: robot, robots, robotic, robotics.
pub fn same_word(a: &str, b: &str) -> bool {
    a == b || stem(a) == stem(b)
}

fn stem(word: &str) -> &str {
    let mut word = word;
    for end in ["ies", "ics", "ing", "ic", "es", "ed", "s", "y", "e"] {
        if let Some(rest) = word.strip_suffix(end).filter(|r| r.chars().count() >= 4) {
            word = rest;
            break;
        }
    }
    word
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fact(number: u32, text: &str, replaced_by: Option<u32>) -> Fact {
        Fact { number, text_lsn: 1, about: 1, said_in: None, text: text.into(), from: None, until: None, expired: replaced_by.is_some(), replaced_by }
    }

    #[test]
    fn a_replaced_claim_is_not_evidence_even_where_a_page_still_says_it() {
        let today = Day::new(2026, 12, 22).unwrap();
        let facts = [fact(1, "Bob Example builds warehouse robots", Some(2)), fact(2, "Bob Example builds payment tools", None)];
        let page = "Notes. Bob Example builds warehouse robots. He lives in Busan.";
        assert_eq!(sentence_with(page, &["robotics".into()], &facts, today), None);
        assert_eq!(sentence_with(page, &["robotics".into()], &[], today), Some("Bob Example builds warehouse robots."));
        assert_eq!(sentence_with(page, &["busan".into()], &facts, today), Some("He lives in Busan."));
        // Said again later: believed again.
        let again = [facts[0].clone(), facts[1].clone(), fact(3, "Bob Example builds warehouse robots", None)];
        assert!(!stale("Bob Example builds warehouse robots.", &again, today));
    }

    #[test]
    fn a_chain_of_corrections_ends_at_the_last_one() {
        let chain = [fact(1, "a", Some(2)), fact(2, "b", Some(3)), fact(3, "c", None)];
        assert_eq!(latest(&chain[0], &chain).unwrap().text, "c");
        let circle = [fact(1, "a", Some(2)), fact(2, "b", Some(1))];
        assert_eq!(latest(&circle[0], &circle), None);
        assert_eq!(latest(&fact(1, "a", Some(9)), &chain), None);
    }
}
