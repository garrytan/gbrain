//! Whether a question asks for a list, and which pages would be all of it.
//!
//! Only such an answer can be complete or not. A ranked search never shows that nothing is missing: that takes a set whose limits are known,
//! such as every page of a type, with or without a time.

use crate::day::{Day, Span};
use crate::question::{self, MET};
use crate::when::{self, Word};
use crate::{beliefs, said};

#[derive(Clone, Debug, PartialEq)]
pub struct List {
    /// The words that say what the list is about, each also in its other number: "marks" and "mark".
    pub words: Vec<[String; 2]>,
    /// None if no set of pages would be all of it.
    pub set: Option<Set>,
}

/// Every page of a type, from a time if one is given.
#[derive(Clone, Debug, PartialEq)]
pub struct Set {
    /// The page types the noun stands for. Empty: every type.
    pub kinds: Vec<String>,
    pub when: Option<Span>,
}

impl List {
    /// How many of the words are in a passage.
    pub fn holds(&self, text: &str) -> usize {
        self.words.iter().filter(|forms| forms.iter().any(|w| beliefs::has_words(text, std::slice::from_ref(w)))).count()
    }
}

const POLITE: &[&str] =
    &["can you", "could you", "would you", "will you", "please", "i want", "i need", "i'd like", "i would like", "to see", "to know", "help me"];
const VERBS: &[&str] = &["name", "show", "give", "tell", "find", "get", "fetch", "print", "return", "write down"];
const WHOLE: &[&str] = &["all", "every", "each"];
/// These ask for some, not for all.
const SOME: &[&str] = &[
    "top", "first", "last", "latest", "newest", "recent", "best", "few", "some", "several", "example", "examples", "any", "one", "two", "three",
    "four", "five", "ten",
];
const ENDS: &[&str] = &[
    "in", "on", "at", "of", "from", "for", "by", "with", "about", "that", "which", "who", "whose", "where", "when", "to", "under", "during", "since",
];
const SUBJECTS: &[&str] = &["i", "we", "you", "they", "he", "she"];
const HAVE: &[&str] = &["did", "do", "does", "have", "has", "had", "are", "is", "were", "was", "there"];

/// None if the question doesn't ask for a list. Without a day, a time in the question can't be placed, so its set isn't known.
pub fn read(text: &str, today: Option<Day>) -> Option<List> {
    let words = when::words(text);
    let start = opening(&words);
    let set = set(&words, start, today);
    // A number of things is as good as the list behind it, but "how many rivets" is one number in a note.
    let counts = starts(&words, start, "how many") && set.is_some();
    if !counts && !asks(&words, start) {
        return None;
    }
    let times = today.map_or(vec![], |today| when::times(&words, today));
    let content = words.iter().enumerate().skip(start).filter(|(i, w)| {
        !question::is_common(&w.text) && !VERBS.contains(&w.text.as_str()) && w.text != "'s" && !times.iter().any(|t| (t.first..=t.last).contains(i))
    });
    let words = content.map(|(_, w)| [w.text.clone(), singular(&w.text).unwrap_or_else(|| format!("{}s", w.text))]).collect();
    Some(List { words, set })
}

fn starts(words: &[Word], at: usize, phrase: &str) -> bool {
    phrase.split(' ').enumerate().all(|(i, p)| words.get(at + i).is_some_and(|w| w.text == p && !w.quoted))
}

fn opening(words: &[Word]) -> usize {
    let mut at = 0;
    while let Some(p) = POLITE.iter().find(|p| starts(words, at, p)) {
        at += p.split(' ').count();
    }
    at
}

fn asks(words: &[Word], start: usize) -> bool {
    let word = |i: usize| words.get(i).map_or("", |w| w.text.as_str());
    if ["complete list", "full list", "whole list", "list of all", "list of every"].iter().any(|p| (start..words.len()).any(|i| starts(words, i, p)))
    {
        return true;
    }
    let mut at = start;
    let verb = VERBS.contains(&word(at));
    if verb {
        at += 1;
        while matches!(word(at), "me" | "us") {
            at += 1;
        }
    }
    if matches!(word(at), "list" | "enumerate") {
        return several(words, at + 1).is_some();
    }
    if verb {
        // "Show me which companies we funded" goes on as a question does.
        return if matches!(word(at), "which" | "what" | "who") { asks(words, at) } else { several(words, at).is_some() };
    }
    match word(at) {
        "all" | "every" | "each" => several(words, at).is_some(),
        "which" if word(at + 1) == "of" => several(words, at + 2).is_some(),
        "what" | "who" if matches!(word(at + 1), "are" | "were") => !SUBJECTS.contains(&word(at + 2)) && several(words, at + 2).is_some(),
        // "What lets it turn" and "which bin holds it" have a verb where "what tags are there" has a noun.
        "which" | "what" => several(words, at + 1).is_some_and(|noun| {
            let next = word(noun + 1);
            next.is_empty() || HAVE.contains(&next) || SUBJECTS.contains(&next) || word(at) == "which" && singular(word(at + 1)).is_some()
        }),
        _ => false,
    }
}

/// The noun, if a phrase from here on means several things: a plural, or "every" with anything.
fn several(words: &[Word], from: usize) -> Option<usize> {
    let mut whole = false;
    for (i, w) in words.iter().enumerate().skip(from).take(7) {
        let text = w.text.as_str();
        if WHOLE.contains(&text) {
            whole = true;
        } else if [ENDS, HAVE, SUBJECTS].iter().any(|l| l.contains(&text))
            || !whole && (SOME.contains(&text) || text.chars().all(|c| c.is_ascii_digit()))
        {
            return None;
        } else if singular(text).is_some() && !w.quoted || whole && matches!(words[i - 1].text.as_str(), "every" | "each") {
            // The last plural of the phrase is its noun: "sales meetings".
            let next = words.get(i + 1).filter(|n| singular(&n.text).is_some() && !HAVE.contains(&n.text.as_str()));
            return Some(if next.is_some() { i + 1 } else { i });
        }
    }
    None
}

/// A noun without its plural ending. None if it isn't a plural.
fn singular(word: &str) -> Option<String> {
    match word {
        "people" => return Some("person".into()),
        "men" => return Some("man".into()),
        "women" => return Some("woman".into()),
        "children" => return Some("child".into()),
        "news" | "status" | "series" | "always" | "perhaps" | "this" | "his" | "its" | "is" | "was" | "has" | "does" | "us" | "as" | "yes" | "'s" => {
            return None;
        }
        _ => {}
    }
    if word.len() < 4 || ["ss", "us", "is"].iter().any(|end| word.ends_with(end)) {
        return None;
    }
    if let Some(stem) = word.strip_suffix("ies") {
        return Some(format!("{stem}y"));
    }
    if let Some(stem) = ["sses", "shes", "ches", "xes", "zes"].iter().find(|end| word.ends_with(*end)).and_then(|_| word.strip_suffix("es")) {
        return Some(stem.into());
    }
    word.strip_suffix('s').map(String::from)
}

/// The set, if the question names a type of page and a time and nothing else. Any other word narrows it in a way that only reading shows.
fn set(words: &[Word], start: usize, today: Option<Day>) -> Option<Set> {
    // Without a day, only whether there is a time matters, not which.
    let times = when::times(words, today.or_else(|| Day::new(2000, 1, 1))?);
    if times.len() > 1 || today.is_none() && !times.is_empty() || when::asks_length(words) || words.iter().any(|w| w.quoted) {
        return None;
    }
    let in_time = |i: usize| times.iter().any(|t| (t.first..=t.last).contains(&i));
    let more = |w: &str| {
        ENDS[..5].contains(&w)
            || WHOLE.contains(&w)
            || VERBS.contains(&w)
            || SUBJECTS[..2].contains(&w)
            || HAVE.contains(&w)
            || matches!(
                w,
                "list"
                    | "enumerate"
                    | "me"
                    | "us"
                    | "the"
                    | "my"
                    | "our"
                    | "which"
                    | "what"
                    | "who"
                    | "how"
                    | "many"
                    | "during"
                    | "since"
                    | "that"
                    | "dated"
                    | "so"
                    | "far"
                    | "ever"
                    | "complete"
                    | "full"
                    | "whole"
                    | "a"
            )
    };
    let left: Vec<&str> = (start..words.len()).filter(|i| !in_time(*i)).map(|i| words[i].text.as_str()).filter(|w| !more(w)).collect();
    let noun = match left[..] {
        [noun] => noun,
        [noun, "pages" | "page"] => noun,
        ["pages" | "page", "type", noun] => noun,
        _ => return None,
    };
    let one = singular(noun).unwrap_or_else(|| noun.into());
    let kinds = match question::kind_of(noun) {
        _ if one == "page" => vec![],
        // "Engineers" are people, but not all of them.
        Some((kind, _)) if question::kinds(kind).contains(&one.as_str()) => question::kinds(kind).iter().map(|k| (*k).to_owned()).collect(),
        Some(_) => return None,
        None => vec![one],
    };
    Some(Set { kinds, when: times.first().map(|t| t.span) })
}

/// Whether a passage says that people met. A note of another type can be the only record of a meeting.
pub fn records_a_meeting(text: &str) -> bool {
    beliefs::sentences(text).any(|s| said::read(s, None).iter().any(|s| matches!(s.link, MET | "attended") && !s.denied))
}

/// The words such passages have.
pub fn meeting_words() -> String {
    question::words_for(MET)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(text: &str) -> Option<List> {
        read(text, Day::new(2026, 12, 22))
    }

    #[test]
    fn a_list_is_told_from_a_question_with_one_answer() {
        for text in [
            "List every tag on the green rack.",
            "Name all entries in the tin box.",
            "Please show me all tags",
            "Name the entries in the tin box",
            "Which companies did we fund in 2025?",
            "Which of our suppliers are in Porto?",
            "What are the open questions?",
            "What open questions do we have about pricing?",
            "Who are the investors of acme-example?",
            "All meetings in Lisbon",
            "Every recipe with lemon",
            "Can you give me a complete list of what Alice Example owns?",
            "Tell me which people attended the offsite",
            "Enumerate the risks",
            "What meetings were there in March 2025?",
        ] {
            assert!(list(text).is_some(), "{text}");
        }
        for text in [
            "Which bin holds the wax reel now?",
            "What lets it pick berries without damage?",
            "What stops it at every corner?",
            "What keeps things in order?",
            "What mark appears on the seed?",
            "Which key goes with the drawer?",
            "What is on the copper list?",
            "Who founded acme-example?",
            "Did I meet all founders?",
            "How many rivets should be ordered?",
            "What did we decide about all three offers?",
            "Show me the last five meetings",
            "What is the list price?",
            "What are we doing about pricing?",
            "When does every lease end?",
            "Tell me about all-hands",
            "Show me the status",
            "What are some risks?",
        ] {
            assert_eq!(list(text), None, "{text}");
        }
    }

    #[test]
    fn only_a_type_and_a_time_make_a_set() {
        let set = |text: &str| list(text).and_then(|l| l.set).map(|s| (s.kinds.join(","), s.when.map(|w| w.to_string())));
        let all = "meeting,event,transcript,conversation,call";
        assert_eq!(set("List every meeting in March 2025"), Some((all.into(), Some("2025-03-01 to 2025-03-31".into()))));
        assert_eq!(set("Which meetings did I have last year?"), Some((all.into(), Some("2025-01-01 to 2025-12-31".into()))));
        assert_eq!(set("How many meetings did we have in March 2025?").unwrap().0, all);
        assert_eq!(set("Show me all my recipes"), Some(("recipe".into(), None)));
        assert_eq!(set("Name all people"), Some(("person".into(), None)));
        assert_eq!(set("List all pages of type project"), Some(("project".into(), None)));
        assert_eq!(set("List every page in 2025"), Some((String::new(), Some("2025-01-01 to 2025-12-31".into()))));
        for text in [
            "List every meeting in Lisbon",
            "List all engineers",
            "Which companies did we fund in 2025?",
            "List all meetings about \"March 2025\"",
            "List every open project",
        ] {
            assert_eq!(set(text), None, "{text}");
        }
        assert_eq!(read("List every meeting in March 2025", None).unwrap().set, None);
        assert!(read("List every meeting", None).unwrap().set.is_some());
    }
}
