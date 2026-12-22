//! Reads what a sentence states: who met, funded, founded or works for whom, and when.
//!
//! Most notes say such things in plain words and never as a typed link. The words of a relation are the ones questions use. A sentence
//! that says something did not happen states that, too.

use crate::day::{Day, Span};
use crate::question::{MEET, MET, RELATIONS};
use crate::when::{self, Word};

#[derive(Clone, Debug, PartialEq)]
pub enum Who {
    /// "I", "we" or "our" of whoever wrote the note.
    Writer,
    Named {
        name: String,
        /// Where the note links it to, as written.
        link: Option<String>,
    },
    /// The sentence doesn't say.
    Open,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Said {
    pub link: &'static str,
    pub from: Who,
    pub to: Who,
    /// The sentence's own date.
    pub when: Option<Span>,
    /// It was called off, or never happened.
    pub denied: bool,
    /// It was true and no longer is.
    pub past: bool,
}

/// Words of sentences that say something didn't happen, to search for.
pub const DENIALS: &str = "cancelled canceled called off fell through postponed never didn't wasn't weren't hasn't haven't";

const WRITER: &[&str] = &["i", "we", "my", "our", "us", "me"];

/// One word, or one name with its link.
enum Piece {
    Word(String),
    Who(Who),
    /// "," or "(": a new part of the sentence.
    Break,
}

/// Everything the sentence states. `day` is the day of the note, for "yesterday" and "last week".
pub fn read(sentence: &str, day: Option<Day>) -> Vec<Said> {
    let (plain, links) = unlink(sentence);
    let words = when::words(&plain);
    let times = when::times(&words, day.unwrap_or(Day(0)));
    // Without a day for the note, only a date written out in full counts.
    let when = times
        .iter()
        .find(|t| day.is_some() || words[t.first..=t.last].iter().any(|w| w.text.chars().filter(char::is_ascii_digit).count() >= 4))
        .map(|t| t.span);
    let pieces = pieces(&plain, &words, &links, |i| times.iter().find(|t| t.first == i).map(|t| t.last + 1));
    let text: Vec<&str> = words.iter().map(|w| w.text.as_str()).collect();
    let has = |phrases: &[&str]| phrases.iter().any(|p| text.windows(p.split(' ').count()).any(|w| w.join(" ") == *p));
    let never = has(&["did not", "didn't", "never", "was not", "wasn't", "were not", "weren't", "have not", "haven't", "has not", "hasn't"]);
    let called_off = never || has(&["cancelled", "canceled", "called off", "fell through", "postponed", "not attended", "no-show"]);
    let past = has(&["former", "formerly", "previously", "no longer", "used to", "left", "ex"]);
    let mut out = Vec::new();
    let mut state = |link, from: &Who, to: &Who| {
        if *from != Who::Open || *to != Who::Open {
            let denied = if matches!(link, MET | "attended") { called_off } else { never };
            out.push(Said { link, from: from.clone(), to: to.clone(), when, denied, past });
        }
    };
    let mut i = 0;
    while i < pieces.len() {
        if let Some(n) = phrase(&pieces, i, MEET) {
            let left = left(&pieces, i);
            let from = if left == Who::Open && i == 0 { Who::Writer } else { left };
            for to in objects(&pieces, i + n) {
                state(MET, &from, &to);
            }
            i += n;
            continue;
        }
        // "my call with X"
        if let Some(n) = phrase(&pieces, i, &["meeting with", "call with", "lunch with", "dinner with", "coffee with", "breakfast with"]) {
            let mine = pieces[..i].iter().any(|p| matches!(p, Piece::Who(Who::Writer)));
            for to in objects(&pieces, i + n) {
                state(MET, if mine { &Who::Writer } else { &Who::Open }, &to);
            }
            i += n;
            continue;
        }
        let mut taken = 1;
        for r in RELATIONS {
            if let Some(n) = phrase(&pieces, i, r.passive) {
                for from in objects(&pieces, i + n) {
                    state(r.link, &from, &left(&pieces, i));
                }
                taken = n;
                break;
            }
            // "found" is the past of "find", and "start" is no founding without an object.
            if let Some(n) =
                phrase(&pieces, i, r.verbs).filter(|_| !matches!(&pieces[i], Piece::Word(w) if matches!(w.as_str(), "found" | "start" | "back")))
            {
                for to in objects(&pieces, i + n) {
                    state(r.link, &left(&pieces, i), &to);
                }
                taken = n;
                break;
            }
            if let Some(n) = phrase(&pieces, i, r.who) {
                // "founder Alice Example of acme-example", "Alice Example, founder of acme-example"
                let (holder, next) = match pieces.get(i + n) {
                    Some(Piece::Who(who)) => (who.clone(), i + n + 1),
                    _ => (left(&pieces, i), i + n),
                };
                let of = (next..pieces.len().min(next + 4)).find(|j| phrase(&pieces, *j, &["of", "at"]).is_some());
                let to = of.and_then(|j| objects(&pieces, j + 1).into_iter().next()).unwrap_or(Who::Open);
                if holder != Who::Writer || to != Who::Open {
                    state(r.link, &holder, &to);
                }
                taken = n;
                break;
            }
        }
        i += taken;
    }
    out
}

/// Every page the sentence links to, as written: the words and the target.
pub fn links(sentence: &str) -> Vec<(String, String)> {
    let (plain, links) = unlink(sentence);
    links.into_iter().map(|(from, to, target)| (plain[from..to].to_owned(), target)).collect()
}

/// Replaces `[text](target)` and `[[target|text]]` by their text, and remembers where each stood.
fn unlink(sentence: &str) -> (String, Vec<(usize, usize, String)>) {
    let mut out = String::with_capacity(sentence.len());
    let mut links = Vec::new();
    let mut rest = sentence;
    while let Some(open) = rest.find('[') {
        out.push_str(&rest[..open]);
        let from = &rest[open..];
        let link = if let Some(inner) = from.strip_prefix("[[") {
            inner.find("]]").map(|end| {
                let (target, text) = inner[..end].split_once('|').unwrap_or((&inner[..end], inner[..end].rsplit('/').next().unwrap_or_default()));
                (text, target, 2 + end + 2)
            })
        } else {
            from.find("](").and_then(|mid| {
                from[mid..].find(')').map(|end| (&from[1..mid], from[mid + 2..mid + end].split(' ').next().unwrap_or_default(), mid + end + 1))
            })
        };
        match link {
            Some((text, target, length)) => {
                links.push((out.len(), out.len() + text.len(), target.to_owned()));
                out.push_str(text);
                rest = &from[length..];
            }
            None => {
                out.push('[');
                rest = &from[1..];
            }
        }
    }
    out.push_str(rest);
    (out, links)
}

fn pieces(text: &str, words: &[Word], links: &[(usize, usize, String)], time: impl Fn(usize) -> Option<usize>) -> Vec<Piece> {
    let mut out = Vec::new();
    let mut i = 0;
    let mut end = 0;
    while i < words.len() {
        let word = &words[i];
        if i > 0 && text[end..word.from].contains([',', '(', ';', ':', ')']) {
            out.push(Piece::Break);
        }
        if let Some(next) = time(i) {
            end = words[next - 1].to;
            i = next;
            continue;
        }
        if let Some((_, to, target)) = links.iter().find(|(from, to, _)| (*from..*to).contains(&word.from)) {
            let mut last = i;
            while words.get(last + 1).is_some_and(|w| w.from < *to) {
                last += 1;
            }
            out.push(Piece::Who(Who::Named { name: text[word.from..words[last].to].to_owned(), link: Some(target.clone()) }));
            end = words[last].to;
            i = last + 1;
            continue;
        }
        if WRITER.contains(&word.text.as_str()) {
            out.push(Piece::Who(Who::Writer));
            end = word.to;
            i += 1;
            continue;
        }
        // The first word of a sentence has a capital anyway; it's a name only if a name goes on after it or it isn't a common word.
        let is_name = |i: usize| {
            words.get(i).is_some_and(|w| {
                (w.name || w.text.ends_with("-example"))
                    && !WRITER.contains(&w.text.as_str())
                    && !(i == 0 && (crate::question::is_common(&w.text) || is_word_of_relation(&w.text)))
                    && time(i).is_none()
                    && !links.iter().any(|(from, to, _)| (*from..*to).contains(&w.from))
            })
        };
        if is_name(i) {
            let mut last = i;
            while is_name(last + 1) && text[words[last].to..words[last + 1].from].trim().is_empty() {
                last += 1;
            }
            out.push(Piece::Who(Who::Named { name: text[word.from..words[last].to].to_owned(), link: None }));
            end = words[last].to;
            i = last + 1;
            continue;
        }
        out.push(Piece::Word(word.text.clone()));
        end = word.to;
        i += 1;
    }
    out
}

fn is_word_of_relation(word: &str) -> bool {
    let is = |list: &[&str]| list.iter().any(|p| p.split(' ').next() == Some(word));
    is(MEET)
        || RELATIONS.iter().any(|r| is(r.verbs) || is(r.who) || is(r.passive))
        || matches!(word, "meeting" | "call" | "correction" | "note" | "in" | "on")
}

/// The longest of these phrases that starts at piece `i`.
fn phrase(pieces: &[Piece], i: usize, phrases: &[&str]) -> Option<usize> {
    let fits = |p: &str| p.split(' ').enumerate().all(|(n, w)| matches!(pieces.get(i + n), Some(Piece::Word(word)) if word == w));
    phrases.iter().filter(|p| fits(p)).map(|p| p.split(' ').count()).max()
}

/// The nearest name before piece `i`.
fn left(pieces: &[Piece], i: usize) -> Who {
    pieces[..i].iter().rev().find_map(|p| if let Piece::Who(who) = p { Some(who.clone()) } else { None }).unwrap_or(Who::Open)
}

/// The names from piece `i` on: the next one, and those that "and" or a comma adds to it.
fn objects(pieces: &[Piece], i: usize) -> Vec<Who> {
    let mut out = Vec::new();
    let mut at = i;
    // A few words may come first: "met with the founder", "invested in the robotics company".
    while at < pieces.len().min(i + 5) && matches!(pieces[at], Piece::Word(_)) {
        at += 1;
    }
    while let Some(Piece::Who(who)) = pieces.get(at) {
        out.push(who.clone());
        let mut next = at + 1;
        while matches!(pieces.get(next), Some(Piece::Break)) || matches!(pieces.get(next), Some(Piece::Word(w)) if w == "and") {
            next += 1;
        }
        if next == at + 1 {
            break;
        }
        at = next;
    }
    if out.is_empty() { vec![Who::Open] } else { out }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all(sentence: &str) -> Vec<String> {
        let who = |w: &Who| match w {
            Who::Writer => "WRITER".to_owned(),
            Who::Open => "?".to_owned(),
            Who::Named { name, link } => name.clone() + &link.as_ref().map_or(String::new(), |l| format!("<{l}>")),
        };
        read(sentence, Day::new(2026, 3, 2))
            .iter()
            .map(|s| {
                let mut out = format!("{} {} {}", who(&s.from), s.link, who(&s.to));
                out += &s.when.map_or(String::new(), |w| format!(" @{w}"));
                out + if s.denied { " DENIED" } else { "" } + if s.past { " PAST" } else { "" }
            })
            .collect()
    }

    #[test]
    fn plain_sentences_state_links() {
        assert_eq!(
            all("On 2025-05-09 in Porto I met [Bob Example](bob.md), founder of [Widget Co](widget.md)."),
            ["WRITER met Bob Example<bob.md> @2025-05-09", "Bob Example<bob.md> founded Widget Co<widget.md> @2025-05-09",]
        );
        assert_eq!(all("Met founder Carol Example of Widget Co in Porto."), ["WRITER met Carol Example", "Carol Example founded Widget Co"]);
        assert_eq!(
            all("Last week we funded acme-example and [[companies/widget-co]]."),
            [
                "WRITER invested_in acme-example @2026-02-23 to 2026-03-01",
                "WRITER invested_in widget-co<companies/widget-co> @2026-02-23 to 2026-03-01",
            ]
        );
        assert_eq!(all("Acme Example was funded by Fund A in 2024."), ["Fund A invested_in Acme Example @2024-01-01 to 2024-12-31"]);
        assert_eq!(all("Alice Example is the former advisor to Widget Co."), ["Alice Example advises ? PAST"]);
        assert_eq!(all("We found a bug and will start tomorrow."), Vec::<String>::new());
    }

    #[test]
    fn what_did_not_happen_is_denied() {
        assert_eq!(
            all("Correction: my Porto meeting with founder Dan Example of Widget Co was cancelled."),
            ["WRITER met Dan Example DENIED", "Dan Example founded Widget Co",]
        );
        assert_eq!(all("I never met Dan Example."), ["WRITER met Dan Example DENIED"]);
    }
}
