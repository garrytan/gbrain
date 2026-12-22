//! Turns a question into what it asks for: a kind of page, and what must be true of it.
//!
//! The grammar covers a head ("the founder", "which companies", a name), clauses about it ("I met in Seoul last year", "founded by X",
//! "working on something similar to Y"), and times, each belonging to its own clause. A question with a word it can't place isn't
//! understood, and then the caller gets ordinary search and no guess.

use crate::day::{Day, Span};
use crate::when::{self, Time, Word};
use serde::Serialize;

/// What is looked for, and what must be true of it.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Want {
    /// `person`, `company` or `meeting`.
    pub kind: Option<&'static str>,
    pub name: Option<String>,
    /// Words that describe it: "robotics" in "that robotics company".
    pub about: Vec<String>,
    pub ties: Vec<Tie>,
    /// It must be like this other page.
    pub like: Option<Box<Want>>,
    /// The question allows more than one answer.
    pub many: bool,
}

/// A link that must exist between what is looked for and something else.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Tie {
    pub link: &'static str,
    /// The link starts at what is looked for: a founder of a company. False: a company of a founder.
    pub from: bool,
    pub other: Other,
    pub when: Option<Span>,
    pub status: Status,
    /// Where it happened, or what it was about.
    pub at: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub enum Other {
    /// The caller.
    Me,
    /// The caller's organizations.
    Us,
    Page(Box<Want>),
    /// It has such a link at all: "the founder".
    Any,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub enum Status {
    Now,
    Ended,
    Ever,
}

/// Two people met: both are linked to one meeting, or the page of one records the other.
pub const MET: &str = "met";

pub(crate) struct Relation {
    pub link: &'static str,
    pub from: &'static str,
    pub to: &'static str,
    /// "X funded Y"
    pub verbs: &'static [&'static str],
    /// "Y, funded by X"
    pub passive: &'static [&'static str],
    /// "Y's founder", "the founder of Y"
    pub who: &'static [&'static str],
    /// "X's portfolio"
    pub what: &'static [&'static str],
}

pub(crate) const RELATIONS: &[Relation] = &[
    Relation {
        link: "founded",
        from: "person",
        to: "company",
        verbs: &["founded", "co-founded", "cofounded", "started", "established", "found", "co-found", "start", "founding", "starting"],
        passive: &["founded by", "co-founded by", "cofounded by", "started by", "established by"],
        who: &["founder", "founders", "co-founder", "co-founders", "cofounder", "cofounders"],
        what: &["startup", "startups", "company", "companies"],
    },
    Relation {
        link: "invested_in",
        from: "",
        to: "company",
        verbs: &[
            "invested in",
            "invest in",
            "invests in",
            "investing in",
            "backed",
            "back",
            "backs",
            "funded",
            "fund",
            "funds",
            "financed",
            "finance",
            "put money into",
            "put money in",
            "led the round in",
            "wrote a check to",
        ],
        passive: &["backed by", "funded by", "financed by"],
        who: &["investor", "investors", "backer", "backers", "funder", "funders", "shareholder", "shareholders"],
        what: &["portfolio companies", "portfolio company", "portfolio", "investments", "investment"],
    },
    Relation {
        link: "advises",
        from: "person",
        to: "company",
        verbs: &["advises", "advise", "advised", "advising", "is an advisor to", "serves as an advisor to"],
        passive: &["advised by"],
        who: &["advisor", "advisors", "adviser", "advisers"],
        what: &[],
    },
    Relation {
        link: "works_at",
        from: "person",
        to: "company",
        verbs: &[
            "works at",
            "works for",
            "work at",
            "work for",
            "worked at",
            "worked for",
            "working at",
            "working for",
            "employed at",
            "employed by",
            "joined",
            "join",
        ],
        passive: &[],
        who: &["employee", "employees", "staff", "team members"],
        what: &["employer", "employers"],
    },
    Relation {
        link: "attended",
        from: "person",
        to: "meeting",
        verbs: &["attended", "attend", "was at", "were at", "went to", "joined"],
        passive: &["attended by"],
        who: &["attendee", "attendees", "participant", "participants"],
        what: &[],
    },
];

pub(crate) const MEET: &[&str] =
    &["met with", "meet with", "met", "meet", "talked to", "talked with", "talk to", "spoke with", "spoke to", "speak with", "saw"];

/// Words between two people and where or when they met, that add nothing.
const FILLER: &[&str] = &["up", "with", "while", "back", "again", "personally", "originally", "first", "also", "actually", "ever", "once"];

pub(crate) fn kind_of(noun: &str) -> Option<(&'static str, bool)> {
    Some(match noun {
        "person" | "man" | "woman" | "guy" | "individual" | "engineer" | "ceo" | "cto" | "researcher" | "scientist" | "entrepreneur" => {
            ("person", false)
        }
        "people" | "persons" | "folks" | "individuals" | "engineers" | "ceos" | "ctos" | "researchers" | "scientists" | "entrepreneurs" => {
            ("person", true)
        }
        "company" | "startup" | "firm" | "business" | "organization" | "fund" => ("company", false),
        "companies" | "startups" | "firms" | "businesses" | "organizations" | "funds" => ("company", true),
        "meeting" | "call" | "event" | "conversation" => ("meeting", false),
        "meetings" | "calls" | "events" | "conversations" => ("meeting", true),
        _ => return None,
    })
}

/// The page types a word in a question covers.
pub(crate) fn kinds(kind: &str) -> &'static [&'static str] {
    match kind {
        "person" => &["person"],
        "company" => &["company", "organization", "fund"],
        "meeting" => &["meeting", "event", "transcript", "conversation", "call"],
        _ => &[],
    }
}

const DETERMINERS: &[&str] = &["the", "a", "an", "that", "this", "those", "these", "any", "some", "all", "other", "same", "one", "every", "each"];
const AUXILIARIES: &[&str] = &["did", "does", "do", "has", "have", "had", "is", "are", "was", "were", "'s", "been", "who've"];

/// What the question asks for, or why it isn't understood.
pub fn read(text: &str, today: Day) -> Result<Want, String> {
    let words = when::words(text);
    if words.len() > 80 {
        return Err("the question is too long to take apart".into());
    }
    if when::asks_length(&words) {
        return Err("it asks how long something took".into());
    }
    let times = when::times(&words, today);
    let mut p = Reader { words: &words, times: &times, at: 0, deep: 0 };
    let want = p.question().ok_or_else(|| p.stuck())?;
    if p.at < words.len() {
        return Err(p.stuck());
    }
    Ok(want)
}

struct Reader<'a> {
    words: &'a [Word],
    times: &'a [Time],
    at: usize,
    deep: usize,
}

impl Reader<'_> {
    fn stuck(&self) -> String {
        match self.words.get(self.at) {
            Some(word) => format!("no rule for \"{}\"", word.text),
            None => "nothing in it says what to look for".into(),
        }
    }

    fn word(&self, n: usize) -> &str {
        self.words.get(self.at + n).map_or("", |w| w.text.as_str())
    }

    fn is(&self, options: &[&str]) -> bool {
        options.contains(&self.word(0))
    }

    /// The longest of these phrases that comes next, taken.
    fn take(&mut self, phrases: &[&str]) -> bool {
        let next = |phrase: &str| {
            let n = phrase.split(' ').count();
            phrase.split(' ').enumerate().all(|(i, w)| self.word(i) == w && !self.words[self.at + i].quoted).then_some(n)
        };
        let longest = phrases.iter().filter_map(|p| next(p)).max();
        self.at += longest.unwrap_or(0);
        longest.is_some()
    }

    fn time(&mut self) -> Option<Span> {
        let time = self.times.iter().find(|t| t.first == self.at)?;
        self.at = time.last + 1;
        Some(time.span)
    }

    fn at_time(&self) -> bool {
        self.times.iter().any(|t| t.first == self.at)
    }

    fn question(&mut self) -> Option<Want> {
        while self.take(&[
            "can you",
            "could you",
            "please",
            "tell me",
            "show me",
            "give me",
            "list",
            "find me",
            "find",
            "name",
            "remind me",
            "do you know",
            "i want to know",
        ]) {}
        if self.take(&["where"]) {
            // "Where does Alice work?"
            let status = if self.take(&["did"]) { Status::Ever } else { Status::Now };
            self.take(AUXILIARIES);
            let other = self.other()?;
            let status = self.status().unwrap_or(status);
            if !self.take(&["work", "working", "employed"]) {
                return None;
            }
            let mut tie = Tie { link: "works_at", from: false, other, when: None, status, at: vec![] };
            self.finish(&mut tie);
            return Some(Want { kind: Some("company"), ties: vec![tie], ..Want::default() });
        }
        let person = self.take(&["who", "whom"]);
        if !person && !self.take(&["which", "what"]) {
            return self.noun();
        }
        if self.take(&["'s", "is", "are", "was", "were"]) && !self.is(&["invested", "backed", "working", "building"]) {
            let start = self.at;
            if let Some(mut want) = self.noun()
                && (want.kind == Some("person") || !person || want.kind.is_none())
            {
                want.many |= self.words[..start].iter().any(|w| w.text == "are" || w.text == "were");
                return Some(want);
            }
            self.at = start;
        }
        let mut want = if person { Want { kind: Some("person"), ..Want::default() } } else { self.head()? };
        want.many = want.many || person;
        self.clauses(&mut want, true)?;
        (!want.ties.is_empty() || want.like.is_some() || !want.about.is_empty()).then_some(want)
    }

    /// A noun phrase with all its clauses.
    fn noun(&mut self) -> Option<Want> {
        self.deep += 1;
        let want = (self.deep <= 4).then(|| {
            let mut want = self.head()?;
            self.clauses(&mut want, false)?;
            Some(want)
        });
        self.deep -= 1;
        want.flatten()
    }

    /// "the founder", "that robotics company", "Alice Example's investors", "acme-example".
    fn head(&mut self) -> Option<Want> {
        let ours = self.take(&["our"]);
        let mine = !ours && self.take(&["my"]);
        if self.word(1) == "'s" || self.name_length().is_some_and(|n| self.word(n) == "'s") {
            // X's founders, X's portfolio
            let start = self.at;
            if let Some(name) = self.name() {
                self.take(&["'s"]);
                if let Some(want) = self.owned(Other::Page(Box::new(Want { name: Some(name), ..Want::default() }))) {
                    return Some(want);
                }
            }
            self.at = start;
        }
        if (ours || mine)
            && let Some(want) = self.owned(if ours { Other::Us } else { Other::Me })
        {
            return Some(want);
        }
        let (mut described, mut all) = (false, false);
        while self.is(DETERMINERS) {
            described = true;
            all |= self.is(&["every", "each", "all", "any"]);
            self.at += 1;
        }
        let status = self.status();
        // "Fund A" is a name, not a kind of company.
        if !described && status.is_none() && self.name_length().is_some_and(|n| n > 1) {
            return self.name().map(|name| Want { name: Some(name), ..Want::default() });
        }
        let mut about = Vec::new();
        for n in 0..6 {
            if self.at + n >= self.words.len() || self.times.iter().any(|t| t.first == self.at + n) {
                break;
            }
            let noun = self.word(n).to_owned();
            if let Some(r) = RELATIONS.iter().find(|r| r.who.contains(&noun.as_str())) {
                self.at += n + 1;
                let kind = if r.from.is_empty() { None } else { Some(r.from) };
                let many = noun.ends_with('s') || noun == "staff";
                let other = if self.take(&["of", "at", "behind", "in", "for", "to"]) { self.other()? } else { Other::Any };
                let default = if r.link == "works_at" || r.link == "advises" { Status::Now } else { Status::Ever };
                let tie = Tie { link: r.link, from: true, other, when: None, status: status.unwrap_or(default), at: vec![] };
                return Some(Want { kind, about, ties: vec![tie], many: many || all, ..Want::default() });
            }
            if let Some((kind, many)) = kind_of(&noun) {
                self.at += n + 1;
                return Some(Want { kind: Some(kind), about, many: many || all, ..Want::default() });
            }
            if !noun.chars().all(|c| c.is_alphanumeric() || c == '-') || is_common(&noun) {
                break;
            }
            about.push(noun);
        }
        if described && !self.words.get(self.at).is_some_and(|w| w.name) {
            return None;
        }
        self.name().map(|name| Want { name: Some(name), ..Want::default() })
    }

    /// What comes after "X's": founders, investors, portfolio.
    fn owned(&mut self, owner: Other) -> Option<Want> {
        let status = self.status();
        for r in RELATIONS {
            for (nouns, from, kind) in [(r.who, true, r.from), (r.what, false, r.to)] {
                let many = self.words.get(self.at).is_some_and(|w| w.text.ends_with('s') || w.text == "portfolio");
                if self.take(nouns) {
                    let default = if matches!(r.link, "works_at" | "advises") { Status::Now } else { Status::Ever };
                    let tie = Tie { link: r.link, from, other: owner, when: None, status: status.unwrap_or(default), at: vec![] };
                    let kind = if kind.is_empty() { None } else { Some(kind) };
                    return Some(Want { kind, ties: vec![tie], many, ..Want::default() });
                }
            }
        }
        None
    }

    fn status(&mut self) -> Option<Status> {
        if self.take(&["former", "formerly", "previously", "previous", "ex", "past", "no longer"]) {
            Some(Status::Ended)
        } else if self.take(&["used to", "ever", "once"]) {
            Some(Status::Ever)
        } else if self.take(&["currently", "current", "now", "still", "today", "right now"]) {
            Some(Status::Now)
        } else {
            None
        }
    }

    /// How many words from here on belong to one name.
    fn name_length(&self) -> Option<usize> {
        let rest = &self.words[self.at.min(self.words.len())..];
        let quoted = rest.iter().take_while(|w| w.quoted).count();
        if quoted > 0 {
            return Some(quoted);
        }
        let n = rest
            .iter()
            .enumerate()
            .take_while(|(i, w)| {
                (w.name || w.text.contains(['-', '/', '.']) || (*i > 0 && w.text.chars().all(|c| c.is_ascii_digit())))
                    && w.text != "'s"
                    && !w.quoted
                    && !matches!(w.text.as_str(), "i" | "we")
                    && !self.times.iter().any(|t| t.first == self.at + i)
            })
            .count();
        (n > 0).then_some(n)
    }

    fn name(&mut self) -> Option<String> {
        let n = self.name_length()?;
        self.at += n;
        Some(self.words[self.at - n..self.at].iter().map(|w| w.said()).collect::<Vec<_>>().join(" "))
    }

    /// The other end of a link.
    fn other(&mut self) -> Option<Other> {
        if self.take(&["i", "me"]) {
            return Some(Other::Me);
        }
        if self.take(&["we", "us"]) {
            return Some(Other::Us);
        }
        self.noun().map(|want| Other::Page(Box::new(want)))
    }

    /// Everything said about `want`. `main`: the first clause is the question's own verb, as in "who founded X".
    fn clauses(&mut self, want: &mut Want, main: bool) -> Option<()> {
        let mut first = main;
        while self.at < self.words.len() {
            let start = self.at;
            let relative = self.take(&["who", "that", "which", "whom", "whose"]);
            let joined = !relative && self.take(&["and", "but"]);
            if joined {
                self.take(&["who", "that", "which"]);
            }
            if self.clause(want, first).is_none() {
                self.at = start;
                // Inside another clause: what follows may belong to the outer one.
                return if self.deep > 0 && !first { Some(()) } else { None };
            }
            first = false;
        }
        Some(())
    }

    fn clause(&mut self, want: &mut Want, main: bool) -> Option<()> {
        if self.at_time() && !main {
            let status = self.word(0) == "today";
            let span = self.time()?;
            let tie = want.ties.last_mut()?;
            if status {
                tie.status = Status::Now;
            } else {
                tie.when = Some(tie.when.map_or(span, |_| span));
            }
            return Some(());
        }
        if self.take(&["similar to", "like", "comparable to", "resembling", "close to", "in the same space as", "in the same business as"]) {
            want.like = Some(Box::new(self.noun()?));
            return Some(());
        }
        let start = self.at;
        self.take(AUXILIARIES);
        if self.take(&["working on", "works on", "work on", "building", "builds", "making", "makes", "developing", "develops", "doing"]) {
            self.take(&["something", "anything", "a thing", "things", "stuff", "work"]);
            if self.is(&["similar", "like", "comparable", "close", "in"]) && self.clause(want, false).is_some() {
                return Some(());
            }
            let topic = self.topic();
            want.about.extend(topic.iter().cloned());
            return (!topic.is_empty()).then_some(());
        }
        let mut status = self.status();
        // want VERB other
        if let Some((link, from)) = self.verb(want.kind) {
            let past = self.words[self.at - 1].text.starts_with("worked") || self.words[start..self.at].iter().any(|w| w.text == "worked");
            let other = if link == MET && self.at >= self.words.len() { None } else { self.other() }?;
            status = status.or_else(|| self.status());
            let mut tie = Tie { link, from, other, when: None, status: status.unwrap_or(default_status(link, past)), at: vec![] };
            self.finish(&mut tie);
            want.ties.push(tie);
            return Some(());
        }
        self.at = start;
        // other VERB want: "I met", "did we fund", "Alice Example invested in"
        self.take(AUXILIARIES);
        if let Some(other) = self.other_subject() {
            self.take(AUXILIARIES);
            self.take(&["just", "recently"]).then(|| self.at -= 1);
            let just = self.time();
            let status = self.status();
            let (link, from) = self.verb(None)?;
            let past = self.words[self.at - 1].text == "worked" || self.words[self.at.saturating_sub(2)].text == "worked";
            let mut tie = Tie { link, from: !from, other, when: just, status: status.unwrap_or(default_status(link, past)), at: vec![] };
            self.finish(&mut tie);
            want.ties.push(tie);
            return Some(());
        }
        self.at = start;
        // "in Seoul", said of the thing itself
        if self.take(&["in", "at", "from", "based in", "about", "on", "for"]) {
            let topic = self.topic();
            want.about.extend(topic.iter().cloned());
            return (!topic.is_empty()).then_some(());
        }
        None
    }

    /// The subject of a clause, if one starts here and a verb follows.
    fn other_subject(&mut self) -> Option<Other> {
        let start = self.at;
        if self.take(&["i"]) {
            return Some(Other::Me);
        }
        if self.take(&["we"]) {
            return Some(Other::Us);
        }
        if let Some(name) = self.name() {
            return Some(Other::Page(Box::new(Want { name: Some(name), ..Want::default() })));
        }
        self.at = start;
        self.head().map(|want| Other::Page(Box::new(want)))
    }

    /// A verb that makes a link, and whether the link starts at the verb's subject.
    fn verb(&mut self, subject: Option<&str>) -> Option<(&'static str, bool)> {
        // The "Fund" of "Fund A".
        if self.at > 0 && self.words.get(self.at).is_some_and(|w| w.name) {
            return None;
        }
        if self.take(MEET) {
            return Some((MET, true));
        }
        for r in RELATIONS {
            if self.take(r.passive) {
                return Some((r.link, false));
            }
        }
        for r in RELATIONS {
            if subject.is_some_and(|s| !r.from.is_empty() && s != r.from) {
                continue;
            }
            if self.take(r.verbs) {
                return Some((r.link, true));
            }
        }
        None
    }

    /// Where and when it happened, in either order.
    fn finish(&mut self, tie: &mut Tie) {
        loop {
            while self.take(FILLER) {}
            if let Some(status) = self.status() {
                tie.status = status;
            } else if self.at_time() {
                tie.when = self.time();
            } else if self.is(&["in", "at", "during", "about", "over", "on", "near"]) {
                let start = self.at;
                self.at += 1;
                let topic = self.topic();
                if topic.is_empty() {
                    self.at = start;
                    return;
                }
                tie.at.extend(topic);
            } else {
                return;
            }
        }
    }

    /// Content words up to the next clause.
    fn topic(&mut self) -> Vec<String> {
        let mut out = Vec::new();
        while self.is(DETERMINERS) || self.is(&["our", "my"]) {
            self.at += 1;
        }
        while let Some(word) = self.words.get(self.at) {
            let start = self.at;
            let next = self.at_time()
                || self.verb(None).is_some()
                || self.take(&["who", "that", "which", "working on", "building", "similar to", "like", "and who", "and that", "i", "we"])
                || self.take(&["in", "at", "during", "with", "about", "on", "from", "by"]);
            self.at = start;
            if next || word.text == "'s" {
                break;
            }
            if !is_common(&word.text) {
                out.push(word.said().to_owned());
            }
            self.at += 1;
        }
        out
    }
}

fn default_status(link: &str, past: bool) -> Status {
    if matches!(link, "works_at" | "advises") && !past { Status::Now } else { Status::Ever }
}

/// Words that notes use for this kind of link.
pub(crate) fn words_for(link: &str) -> String {
    let phrases: Vec<&str> = match RELATIONS.iter().find(|r| r.link == link) {
        Some(r) => r.verbs.iter().chain(r.passive).chain(r.who).copied().collect(),
        None => MEET.iter().copied().chain(["meeting"]).collect(),
    };
    let mut words: Vec<&str> = phrases.iter().flat_map(|p| p.split(' ')).filter(|w| !is_common(w)).collect();
    words.sort_unstable();
    words.dedup();
    words.join(" ")
}

/// Words that say nothing about what a page is about.
pub fn is_common(word: &str) -> bool {
    DETERMINERS.contains(&word)
        || AUXILIARIES.contains(&word)
        || matches!(
            word,
            "and"
                | "or"
                | "but"
                | "of"
                | "in"
                | "on"
                | "at"
                | "to"
                | "for"
                | "from"
                | "by"
                | "with"
                | "about"
                | "into"
                | "as"
                | "than"
                | "then"
                | "i"
                | "me"
                | "my"
                | "we"
                | "us"
                | "our"
                | "you"
                | "your"
                | "he"
                | "she"
                | "they"
                | "them"
                | "his"
                | "her"
                | "their"
                | "it"
                | "its"
                | "who"
                | "whom"
                | "whose"
                | "which"
                | "what"
                | "where"
                | "when"
                | "why"
                | "how"
                | "not"
                | "no"
                | "can"
                | "could"
                | "would"
                | "should"
                | "will"
                | "be"
                | "being"
                | "am"
                | "there"
                | "here"
                | "just"
                | "now"
                | "currently"
                | "still"
                | "something"
                | "anything"
                | "thing"
                | "things"
                | "tell"
                | "show"
                | "give"
                | "list"
                | "find"
                | "please"
                | "last"
                | "next"
                | "ago"
                | "much"
                | "many"
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ask(text: &str) -> Want {
        read(text, Day::new(2026, 12, 22).unwrap()).unwrap_or_else(|why| panic!("{text}: {why}"))
    }

    fn named(name: &str) -> Other {
        Other::Page(Box::new(Want { name: Some(name.into()), ..Want::default() }))
    }

    #[test]
    fn each_clause_keeps_its_own_time_and_place() {
        let want = ask("Who's the founder I met in Seoul last year working on something similar to that robotics company we just funded?");
        assert_eq!((want.kind, want.many), (Some("person"), false));
        assert_eq!(want.ties[0].other, Other::Any);
        assert_eq!((want.ties[0].link, want.ties[0].from), ("founded", true));
        let met = &want.ties[1];
        assert_eq!((met.link, &met.other, &met.at[..]), (MET, &Other::Me, &["Seoul".to_owned()][..]));
        assert_eq!(met.when.unwrap().to_string(), "2025-01-01 to 2025-12-31");
        let like = want.like.unwrap();
        assert_eq!((like.kind, &like.about[..]), (Some("company"), &["robotics".to_owned()][..]));
        assert_eq!((like.ties[0].link, &like.ties[0].other, like.ties[0].from), ("invested_in", &Other::Us, false));
        assert_eq!(like.ties[0].when.unwrap().to_string(), "2026-09-23 to 2026-12-22");
    }

    #[test]
    fn chains_nest() {
        let want = ask("Who founded the companies that Alice Example invested in?");
        let Other::Page(company) = &want.ties[0].other else { panic!("{want:?}") };
        assert_eq!((want.ties[0].link, want.ties[0].from, company.kind), ("founded", true, Some("company")));
        assert_eq!((company.ties[0].link, company.ties[0].from, &company.ties[0].other), ("invested_in", false, &named("Alice Example")));

        let want = ask("Who are the investors of acme-example?");
        assert_eq!((want.many, want.ties[0].link, &want.ties[0].other), (true, "invested_in", &named("acme-example")));

        let want = ask("Which companies did we fund in 2025?");
        assert_eq!((want.kind, want.ties[0].from, &want.ties[0].other), (Some("company"), false, &Other::Us));
        assert_eq!(want.ties[0].when, Span::year(2025));

        let want = ask("Where does Alice O'Example work now?");
        assert_eq!((want.ties[0].link, want.ties[0].from, want.ties[0].status), ("works_at", false, Status::Now));
        assert_eq!(want.ties[0].other, named("Alice O'Example"));

        let want = ask("Who previously worked at widget-co?");
        assert_eq!((want.ties[0].status, &want.ties[0].other), (Status::Ended, &named("widget-co")));

        let want = ask("Who did I meet in Lisbon in March 2025?");
        assert_eq!((want.ties[0].link, &want.ties[0].at[..]), (MET, &["Lisbon".to_owned()][..]));
        assert_eq!(want.ties[0].when, Span::month(2025, 3));
    }

    #[test]
    fn a_question_with_an_unknown_part_is_left_alone() {
        for text in
            ["How do I deploy the worker?", "What did we decide about pricing?", "How long did Alice Example work at acme-example?", "budget notes"]
        {
            assert!(read(text, Day::new(2026, 12, 22).unwrap()).is_err(), "{text}");
        }
    }
}
