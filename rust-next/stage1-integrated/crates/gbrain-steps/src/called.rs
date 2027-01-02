//! Which other names the people and things in a question go by, so that search can look for notes that use only those.
//!
//! A name comes from a page's title or its `aliases`, never from what a sentence says. Both are read through the `View`, so a name that only a
//! page the caller can't read gives is never used.

use crate::names::{self, Meant, name_key, plain_title};
use crate::words::{Word, is_common, words as split};
use crate::{Page, View};
use serde::Serialize;
use std::io;
use std::ops::Range;

/// Other names searched for one question. Together they cost one search, so this only guards against a page with hundreds.
const NAMES: usize = 32;
/// The most words a name in a question has.
const WORDS: usize = 6;

/// Another name of something the question names.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Called {
    pub name: String,
    /// The name in the question.
    pub said: String,
    /// Where that stands.
    #[serde(skip)]
    pub at: Range<usize>,
    /// The page that has both names.
    pub source: String,
    pub slug: String,
}

/// The other names of everything that `question` names, without those it uses itself.
pub fn others(view: &dyn View, question: &str) -> io::Result<Vec<Called>> {
    let mut out: Vec<Called> = Vec::new();
    let asked = spaced(question);
    for (at, page) in named(view, question)? {
        for name in [&page.title].into_iter().chain(&page.aliases) {
            let key = name_key(name);
            if key.is_empty() || is_common(&key) || asked.contains(&format!(" {key} ")) || out.iter().any(|c| name_key(&c.name) == key) {
                continue;
            }
            if out.len() == NAMES {
                return Ok(out);
            }
            out.push(Called { name: name.clone(), said: question[at.clone()].to_owned(), at: at.clone(), source: page.source.clone(), slug: page.slug.clone() });
        }
    }
    Ok(out)
}

/// The pages whose other name is the whole question, in any spelling of capitals. Of very many, the first `most`.
pub fn alone(view: &dyn View, question: &str, most: usize) -> io::Result<Vec<u32>> {
    let words = split(question);
    let ([first, .., last] | [first @ last]) = &words[..] else { return Ok(vec![]) };
    match names::resolve(view, &question[first.from..last.to])? {
        Meant::One(name) if name.alias => Ok(vec![name.page]),
        Meant::Unclear(all, true) => view.first(all, most),
        _ => Ok(vec![]),
    }
}

/// The pages whose title is the whole question and that count. Empty if they are more than `most`: then it says nothing about which of them is meant.
pub fn titled(view: &dyn View, question: &str, most: usize, counts: impl Fn(u32) -> io::Result<bool>) -> io::Result<Vec<u32>> {
    let (key, asked) = (name_key(question), plain_title(question));
    let mut out = Vec::new();
    if key.is_empty() {
        return Ok(out);
    }
    let mut has = view.having(&key)?;
    has.dedup_by_key(|h| h.page);
    for page in has.into_iter().map(|h| h.page) {
        if view.page(page)?.is_some_and(|p| plain_title(&p.title) == asked) && counts(page)? {
            if out.len() == most {
                return Ok(vec![]);
            }
            out.push(page);
        }
    }
    Ok(out)
}

/// The words in their plain form, with a space before and after each. "Lix's boat" has the word "lix".
fn spaced(text: &str) -> String {
    let words = split(text);
    let plain: Vec<String> = words.iter().filter(|w| w.text != "'s").map(|w| name_key(w.said())).filter(|k| !k.is_empty()).collect();
    format!(" {} ", plain.join(" "))
}

/// Whether the text uses this name. A name of one word counts only with a capital where it has one, or as a handle: "Mark" is in "ask @mark" and
/// not in "a mark on the wall". An e-mail address uses no name of one word.
pub fn uses(text: &str, name: &str) -> bool {
    let key = name_key(name);
    // Most texts don't have its letters, and splitting one into words takes much longer than looking for them.
    let letters = name_key(text);
    if key.is_empty() || !key.split(' ').all(|w| letters.contains(w)) || !spaced(text).contains(&format!(" {key} ")) {
        return false;
    }
    let capital = |t: &str| t.chars().find(|c| c.is_alphanumeric()).is_some_and(|c| !c.is_lowercase());
    let written = |w: &Word| !w.address && (!capital(name) || w.handle || capital(w.said()));
    key.contains(' ') || split(text).iter().any(|w| written(w) && spaced(w.said()).contains(&format!(" {key} ")))
}

/// Every name in the question, the longest first at each place, with the one page that has it. A name of several pages is unclear and left out.
fn named(view: &dyn View, question: &str) -> io::Result<Vec<(Range<usize>, Page)>> {
    let words = split(question);
    let mut out = Vec::new();
    let mut i = 0;
    'word: while i < words.len() {
        for n in (1..=WORDS.min(words.len() - i)).rev() {
            let part = &words[i..i + n];
            let like_a_name = n > 1 || part[0].name || part[0].quoted || part[0].handle || part[0].text.contains(['-', '/']) || part[0].said().chars().any(char::is_uppercase);
            if part.iter().all(|w| is_common(&w.text)) || part[n - 1].text == "'s" {
                continue;
            }
            let at = part[0].from - usize::from(part[0].handle)..part[n - 1].to;
            match names::resolve(view, &question[at.clone()])? {
                Meant::Unknown => continue,
                // A word in small letters is a name only if a page has it as a handle: "ask alice2" for `@alice2`.
                Meant::One(found) if !like_a_name && (part[0].address || !found.text.starts_with('@')) => continue,
                Meant::Unclear(..) => {}
                Meant::One(found) => out.extend(view.page(found.page)?.map(|page| (at, page))),
            }
            i += n;
            continue 'word;
        }
        i += 1;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_of_one_word_needs_its_capital() {
        assert!(uses("Saw Mark's boat.", "Mark"));
        assert!(!uses("There is a mark on the wall.", "Mark"));
        assert!(uses("the copper heron leaks", "Copper Heron"));
        assert!(!uses("Copper Herons nest here", "Copper Heron"));
        assert!(uses("José’s boat, says Łukasz", "Jose") && uses("Saw Jose there", "José") && !uses("Joséphine came", "Jose"));
    }

    #[test]
    fn a_handle_is_used_with_and_without_its_sign() {
        for text in ["Ask @lixq about it.", "@LixQ's boat", "(@lixq)", "lixq: running late", "Lixq came"] {
            assert!(uses(text, "@lixq"), "{text}");
        }
        for text in ["Write to lixq@acme-example.com.", "Write to sales@lixq", "Ask @lixquill.", "Lix Q."] {
            assert!(!uses(text, "@lixq"), "{text}");
        }
        assert!(uses("Ask @mark about it.", "Mark") && uses("Ask @lix_q about it.", "@lix_q"));
    }
}
