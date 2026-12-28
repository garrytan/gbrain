//! Splits text into words, so that names can be looked up in it.

/// A word in lower case, with where it stands.
#[derive(Clone, Debug)]
pub struct Word {
    pub text: String,
    pub from: usize,
    pub to: usize,
    /// Written with a capital, or not a Latin letter at all.
    pub name: bool,
    pub quoted: bool,
    /// Has an `@` before it, as in `@alice`.
    pub handle: bool,
    /// Part of an e-mail address.
    pub address: bool,
    /// As written.
    said: String,
}

impl Word {
    pub fn said(&self) -> &str {
        &self.said
    }
}

/// Keeps `-`, `/`, `.` and `&` inside a word, and makes `'s` a word of its own.
pub fn words(text: &str) -> Vec<Word> {
    let mut out: Vec<Word> = Vec::new();
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let end = |i: usize| chars.get(i).map_or(text.len(), |(at, _)| *at);
    let mut quoted = None;
    // Closing marks that don't come again.
    let mut gone = Vec::new();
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
        if quoted.is_none() && let Some(close) = close.filter(|c| !gone.contains(c)) {
            if (i + 1..chars.len()).any(|k| chars[k].1 == close && ends(k)) {
                quoted = Some(close);
                i += 1;
                continue;
            }
            gone.push(close);
        }
        let possessive = matches!(c, '\'' | '’') && i > 0 && chars[i - 1].1.is_alphanumeric();
        if possessive {
            let s = chars.get(i + 1).is_some_and(|(_, c)| matches!(c, 's' | 'S')) && chars.get(i + 2).is_none_or(|(_, c)| !c.is_alphanumeric());
            let bare = chars[i - 1].1 == 's' && chars.get(i + 1).is_none_or(|(_, c)| c.is_whitespace());
            if s || bare {
                let to = if s { i + 2 } else { i + 1 };
                out.push(Word { text: "'s".into(), from: chars[i].0, to: end(to), name: false, quoted: quoted.is_some(), handle: false, address: false, said: "'s".into() });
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
            let letters = chars[i + 1..].iter().take_while(|(_, c)| c.is_alphanumeric()).take(2).count();
            let apostrophe = matches!(c, '\'' | '’') && next && !(letters == 1 && matches!(chars[i + 1].1, 's' | 'S'));
            if !(c.is_alphanumeric() || inside || apostrophe) {
                break;
            }
            i += 1;
        }
        let said = &text[chars[start].0..end(i)];
        let name = !c.is_lowercase() && !c.is_numeric();
        let letter = |at: Option<usize>| at.and_then(|at| chars.get(at)).is_some_and(|(_, c)| c.is_alphanumeric());
        let at_before = start > 0 && chars[start - 1].1 == '@';
        let address_before = at_before && letter(start.checked_sub(2));
        out.push(Word {
            text: said.to_lowercase().replace('’', "'"),
            from: chars[start].0,
            to: end(i),
            name,
            quoted: quoted.is_some(),
            handle: at_before && !address_before,
            address: address_before || chars.get(i).is_some_and(|(_, c)| *c == '@') && letter(Some(i + 1)),
            said: said.to_owned(),
        });
    }
    out
}

/// Words that are never a name by themselves. "The" and "Will" begin sentences.
const COMMON: &[&str] = &[
    "the", "a", "an", "that", "this", "those", "these", "any", "some", "all", "other", "same", "one", "every", "each", "did", "does", "do", "has",
    "have", "had", "is", "are", "was", "were", "'s", "been", "who've", "and", "or", "but", "of", "in", "on", "at", "to", "for", "from", "by",
    "with", "about", "into", "as", "than", "then", "i", "me", "my", "we", "us", "our", "you", "your", "he", "she", "they", "them", "his", "her",
    "their", "it", "its", "who", "whom", "whose", "which", "what", "where", "when", "why", "how", "not", "no", "can", "could", "would", "should",
    "will", "be", "being", "am", "there", "here", "just", "now", "currently", "still", "something", "anything", "thing", "things", "tell", "show",
    "give", "list", "find", "please", "last", "next", "ago", "much", "many",
];

pub fn is_common(word: &str) -> bool {
    COMMON.contains(&word)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn words_keep_names_whole() {
        let said = |t: &str| words(t).into_iter().map(|w| w.text).collect::<Vec<_>>();
        assert_eq!(
            said("Who's Alice O’Example's boss at acme-example.io?"),
            ["who", "'s", "alice", "o'example", "'s", "boss", "at", "acme-example.io"]
        );
        assert_eq!(said("the founders' notes don't"), ["the", "founders", "'s", "notes", "don't"]);
    }

    #[test]
    fn a_very_long_text_is_split_in_one_go() {
        let started = std::time::Instant::now();
        assert_eq!(words(&"a".repeat(400_000)).len(), 1);
        assert_eq!(words(&"“a ".repeat(200_000)).len(), 200_000);
        assert!(started.elapsed().as_secs() < 5, "{:?}", started.elapsed());
    }

    #[test]
    fn a_handle_is_not_an_address() {
        let of = |t: &str| words(t).into_iter().filter(|w| w.handle || w.address).map(|w| (w.text, w.handle)).collect::<Vec<_>>();
        assert_eq!(of("@alice, ask (@bob2) or carol @ noon"), [("alice".into(), true), ("bob2".into(), true)]);
        assert_eq!(of("alice@acme-example.com"), [("alice".into(), false), ("acme-example.com".into(), false)]);
    }
}
