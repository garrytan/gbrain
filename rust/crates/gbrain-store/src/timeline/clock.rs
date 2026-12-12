//! The text after the day in a `::date` cast (`2026-07-01 12:00:00+05:30`): Postgres reads a time
//! and a zone there and throws both away. This engine reads the same shapes for the same reason,
//! so a suffix that is not a time refuses as the cast refuses it (`invalid input syntax for type
//! date`), and a time that does not exist refuses as out of range.

/// How a suffix after the day reads.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Clock {
    /// A time and, maybe, a zone the cast drops.
    Time,
    /// Not a time: the text is not a date.
    Syntax,
    /// Shaped like a time but not a time of day (`25:00`, `12:61`, `24:00:01`, a zone past 15:59).
    Range,
}

/// One or two ASCII digits at the front of `text`: their value and the text after them.
fn number(text: &[u8]) -> Option<(u32, &[u8])> {
    let len = text
        .iter()
        .take(2)
        .take_while(|d| d.is_ascii_digit())
        .count();
    let (digits, rest) = text.split_at(len);
    (len > 0).then(|| {
        (
            digits.iter().fold(0, |n, d| n * 10 + u32::from(d - b'0')),
            rest,
        )
    })
}

/// Reads `rest`, the text after the separator that follows the day: `HH:MM[:SS[.fraction]]`, then
/// an optional zone after an optional space (`Z`, `+HH`, `+HH:MM`, `+HHMM`, with `-` too). Hours
/// run 0-24 (24 only as `24:00:00`), minutes 0-59, seconds 0-60, as Postgres reads them.
pub(super) fn read(rest: &[u8]) -> Clock {
    let Some((hour, rest)) = number(rest) else {
        return Clock::Syntax;
    };
    let Some((minute, mut rest)) = rest.strip_prefix(b":").and_then(number) else {
        return Clock::Syntax;
    };
    let (mut second, mut fraction) = (0, false);
    if let Some(after) = rest.strip_prefix(b":") {
        let Some((value, after)) = number(after) else {
            return Clock::Syntax;
        };
        second = value;
        rest = after;
        if let Some(after) = rest.strip_prefix(b".") {
            let len = after.iter().take_while(|d| d.is_ascii_digit()).count();
            fraction = after[..len].iter().any(|d| *d != b'0');
            rest = &after[len..];
        }
    }
    let zone = rest.strip_prefix(b" ").unwrap_or(rest);
    let zone_in_range = match zone_in_range(zone) {
        Some(in_range) => in_range,
        None => return Clock::Syntax,
    };
    let past_day = hour == 24 && (minute, second, fraction) != (0, 0, false);
    if !zone_in_range || hour > 24 || minute > 59 || second > 60 || past_day {
        return Clock::Range;
    }
    Clock::Time
}

/// Whether `zone` is none or a zone within +-15:59 (`Some`), or is not a zone (`None`).
fn zone_in_range(zone: &[u8]) -> Option<bool> {
    if matches!(zone, [] | [b'Z' | b'z']) {
        return Some(true);
    }
    let rest = zone
        .strip_prefix(b"+")
        .or_else(|| zone.strip_prefix(b"-"))?;
    let two = |text: &[u8]| -> Option<u32> {
        let [a, b] = text else { return None };
        (a.is_ascii_digit() && b.is_ascii_digit())
            .then(|| u32::from(a - b'0') * 10 + u32::from(b - b'0'))
    };
    let (hours, minutes) = match rest.len() {
        2 => (two(rest)?, 0),
        4 => (two(&rest[..2])?, two(&rest[2..])?),
        5 if rest[2] == b':' => (two(&rest[..2])?, two(&rest[3..])?),
        _ => return None,
    };
    Some(hours < 16 && minutes < 60)
}
