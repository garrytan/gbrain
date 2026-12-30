//! Which page a name means. Only exact names, aliases and slug endings count: a name that fits two pages is unclear, and one that fits
//! none is unknown. Nothing is guessed from a similar spelling.

use crate::{Has, Name, View};
use std::io;
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

/// The key a name is stored and looked up under. Two spellings of one name share a key; names that share a key can still be different.
pub fn name_key(name: &str) -> String {
    let mut key = String::with_capacity(name.len());
    let mut gap = false;
    for c in name.chars() {
        // Most letters are plain, and taking a letter apart is slow.
        if c.is_ascii_alphanumeric() {
            if gap && !key.is_empty() {
                key.push(' ');
            }
            gap = false;
            key.push(c.to_ascii_lowercase());
        } else if c.is_ascii() {
            gap |= !matches!(c, '\'' | '`');
        } else {
            add(&mut key, &mut gap, c);
        }
    }
    // Korean is written in blocks that `add` took apart.
    if key.is_ascii() { key } else { key.nfc().collect() }
}

fn add(key: &mut String, gap: &mut bool, c: char) {
    for c in std::iter::once(c).nfkd().filter(|c| !is_combining_mark(*c)) {
        // Apostrophes sit inside a name: O'Neil and ONeil are one spelling, Smith-Jones and Smith Jones are another.
        if matches!(c, '\'' | '\u{2019}' | '\u{2018}' | '\u{2bc}' | '`' | '\u{ff07}') {
            continue;
        }
        if !c.is_alphanumeric() {
            *gap = true;
            continue;
        }
        if *gap && !key.is_empty() {
            key.push(' ');
        }
        *gap = false;
        for c in c.to_lowercase().filter(|c| !is_combining_mark(*c)) {
            match folded(c) {
                Some(plain) => key.push_str(plain),
                None => key.push(c),
            }
        }
    }
}

/// Letters that Unicode gives no plain form.
fn folded(c: char) -> Option<&'static str> {
    Some(match c {
        'đ' | 'ð' => "d",
        'ø' => "o",
        'ł' => "l",
        'ħ' => "h",
        'ŧ' => "t",
        'ı' => "i",
        'ß' => "ss",
        'æ' => "ae",
        'œ' => "oe",
        'þ' => "th",
        // At the end of a Greek word, where a capital has no form of its own.
        'ς' => "σ",
        _ => return None,
    })
}

#[derive(Clone, Debug, PartialEq)]
pub enum Meant {
    One(Name),
    /// Several readable pages have this name, and whether it's only another name of theirs.
    Unclear(Vec<u32>, bool),
    Unknown,
}

/// Exact spelling first, then the shared key. Within each: titles and slugs before aliases.
pub fn resolve(view: &dyn View, name: &str) -> io::Result<Meant> {
    let key = name_key(name);
    if key.is_empty() {
        return Ok(Meant::Unknown);
    }
    let (has, spelled) = (view.having(&key)?, spelling(name));
    let pages = |has: &[Has]| {
        let mut pages: Vec<u32> = has.iter().map(|h| h.page).collect();
        pages.sort_unstable();
        pages.dedup();
        pages
    };
    let mut best = has.clone();
    keep_best(&mut best, |h| h.spelling == spelled, |h| h.alias);
    match pages(&best)[..] {
        [] => return Ok(Meant::Unknown),
        [page] => {
            let mut found = view.named(&key, page)?;
            keep_best(&mut found, |n| same_letters(&n.text, name), |n| n.alias);
            if let Some(n) = found.into_iter().next().filter(|n| n.alias == best[0].alias && same_letters(&n.text, name) == (best[0].spelling == spelled)) {
                return Ok(Meant::One(n));
            }
        }
        _ => return Ok(Meant::Unclear(pages(&best), best[0].alias)),
    }
    // The page has another name since, or two spellings gave one number.
    let mut found = Vec::new();
    for page in pages(&has) {
        found.extend(view.named(&key, page)?);
    }
    keep_best(&mut found, |n| same_letters(&n.text, name), |n| n.alias);
    found.dedup_by_key(|n| n.page);
    Ok(match found.len() {
        0 => Meant::Unknown,
        1 => Meant::One(found.remove(0)),
        _ => Meant::Unclear(found.iter().map(|n| n.page).collect(), found[0].alias),
    })
}

fn keep_best<T>(found: &mut Vec<T>, exact: impl Fn(&T) -> bool, alias: impl Fn(&T) -> bool) {
    if found.iter().any(&exact) {
        found.retain(&exact);
    }
    if found.iter().any(|n| !alias(n)) {
        found.retain(|n| !alias(n));
    }
}

/// A name apart from case and from how the accents are encoded.
fn letters(name: &str) -> impl Iterator<Item = char> {
    name.trim().nfc().flat_map(char::to_lowercase)
}

fn same_letters(a: &str, b: &str) -> bool {
    letters(a).eq(letters(b))
}

/// A number that two spellings of a name share if they have the same letters. Others nearly never do.
pub fn spelling(name: &str) -> u32 {
    let add = |n: u32, c: char| (n ^ u32::from(c)).wrapping_mul(0x0100_0193);
    if name.is_ascii() { name.trim().chars().map(|c| c.to_ascii_lowercase()).fold(0x811c_9dc5, add) } else { letters(name).fold(0x811c_9dc5, add) }
}

/// A title for comparing it with a question. Capitals, spaces and the marks around it don't count, accents and signs do: "C++" isn't "C". The same as
/// `normalizeAlias` in `src/core/search/alias-normalize.ts`.
pub(crate) fn plain_title(text: &str) -> String {
    let plain = text.nfkc().collect::<String>().to_lowercase();
    let spaced = plain.split_whitespace().collect::<Vec<_>>().join(" ");
    spaced.trim_start_matches(['"', '\'', '`', '[', '(']).trim_end_matches(['"', '\'', '`', ']', ')']).trim().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spellings_of_one_name_share_a_key() {
        for (a, b) in [
            ("José Example", "jose example"),
            ("Jose\u{301} Example", "José Example"),
            ("Alice O\u{2019}Example", "alice o'example"),
            ("Łukasz-Example", "lukasz example"),
            ("Ｅｘａｍｐｌｅ", "example"),
            ("notes/café", "notes cafe"),
            ("İpek Example", "ipek example"),
            ("ΑΛΕΞΗΣ", "αλεξης"),
        ] {
            assert_eq!(name_key(a), name_key(b), "{a} and {b}");
        }
        assert_eq!(name_key("김서연"), "김서연");
        assert_eq!(name_key("Алиса"), "алиса");
        assert_ne!(name_key("김서연"), name_key("김서현"));
        assert_eq!(name_key("...").as_str(), "");
        assert_eq!(name_key(" Rock 'n' Roll_no.2 `x`"), "rock n roll no 2 x");
        // Plain letters go another way than the rest, also in the middle of a word.
        assert_eq!(name_key("Zoe\u{308} O\u{2019}Neil-Łuk, 2nd ﬁle 김X"), "zoe oneil luk 2nd file 김x");
    }
}
