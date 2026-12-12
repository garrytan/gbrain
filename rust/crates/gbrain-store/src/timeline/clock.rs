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
    /// Shaped like a time but not a time of day (`25:00`, `12:61`, `24:00:01`, `23:59:60.5`, a zone
    /// past 15:59).
    Range,
}

/// Whether `b` is whitespace to the cast: the C `isspace` set Postgres reads with (space, tab,
/// newline, vertical tab, form feed, carriage return). Not `str::trim`, which also takes Unicode
/// spaces such as U+00A0 and U+0085 that the cast refuses, and not `trim_ascii`, which leaves the
/// vertical tab the cast takes. This is one of the JS/Postgres text rules the shared text-rule
/// module (port-audit B) is to own; until it exists, the rule lives here.
pub(super) fn cast_space(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | 0x0b | 0x0c | b'\r')
}

/// `text` without the cast's whitespace at its front.
pub(super) fn trim_start(text: &[u8]) -> &[u8] {
    let len = text.iter().take_while(|b| cast_space(**b)).count();
    &text[len..]
}

/// `text` without the cast's whitespace at either end.
pub(super) fn trim(text: &[u8]) -> &[u8] {
    let text = trim_start(text);
    let len = text.len() - text.iter().rev().take_while(|b| cast_space(**b)).count();
    &text[..len]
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

/// A day's microseconds: the time of day may not pass 24:00:00 exactly.
const DAY_MICROS: u64 = 86_400_000_000;

#[cfg(test)]
thread_local! {
    /// How many times `micros` ran on this thread: a test checks a text past the cast's buffer is
    /// refused before the fraction is read (and its digits copied).
    pub(super) static MICROS_CALLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// The fraction digits after the `.` of a time, in microseconds as the cast reads them: `strtod` of
/// the text as a double, times a million, rounded to the even integer on a tie (`rint`). So
/// `.0000005` is zero microseconds and `.0000015` is two, and `.9999996` is a whole second.
fn micros(digits: &[u8]) -> u64 {
    #[cfg(test)]
    MICROS_CALLS.with(|calls| calls.set(calls.get() + 1));
    let Ok(digits) = std::str::from_utf8(digits) else {
        return 0;
    };
    let fraction: f64 = format!("0.{digits}").parse().unwrap_or(0.0);
    (fraction * 1_000_000.0).round_ties_even() as u64
}

/// Reads `rest`, the text after the separator that follows the day: `HH:MM[:SS[.fraction]]`, then
/// an optional zone after any run of the cast's whitespace (`Z`, `+H`, `+HH`, `+HHMM`, `+H:MM`,
/// `+HH:MM:SS`, with `-` too). Hours run 0-24, minutes 0-59, seconds 0-60, and the time of day,
/// with its fraction rounded to microseconds first, may not pass 24:00:00 (so `24:00:00.0000004`
/// and `23:59:60` read, `23:59:60.5` and `24:00:01` do not, and `12:00:60.5` does), as Postgres
/// reads them. Also the number of fields the cast's text buffer holds for it (the time, then the
/// zone when there is one), which counts against the buffer length. Zone shapes Postgres also
/// reads and this engine refuses (stricter, never another day): a one-digit zone minute or second
/// (`+5:3`, `+05:30:5`), a trailing colon (`+05:30:`), a three-digit offset (`+123`), a space after
/// the sign, and a named zone (`UTC`, `EST`, `America/New_York`).
pub(super) fn read(rest: &[u8]) -> (Clock, usize) {
    let Some((hour, rest)) = number(rest) else {
        return (Clock::Syntax, 0);
    };
    let Some((minute, mut rest)) = rest.strip_prefix(b":").and_then(number) else {
        return (Clock::Syntax, 0);
    };
    let (mut second, mut fraction) = (0, 0);
    if let Some(after) = rest.strip_prefix(b":") {
        let Some((value, after)) = number(after) else {
            return (Clock::Syntax, 0);
        };
        second = value;
        rest = after;
        if let Some(after) = rest.strip_prefix(b".") {
            let len = after.iter().take_while(|d| d.is_ascii_digit()).count();
            fraction = micros(&after[..len]);
            rest = &after[len..];
        }
    }
    let zone = trim_start(rest);
    let zone_in_range = match zone_in_range(zone) {
        Some(in_range) => in_range,
        None => return (Clock::Syntax, 0),
    };
    let fields = 1 + usize::from(!zone.is_empty());
    let time_of_day = ((u64::from(hour) * 60 + u64::from(minute)) * 60 + u64::from(second))
        * 1_000_000
        + fraction;
    let in_range =
        zone_in_range && hour <= 24 && minute <= 59 && second <= 60 && time_of_day <= DAY_MICROS;
    (if in_range { Clock::Time } else { Clock::Range }, fields)
}

/// Whether `zone` is none or a zone within +-15:59:59 (`Some`), or is not a zone (`None`). A zone
/// is `Z`, or a sign then `H`/`HH`, `HHMM`, or `H`/`HH` `:MM` with an optional `:SS`.
fn zone_in_range(zone: &[u8]) -> Option<bool> {
    if matches!(zone, [] | [b'Z' | b'z']) {
        return Some(true);
    }
    let rest = zone
        .strip_prefix(b"+")
        .or_else(|| zone.strip_prefix(b"-"))?;
    let digits = |text: &[u8]| -> Option<u32> {
        (!text.is_empty() && text.len() <= 2 && text.iter().all(u8::is_ascii_digit))
            .then(|| text.iter().fold(0, |n, d| n * 10 + u32::from(d - b'0')))
    };
    let exact = |text: &[u8]| if text.len() == 2 { digits(text) } else { None };
    let mut parts = rest.split(|b| *b == b':');
    let first = parts.next()?;
    let (hours, minutes, seconds) = match (parts.next(), parts.next(), parts.next()) {
        (None, ..) if first.len() == 4 => (exact(&first[..2])?, exact(&first[2..])?, 0),
        (None, ..) => (digits(first)?, 0, 0),
        (Some(m), None, _) => (digits(first)?, exact(m)?, 0),
        (Some(m), Some(sec), None) => (digits(first)?, exact(m)?, exact(sec)?),
        _ => return None,
    };
    Some(hours < 16 && minutes < 60 && seconds < 60)
}
