//! Which page a name means. Only exact names, aliases and slug endings count: a name that fits two pages is unclear, and one that fits
//! none is unknown. Nothing is guessed from a similar spelling.

use crate::{Name, View};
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
    /// Several readable pages have this name.
    Unclear(Vec<Name>),
    Unknown,
}

/// Exact spelling first, then the shared key. Within each: titles and slugs before aliases.
pub fn resolve(view: &dyn View, name: &str) -> io::Result<Meant> {
    let key = name_key(name);
    if key.is_empty() {
        return Ok(Meant::Unknown);
    }
    let mut found = view.named(&key)?;
    let exact = |n: &Name| same_letters(&n.text, name);
    if found.iter().any(exact) {
        found.retain(exact);
    }
    if found.iter().any(|n| !n.alias) {
        found.retain(|n| !n.alias);
    }
    found.sort_by(|a, b| (&a.source, &a.slug, a.page).cmp(&(&b.source, &b.slug, b.page)));
    found.dedup_by_key(|n| n.page);
    Ok(match found.len() {
        0 => Meant::Unknown,
        1 => Meant::One(found.remove(0)),
        _ => Meant::Unclear(found),
    })
}

/// The same name apart from case and from how the accents are encoded.
fn same_letters(a: &str, b: &str) -> bool {
    let plain = |s: &str| s.trim().nfc().flat_map(char::to_lowercase).collect::<String>();
    plain(a) == plain(b)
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
        // Plain letters go another way than the rest, also in the middle of a word.
        assert_eq!(name_key("Zoe\u{308} O\u{2019}Neil-Łuk, 2nd ﬁle 김X"), "zoe oneil luk 2nd file 김x");
    }
}
