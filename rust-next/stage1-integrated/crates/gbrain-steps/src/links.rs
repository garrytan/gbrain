//! What several statements of one link add up to: when it held, and whether it holds now.

use crate::Link;
use crate::day::{Day, Span};
use crate::question::Status;

/// Jobs and advisory roles start and end. Founding, investing and attending happened once and stay true.
pub fn can_end(kind: &str) -> bool {
    matches!(kind, "works_at" | "advises" | "yc_partner")
}

/// Kinds of link that mean the same relation.
pub fn same_relation(kind: &str) -> &'static [&'static str] {
    match kind {
        "invested_in" => &["invested_in", "led_round"],
        "founded" => &["founded"],
        "works_at" => &["works_at"],
        "advises" => &["advises"],
        "attended" => &["attended"],
        _ => &[],
    }
}

/// When a link held: from the first day it may have, to the last. Open ends are None.
#[derive(Clone, Debug, PartialEq)]
pub struct Held {
    /// The days it could have started on.
    pub start: Option<Span>,
    /// The days it could have ended on.
    pub end: Option<Span>,
    pub ended: bool,
}

/// Adds up all statements of one link between the same two pages. The order they were saved in doesn't matter.
///
/// A dated end closes the time that was open before it, and a statement without a date doesn't reopen it. Statements in the past tense end
/// a link only if none is in the present tense and no start is dated.
pub fn held(statements: &[&Link]) -> Vec<Held> {
    let Some(first) = statements.first() else {
        return Vec::new();
    };
    let mut starts: Vec<Span> = statements.iter().filter_map(|l| l.start).collect();
    starts.sort_by_key(|s| (s.from, s.to));
    if !can_end(&first.kind) {
        return vec![Held { start: starts.first().copied(), end: None, ended: false }];
    }
    let mut ends: Vec<Span> = statements.iter().filter_map(|l| l.end).collect();
    ends.sort_by_key(|s| (s.from, s.to));
    if starts.is_empty() && ends.is_empty() {
        let ended = statements.iter().all(|l| l.past);
        return vec![Held { start: None, end: None, ended }];
    }
    // An end comes before a start on the same day: left and rejoined.
    let mut dated: Vec<(Option<Day>, bool, Span)> =
        ends.iter().map(|s| (s.from, false, *s)).chain(starts.iter().map(|s| (s.from, true, *s))).collect();
    dated.sort_by_key(|(day, start, _)| (*day, *start));
    let mut out: Vec<Held> = Vec::new();
    for (_, is_start, span) in dated {
        let none = out.is_empty();
        match (is_start, out.last_mut().filter(|h| !h.ended)) {
            (true, None) => out.push(Held { start: Some(span), end: None, ended: false }),
            // A second start is a promotion.
            (true, Some(_)) => {}
            (false, Some(open)) => (open.end, open.ended) = (Some(span), true),
            (false, None) if none => out.push(Held { start: None, end: Some(span), ended: true }),
            (false, None) => {}
        }
    }
    out
}

/// Whether a link answers a question about a time or a status.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fits {
    Yes,
    No,
    /// It has no date, or one too rough to tell.
    Undated,
}

/// `kind` decides what a time means: a job counts if it was held at any point in it, an event only if it happened in it.
pub fn fits(kind: &str, times: &[Held], when: Option<Span>, status: Status, today: Day) -> Fits {
    let mut undated = false;
    for h in times {
        let begun = h.start.is_none_or(|s| s.from.is_none_or(|d| d <= today));
        let over = h.ended && h.end.is_none_or(|e| e.from.is_none_or(|d| d <= today));
        let right = match status {
            _ if when.is_some() => true,
            Status::Now => begun && !over,
            Status::Ended => over,
            Status::Ever => begun,
        };
        if !right {
            continue;
        }
        let Some(when) = when else { return Fits::Yes };
        if can_end(kind) {
            let from = h.start.and_then(|s| s.from);
            let to = if h.ended { h.end.and_then(|e| e.to) } else { Some(today) };
            let lasted = Span { from, to };
            if !lasted.touches(&when) {
                continue;
            }
            // Held during the time for sure only if one known end lies in it, or both ends reach around it.
            let known = (from.is_some() && to.is_some()) || h.start.is_some_and(|s| when.holds(&s)) || h.end.is_some_and(|e| when.holds(&e));
            if known {
                return Fits::Yes;
            }
            undated = true;
        } else {
            match h.start {
                Some(start) if when.holds(&start) => return Fits::Yes,
                Some(start) if !when.touches(&start) => {}
                _ => undated = true,
            }
        }
    }
    if undated { Fits::Undated } else { Fits::No }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn day(text: &str) -> Span {
        let d = Day::parse(text).unwrap();
        Span::of(d, d)
    }

    fn link(kind: &str, past: bool, start: Option<&str>, end: Option<&str>) -> Link {
        Link { from: 1, to: 2, kind: kind.into(), said_in: 1, quote: String::new(), past, start: start.map(day), end: end.map(day) }
    }

    fn check(links: &[Link], when: Option<Span>, status: Status) -> Fits {
        let forward: Vec<&Link> = links.iter().collect();
        let backward: Vec<&Link> = links.iter().rev().collect();
        let today = Day::new(2026, 12, 22).unwrap();
        let answer = fits(&links[0].kind, &held(&forward), when, status, today);
        assert_eq!(answer, fits(&links[0].kind, &held(&backward), when, status, today), "depends on the order");
        answer
    }

    #[test]
    fn a_dated_end_beats_an_undated_statement() {
        let job = [link("works_at", false, None, None), link("works_at", false, None, Some("2025-03-01"))];
        assert_eq!(check(&job, None, Status::Now), Fits::No);
        assert_eq!(check(&job, None, Status::Ended), Fits::Yes);
        assert_eq!(check(&job[..1], None, Status::Now), Fits::Yes);
        let rejoined = [link("works_at", false, Some("2025-03-01"), None), link("works_at", false, None, Some("2025-03-01"))];
        assert_eq!(check(&rejoined, None, Status::Now), Fits::Yes);
        let later = [link("works_at", false, Some("2027-02-01"), None)];
        assert_eq!(check(&later, None, Status::Now), Fits::No);
    }

    #[test]
    fn past_tense_alone_ends_a_link_only_if_nothing_else_is_known() {
        assert_eq!(check(&[link("advises", true, None, None)], None, Status::Now), Fits::No);
        assert_eq!(check(&[link("advises", true, None, None), link("advises", false, None, None)], None, Status::Now), Fits::Yes);
        assert_eq!(check(&[link("advises", true, Some("2025-01-01"), None)], None, Status::Now), Fits::Yes);
    }

    #[test]
    fn an_event_counts_only_on_a_day_that_is_surely_in_the_time() {
        let y2025 = Span::year(2025);
        assert_eq!(check(&[link("invested_in", false, Some("2025-06-01"), None)], y2025, Status::Ever), Fits::Yes);
        assert_eq!(check(&[link("invested_in", false, Some("2024-06-01"), None)], y2025, Status::Ever), Fits::No);
        assert_eq!(check(&[link("invested_in", false, None, None)], y2025, Status::Ever), Fits::Undated);
        let mut rough = link("invested_in", false, None, None);
        rough.start = y2025;
        assert_eq!(check(&[rough.clone()], y2025, Status::Ever), Fits::Yes);
        assert_eq!(check(&[rough], Span::month(2025, 6), Status::Ever), Fits::Undated);
    }

    #[test]
    fn a_job_counts_if_it_was_held_at_some_point_in_the_time() {
        let job = [link("works_at", false, Some("2023-01-01"), None), link("works_at", false, None, Some("2025-02-01"))];
        assert_eq!(check(&job, Span::year(2024), Status::Now), Fits::Yes);
        assert_eq!(check(&job, Span::year(2025), Status::Now), Fits::Yes);
        assert_eq!(check(&job, Span::year(2026), Status::Now), Fits::No);
        assert_eq!(check(&[link("works_at", false, None, None)], Span::year(2024), Status::Now), Fits::Undated);
    }
}
