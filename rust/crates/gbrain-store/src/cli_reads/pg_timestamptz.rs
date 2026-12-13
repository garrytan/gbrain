//! `<text>::timestamptz` as Postgres reads it (`ParseDateTime`, `DecodeDateTime`, `DecodeTimezone`
//! and `DecodeTime` of `datetime.c`), with TimeZone UTC, for the forms a bound can take: a date, or
//! a date and a time, each with an optional zone.
//!
//! ```text
//! text  = ws* DATE ( SEP TIME ( ws* ZONE )? )? ws*
//! DATE  = year(4+ digits) '-' month(1-2 digits) '-' day(1-2 digits)
//! SEP   = ws* ('T' | 't') ws*  |  ws+
//! TIME  = hh(1-2) ':' mm(1-2) ( ':' ss(1-2) ( '.' digits* )? )?
//! ZONE  = 'Z' | 'z' | ('+' | '-') hours ( ':' minutes ( ':' seconds )? )?
//! ws    = space, tab, newline, vertical tab, form feed or carriage return (C `isspace`, not Unicode)
//! ```
//!
//! Postgres reads more than this (a named zone, `today`, `infinity`, a two-digit year, a slash date, a
//! BC date, the basic form `20260101`, a zone after a date, a leading sign on the date, `12:00 PM`, a
//! year past six digits ...). Those are refused here as bad syntax (22007); nothing is accepted that
//! Postgres refuses, and the code of a refusal is the code Postgres gives, in the order it checks:
//! a token that is not in the grammar, a time-of-day field out of range (22008), the zone (22009,
//! then trailing text 22007), the date's own fields and the range of the result (22008).
//! The widened reading is pinned against Postgres 17 by `pg_timestamptz_pairs` below.

use crate::env::{days_from_civil, days_in_month};

/// Why a text is not a `timestamptz`, by the SQLSTATE Postgres gives.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TimestampError {
    /// 22007 `invalid input syntax for type timestamp with time zone`.
    Syntax,
    /// 22008 `date/time field value out of range`.
    FieldOverflow,
    /// 22008 `timestamp out of range`.
    Range,
    /// 22009 `time zone displacement out of range`.
    ZoneOverflow,
}

impl TimestampError {
    pub(crate) fn sqlstate(self) -> &'static str {
        match self {
            Self::Syntax => "22007",
            Self::FieldOverflow | Self::Range => "22008",
            Self::ZoneOverflow => "22009",
        }
    }

    /// Postgres's message for `text`.
    pub(crate) fn message(self, text: &str) -> String {
        match self {
            Self::Syntax => {
                format!("invalid input syntax for type timestamp with time zone: \"{text}\"")
            }
            Self::FieldOverflow => format!("date/time field value out of range: \"{text}\""),
            Self::Range => format!("timestamp out of range: \"{text}\""),
            Self::ZoneOverflow => format!("time zone displacement out of range: \"{text}\""),
        }
    }
}

const MICROS: i64 = 1_000_000;
/// `MAX_TZDISP_HOUR`.
const MAX_ZONE_HOUR: i64 = 15;

/// C `isspace` in the C locale, the whitespace `ParseDateTime` skips.
fn is_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | 0x0b | 0x0c | b'\r')
}

struct Cursor<'a> {
    b: &'a [u8],
    at: usize,
}

impl Cursor<'_> {
    fn peek(&self) -> Option<u8> {
        self.b.get(self.at).copied()
    }

    fn skip_ws(&mut self) -> usize {
        let from = self.at;
        while self.peek().is_some_and(is_ws) {
            self.at += 1;
        }
        self.at - from
    }

    /// A run of ASCII digits, as text.
    fn digits(&mut self) -> &str {
        let from = self.at;
        while self.peek().is_some_and(|c| c.is_ascii_digit()) {
            self.at += 1;
        }
        std::str::from_utf8(&self.b[from..self.at]).unwrap_or("")
    }

    fn eat(&mut self, c: u8) -> bool {
        let hit = self.peek() == Some(c);
        if hit {
            self.at += 1;
        }
        hit
    }

    fn done(&self) -> bool {
        self.at >= self.b.len()
    }
}

/// A time of day as read, its ranges not yet checked.
struct Time {
    hour: i64,
    minute: i64,
    second: i64,
    /// The digits after the point.
    fraction: String,
}

/// The shape of a time of day: `h:m` or `h:m:s`, and `.digits` after the seconds.
fn time(c: &mut Cursor<'_>) -> Result<Time, TimestampError> {
    let field = |c: &mut Cursor<'_>| -> Result<i64, TimestampError> {
        let d = c.digits();
        if d.is_empty() || d.len() > 2 {
            return Err(TimestampError::Syntax);
        }
        Ok(d.parse().unwrap_or(0))
    };
    let hour = field(c)?;
    if !c.eat(b':') {
        return Err(TimestampError::Syntax);
    }
    let minute = field(c)?;
    let (mut second, mut fraction) = (0, String::new());
    if c.eat(b':') {
        second = field(c)?;
        if c.eat(b'.') {
            fraction = c.digits().to_owned();
        }
    }
    Ok(Time {
        hour,
        minute,
        second,
        fraction,
    })
}

impl Time {
    /// The microseconds of the day, or `FieldOverflow` as `DecodeTime` refuses a field out of range.
    /// The fraction is `rint(strtod(".ddd") * 1e6)`, ties to even.
    fn micros(&self) -> Result<i64, TimestampError> {
        let fraction = if self.fraction.is_empty() {
            0
        } else {
            let value: f64 = format!("0.{}", self.fraction).parse().unwrap_or(0.0);
            (value * 1_000_000.0).round_ties_even() as i64
        };
        if self.hour > 24
            || self.minute > 59
            || self.second > 60
            || (self.hour == 24 && (self.minute > 0 || self.second > 0 || fraction > 0))
        {
            return Err(TimestampError::FieldOverflow);
        }
        let micros = (self.hour * 3600 + self.minute * 60 + self.second) * MICROS + fraction;
        // A leap second with a fraction (`23:59:60.5`) is past the end of the day.
        if micros > 24 * 3600 * MICROS {
            return Err(TimestampError::FieldOverflow);
        }
        Ok(micros)
    }
}

/// C `strtoint` at `from`: an optional sign and digits; the value (`None` past a C `int`) and where
/// it stopped. No digits is 0 and stops where it started.
fn strtoint(b: &[u8], from: usize) -> (Option<i64>, usize) {
    let mut at = from;
    if matches!(b.get(at), Some(b'+' | b'-')) {
        at += 1;
    }
    let digits_from = at;
    while b.get(at).is_some_and(u8::is_ascii_digit) {
        at += 1;
    }
    if at == digits_from {
        return (Some(0), from);
    }
    let text = std::str::from_utf8(&b[from..at]).unwrap_or("0");
    (text.parse::<i32>().ok().map(i64::from), at)
}

/// `DecodeTimezone` of a sign-led token, as microseconds east of UTC: `hours`, `hours:minutes`,
/// `hours:minutes:seconds`, or a run of more than two digits as `hhmm`. A value out of range is
/// 22009 before text left over is 22007.
fn decode_zone(token: &[u8]) -> Result<i64, TimestampError> {
    let overflow = TimestampError::ZoneOverflow;
    let sign = if token[0] == b'-' { -1 } else { 1 };
    let (hour, mut at) = strtoint(token, 1);
    let mut hour = hour.ok_or(overflow)?;
    let (mut minute, mut second) = (0, 0);
    if token.get(at) == Some(&b':') {
        let (m, next) = strtoint(token, at + 1);
        minute = m.ok_or(overflow)?;
        at = next;
        if token.get(at) == Some(&b':') {
            let (s, next) = strtoint(token, at + 1);
            second = s.ok_or(overflow)?;
            at = next;
        }
    } else if at == token.len() && token.len() > 3 {
        minute = hour % 100;
        hour /= 100;
    }
    if !(0..=MAX_ZONE_HOUR).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=59).contains(&second)
    {
        return Err(overflow);
    }
    if at != token.len() {
        return Err(TimestampError::Syntax);
    }
    Ok(sign * ((hour * 60 + minute) * 60 + second) * MICROS)
}

/// `text::timestamptz` as microseconds since the Unix epoch, UTC. A valid time past the `i64`
/// microseconds of the Unix epoch (the last years Postgres holds, 294248 to 294276) reads as `i64::MAX`.
pub(crate) fn parse_timestamptz_text(text: &str) -> Result<i64, TimestampError> {
    let mut c = Cursor {
        b: text.as_bytes(),
        at: 0,
    };
    // What the text says, before any value is checked (`ParseDateTime`).
    c.skip_ws();
    let year_digits = c.digits().to_owned();
    if year_digits.len() < 4 || !c.eat(b'-') {
        return Err(TimestampError::Syntax);
    }
    let month_digits = c.digits().to_owned();
    if !(1..=2).contains(&month_digits.len()) || !c.eat(b'-') {
        return Err(TimestampError::Syntax);
    }
    let day_digits = c.digits().to_owned();
    if !(1..=2).contains(&day_digits.len()) {
        return Err(TimestampError::Syntax);
    }
    let mut time_of_day = None;
    let mut zone_token: Option<&[u8]> = None;
    let gap = c.skip_ws();
    if !c.done() {
        let t_separator = c.eat(b'T') || c.eat(b't');
        if !t_separator && gap == 0 {
            return Err(TimestampError::Syntax);
        }
        c.skip_ws();
        time_of_day = Some(time(&mut c)?);
        c.skip_ws();
        if !c.done() {
            let from = c.at;
            match c.peek() {
                Some(b'Z' | b'z') => c.at += 1,
                Some(b'+' | b'-') if c.b.get(from + 1).is_some_and(u8::is_ascii_digit) => {
                    while c.peek().is_some_and(|b| !is_ws(b)) {
                        c.at += 1;
                    }
                }
                _ => return Err(TimestampError::Syntax),
            }
            zone_token = Some(&c.b[from..c.at]);
            c.skip_ws();
            if !c.done() {
                return Err(TimestampError::Syntax);
            }
        }
    }

    // What the fields are worth, in the order Postgres checks them: a year past a C `int` as the date
    // is read, the time of day, the zone, then the date's own fields and the range of the result.
    let year = year_digits
        .parse::<i32>()
        .map(i64::from)
        .map_err(|_| TimestampError::FieldOverflow)?;
    let time_us = time_of_day.as_ref().map_or(Ok(0), Time::micros)?;
    let zone_us = match zone_token {
        None => 0,
        Some(b"Z" | b"z") => 0,
        Some(token) => decode_zone(token)?,
    };
    let month: i64 = month_digits.parse().unwrap_or(0);
    let day: i64 = day_digits.parse().unwrap_or(0);
    if year < 1 || days_in_month(year, month).is_none_or(|last| day < 1 || day > last) {
        return Err(TimestampError::FieldOverflow);
    }
    let local = i128::from(days_from_civil(year, month, day)) * 86_400 * i128::from(MICROS)
        + i128::from(time_us);
    let utc = local - i128::from(zone_us);
    // The first microsecond past the last day of year 294276 (`END_TIMESTAMP`).
    let end = i128::from(days_from_civil(294_277, 1, 1)) * 86_400 * i128::from(MICROS);
    if utc >= end {
        return Err(TimestampError::Range);
    }
    Ok(i64::try_from(utc).unwrap_or(i64::MAX))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each text with what `select '<text>'::timestamptz` gave on Postgres 17 with TimeZone UTC: epoch
    /// microseconds, or the SQLSTATE of the refusal. (`294276-12-31 23:59:59.999999` is a valid
    /// timestamp past `i64` unix microseconds; it is kept at `i64::MAX` here.)
    #[test]
    fn pg_timestamptz_pairs() {
        let pairs: &[(&str, Result<i64, &str>)] = &[
            ("2026-01-01", Ok(1767225600000000)),
            ("  2026-01-01\t", Ok(1767225600000000)),
            ("2026-01-01T00:00:00Z", Ok(1767225600000000)),
            ("2026-01-01 00:00:00+00", Ok(1767225600000000)),
            ("2026-01-01t00:00z", Ok(1767225600000000)),
            ("2026-01-01T00:00", Ok(1767225600000000)),
            ("2026-1-2 3:04", Ok(1767323040000000)),
            ("2026-01-01 12:30:45.123456+05:30", Ok(1767250845123456)),
            ("2026-01-01 12:30:45.1234565", Ok(1767270645123456)),
            ("2026-01-01 00:00:00.0000005", Ok(1767225600000000)),
            ("2026-01-01 00:00:00.0000015", Ok(1767225600000002)),
            ("2026-01-01 00:00:00.0000025", Ok(1767225600000002)),
            ("2026-01-01 00:00:00.9999995", Ok(1767225601000000)),
            ("2026-01-01 00:00:00.", Ok(1767225600000000)),
            ("2026-01-01 23:59:59.9999996", Ok(1767312000000000)),
            ("2026-01-01T00:00:00+05:30:00", Ok(1767205800000000)),
            (" 2026-01-01 00:00:00 +02:00", Ok(1767218400000000)),
            ("2026-01-01 00:00:00-0800", Ok(1767254400000000)),
            ("2026-01-01 00:00:00+02", Ok(1767218400000000)),
            ("2026-01-01 00:00:00-15:59", Ok(1767283140000000)),
            ("2026-01-01 00:00:00+15:59:59", Ok(1767168001000000)),
            ("2026-01-01 24:00:00", Ok(1767312000000000)),
            ("2026-01-01 23:59:60", Ok(1767312000000000)),
            ("2026-02-29 24:00", Err("22008")),
            ("2028-02-29", Ok(1835395200000000)),
            ("2026-01-01 T 00:00:00 Z", Ok(1767225600000000)),
            ("2026-01-01\n00:00:00", Ok(1767225600000000)),
            ("0001-01-01", Ok(-62135596800000000)),
            ("294276-12-31 23:59:59.999999", Ok(9223372036854775807)),
            ("294276-12-31 23:59:59.999999+00", Ok(9223372036854775807)),
            ("294276-12-31 23:59:59.999999-01", Err("22008")),
            ("12026-01-01", Ok(317336745600000000)),
            ("2026-01-01T00:00:00+16:00", Err("22009")),
            ("2026-01-01T00:00:00+05:60", Err("22009")),
            ("2026-01-01T00:00:00+05:30:60", Err("22009")),
            ("2026-01-01T00:00:00+053015", Err("22009")),
            ("2026-01-01 00:00:00+2147483648", Err("22009")),
            ("2026-13-01T00:00:00+16:00", Err("22009")),
            ("2026-01-01T25:00:00+16:00", Err("22008")),
            ("", Err("22007")),
            ("garbage", Err("22007")),
            ("2026-01", Err("22007")),
            ("2026-01-01T", Err("22007")),
            ("2026-01-01T00", Err("22007")),
            ("2026-01-01 00:00:00ZZ", Err("22007")),
            ("2026-01-01 00:00:00+0:5:3:0", Err("22007")),
            ("2026-01-01 00:00:00+05:30:5x", Err("22007")),
            ("2026-01-01\u{a0}", Err("22007")),
            ("\u{a0}2026-01-01", Err("22007")),
            ("2026-01-01T00:00:00Z\u{a0}", Err("22007")),
            ("0000-01-01", Err("22008")),
            ("2026-02-30", Err("22008")),
            ("2026-13-01", Err("22008")),
            ("2026-00-10", Err("22008")),
            ("2026-01-00", Err("22008")),
            ("2026-01-32", Err("22008")),
            ("2026-01-01T24:00:01Z", Err("22008")),
            ("2026-01-01T00:60:00Z", Err("22008")),
            ("2026-01-01T00:00:61Z", Err("22008")),
            ("2026-01-01 23:59:60.5", Err("22008")),
            ("294277-01-01", Err("22008")),
            ("294276-12-31 23:59:59.999999-01:00", Err("22008")),
        ];
        let wrong: Vec<String> = pairs
            .iter()
            .filter_map(|(text, want)| {
                let got = parse_timestamptz_text(text).map_err(TimestampError::sqlstate);
                (&got != want).then(|| format!("{text:?}: got {got:?}, Postgres {want:?}"))
            })
            .collect();
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// Postgres reads these too; they are outside the grammar above and refused with 22007.
    #[test]
    fn forms_outside_the_grammar_are_syntax_errors() {
        for text in [
            "2026-01-01Z",
            "2026-01-01 00:00:00 UTC",
            "2026-01-01 00:00:00 America/New_York",
            "today",
            "infinity",
            "20260101",
            "26-01-01",
            "2026/01/01",
            "2026-01-01 12:00 PM",
            "2026-01-01 00:00:00 BC",
            "+2026-01-01",
            "2026-01-01 00:00:",
            "2026-01-01T00:00:00+16:00 junk",
        ] {
            assert_eq!(
                parse_timestamptz_text(text),
                Err(TimestampError::Syntax),
                "{text:?}"
            );
        }
    }

    #[test]
    fn messages_are_the_ones_postgres_gives() {
        let text = "2026-02-30";
        let cases = [
            (
                TimestampError::Syntax,
                "invalid input syntax for type timestamp with time zone: \"2026-02-30\"",
            ),
            (
                TimestampError::FieldOverflow,
                "date/time field value out of range: \"2026-02-30\"",
            ),
            (
                TimestampError::Range,
                "timestamp out of range: \"2026-02-30\"",
            ),
            (
                TimestampError::ZoneOverflow,
                "time zone displacement out of range: \"2026-02-30\"",
            ),
        ];
        for (err, message) in cases {
            assert_eq!(err.message(text), message);
        }
    }
}
