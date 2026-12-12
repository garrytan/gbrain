//! How Postgres reads a text it is asked to cast, for the inputs the store takes as text.
//!
//! `no_nul_pg` is the check every text parameter gets before it reaches the server (SQLSTATE 22021). `parse_timestamptz`
//! is `<text>::timestamptz` with TimeZone UTC. It answers what Postgres answers for the forms it models, error text
//! included, and stops on `unmodeled_input` for a form it does not model (a keyword such as `now` or `infinity`, a zone
//! name or abbreviation, a month name, a BC date, a date without a four-digit year, the digits-only forms), so a form the
//! store reads differently from Postgres is refused, never answered wrongly. `pg_input_cases.tsv` holds what Postgres 16
//! answered for each of its inputs; the tests below hold the parser to it.

use serde::Deserialize;

use crate::Result;
use crate::env::{days_from_civil, days_in_month};
use crate::error::{
    DATETIME_FIELD_OVERFLOW, INVALID_BYTE_SEQUENCE, INVALID_DATETIME_FORMAT,
    INVALID_TIME_ZONE_DISPLACEMENT, StoreError, UNMODELED_INPUT,
};

/// The smallest timestamp Postgres stores (4714-11-24 BC 00:00:00), in microseconds since 1970-01-01.
const MIN_US: i128 = -210_866_803_200_000_000;
/// The first instant past the range Postgres stores (294277-01-01 00:00:00), in microseconds since 1970-01-01.
const END_US: i128 = 9_224_318_016_000_000_000;

/// Postgres refuses text that holds a NUL byte (SQLSTATE 22021) when it reads a text parameter.
pub(crate) fn no_nul_pg(parts: &[&str]) -> Result<()> {
    if parts.iter().any(|text| text.contains('\0')) {
        return Err(StoreError::new(
            INVALID_BYTE_SEQUENCE,
            "invalid byte sequence for encoding \"UTF8\": 0x00",
        ));
    }
    Ok(())
}

/// The white space Postgres skips around a date or time field (`isspace` in the C locale: bytes 9 to 13 and 32). U+0085
/// and the other Unicode spaces are not.
fn is_c_space(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\n' | '\x0b' | '\x0c' | '\r')
}

fn bad_syntax(text: &str) -> StoreError {
    StoreError::new(
        INVALID_DATETIME_FORMAT,
        format!("invalid input syntax for type timestamp with time zone: \"{text}\""),
    )
}

fn field_overflow(text: &str) -> StoreError {
    StoreError::new(
        DATETIME_FIELD_OVERFLOW,
        format!("date/time field value out of range: \"{text}\""),
    )
}

fn unmodeled(text: &str) -> StoreError {
    StoreError::new(
        UNMODELED_INPUT,
        format!("{text:?} is a timestamp form the Rust store does not read the way Postgres does"),
    )
}

/// `<text>::timestamptz` (TimeZone UTC) as microseconds since 1970-01-01. The error is the one Postgres raises for the text:
/// 22007 `invalid input syntax for type timestamp with time zone: "<text>"`, 22008 `date/time field value out of range` or
/// `timestamp out of range`, 22009 `time zone displacement out of range`, 22021 for a NUL byte. A form that is not modeled
/// is `unmodeled_input`. The grammar modeled is `YYYY-MM-DD`, then optionally a `T` or white space and `H:MM[:SS[.ffff]]`,
/// then optionally white space and `Z` or a `+HH[:MM[:SS]]` / `+HHMM` zone, with a year of four to six digits.
pub(crate) fn parse_timestamptz(text: &str) -> Result<i64> {
    no_nul_pg(&[text])?;
    // Postgres reads the text byte by byte and stops at the first byte that is not ASCII (a Unicode space, a letter with an
    // accent, ...): the text is not a timestamp, whatever else it holds.
    if !text.is_ascii() {
        return Err(bad_syntax(text));
    }
    let t = text.trim_matches(is_c_space);
    if !t.bytes().any(|b| b.is_ascii_digit()) {
        // Without a digit there is no date. A keyword that stands for an instant is read by Postgres and not by this parser.
        let keyword = t.split(|c: char| !c.is_ascii_alphabetic()).any(|word| {
            ["now", "today", "tomorrow", "yesterday", "epoch", "infinity"]
                .iter()
                .any(|k| word.eq_ignore_ascii_case(k))
        });
        return Err(if keyword {
            unmodeled(text)
        } else {
            bad_syntax(text)
        });
    }
    let fields = Fields::read(t).ok_or_else(|| unmodeled(text))?;
    // Postgres checks the time of day, then the zone, then the date, then the range; the first fault is the one it reports.
    if fields.time_out_of_range {
        return Err(field_overflow(text));
    }
    if fields.zone_out_of_range {
        return Err(StoreError::new(
            INVALID_TIME_ZONE_DISPLACEMENT,
            format!("time zone displacement out of range: \"{text}\""),
        ));
    }
    if !(1..=12).contains(&fields.month)
        || fields.day < 1
        || fields.day > days_in_month(fields.year, fields.month).unwrap_or(0)
        || fields.year < 1
    {
        return Err(field_overflow(text));
    }
    let days = i128::from(days_from_civil(fields.year, fields.month, fields.day));
    let total =
        (days * 86_400 - i128::from(fields.zone_seconds)) * 1_000_000 + i128::from(fields.time_us);
    if !(MIN_US..END_US).contains(&total) {
        return Err(StoreError::new(
            DATETIME_FIELD_OVERFLOW,
            format!("timestamp out of range: \"{text}\""),
        ));
    }
    i64::try_from(total).map_err(|_| unmodeled(text))
}

/// The pieces of a modeled timestamp text, before any range check.
struct Fields {
    year: i64,
    month: i64,
    day: i64,
    time_us: i64,
    zone_seconds: i64,
    zone_out_of_range: bool,
    time_out_of_range: bool,
}

impl Fields {
    /// `None` when the text is not in the modeled grammar.
    fn read(t: &str) -> Option<Fields> {
        let b = t.as_bytes();
        let mut at = 0;
        let year = digits(b, &mut at, 4, 6)?;
        take(b, &mut at, b'-')?;
        let month = digits(b, &mut at, 1, 2)?;
        take(b, &mut at, b'-')?;
        let day = digits(b, &mut at, 1, 2)?;
        let mut fields = Fields {
            year,
            month,
            day,
            time_us: 0,
            zone_seconds: 0,
            zone_out_of_range: false,
            time_out_of_range: false,
        };
        if at == b.len() {
            return Some(fields);
        }
        // The separator: one `T` / `t`, or white space.
        if matches!(b[at], b'T' | b't') {
            at += 1;
        } else if is_c_space(b[at] as char) {
            while at < b.len() && is_c_space(b[at] as char) {
                at += 1;
            }
        } else {
            return None;
        }
        let hour = digits(b, &mut at, 1, 2)?;
        take(b, &mut at, b':')?;
        let minute = digits(b, &mut at, 1, 2)?;
        let (mut second, mut micros) = (0, 0);
        if take(b, &mut at, b':').is_some() {
            second = digits(b, &mut at, 1, 2)?;
            if take(b, &mut at, b'.').is_some() {
                let start = at;
                while at < b.len() && b[at].is_ascii_digit() {
                    at += 1;
                }
                micros = fraction_us(&t[start..at]);
            }
        }
        fields.time_out_of_range = hour > 24
            || minute > 59
            || second > 60
            || (hour == 24 && (minute > 0 || second > 0 || micros > 0));
        fields.time_us = ((hour * 60 + minute) * 60 + second) * 1_000_000 + micros;
        while at < b.len() && is_c_space(b[at] as char) {
            at += 1;
        }
        if at == b.len() {
            return Some(fields);
        }
        let zone = &t[at..];
        let zone = zone.trim_end_matches(is_c_space);
        if zone == "Z" || zone == "z" {
            return Some(fields);
        }
        let sign = match zone.as_bytes()[0] {
            b'+' => 1,
            b'-' => -1,
            _ => return None,
        };
        let z = zone.as_bytes();
        let mut zat = 1;
        // `HH`, `HH:MM`, `HH:MM:SS` or `HHMM`: a run of four digits is hours then minutes.
        let four = z[zat..].iter().take_while(|c| c.is_ascii_digit()).count() == 4;
        let (mut minutes, mut seconds) = (0, 0);
        let hours = if four {
            let n = digits(z, &mut zat, 4, 4)?;
            minutes = n % 100;
            n / 100
        } else {
            let hours = digits(z, &mut zat, 2, 2)?;
            if zat < z.len() {
                take(z, &mut zat, b':')?;
                minutes = digits(z, &mut zat, 2, 2)?;
                if take(z, &mut zat, b':').is_some() {
                    seconds = digits(z, &mut zat, 2, 2)?;
                }
            }
            hours
        };
        if zat != z.len() {
            return None;
        }
        fields.zone_out_of_range = hours > 15 || minutes > 59 || seconds > 59;
        if !fields.zone_out_of_range {
            fields.zone_seconds = sign * (hours * 3600 + minutes * 60 + seconds);
        }
        Some(fields)
    }
}

/// `min` to `max` ASCII digits at `*at`, as a number; `None` if there are fewer, or more run on.
fn digits(b: &[u8], at: &mut usize, min: usize, max: usize) -> Option<i64> {
    let start = *at;
    while *at < b.len() && b[*at].is_ascii_digit() && *at - start < max {
        *at += 1;
    }
    let count = *at - start;
    if count < min || (*at < b.len() && b[*at].is_ascii_digit()) {
        return None;
    }
    std::str::from_utf8(&b[start..*at]).ok()?.parse().ok()
}

fn take(b: &[u8], at: &mut usize, want: u8) -> Option<()> {
    if b.get(*at) == Some(&want) {
        *at += 1;
        Some(())
    } else {
        None
    }
}

/// The digits after a decimal point as microseconds: Postgres reads `0.<digits>` as a double and rounds the product with 1e6
/// to the nearest integer, ties to even (`rint`), so `.0000015` is 2 microseconds and `.9999995` carries into the next second.
fn fraction_us(digits: &str) -> i64 {
    if digits.is_empty() {
        return 0;
    }
    let value: f64 = format!("0.{digits}").parse().unwrap_or(0.0);
    (value * 1_000_000.0).round_ties_even() as i64
}

/// A JavaScript number as the `bigint` Postgres reads from the text node-postgres binds for it (`String(n)`): a whole number
/// takes the digits JavaScript prints for it, which is its shortest round-trip form padded with zeros, so a number past 2^53
/// is the bigint those digits spell, not the exact value the double holds (`2**62` is `4611686018427388000`). `None` for a
/// number that is not whole, is not finite, or spells a value past the `bigint` range. (Rust prints a double the same way, and
/// never in exponent form.)
pub fn js_bigint(value: f64) -> Option<i64> {
    if !value.is_finite() || value.fract() != 0.0 {
        return None;
    }
    if value == 0.0 {
        return Some(0);
    }
    format!("{value}").parse().ok()
}

/// A bigint field that arrives as a JavaScript number: an integer when it is small, a double when it is past 2^32 - 1.
pub struct JsBigint(pub i64);

impl<'de> serde::Deserialize<'de> for JsBigint {
    fn deserialize<D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Self, D::Error> {
        struct Visitor;
        impl serde::de::Visitor<'_> for Visitor {
            type Value = JsBigint;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a whole number of the bigint range")
            }
            fn visit_i64<E: serde::de::Error>(self, v: i64) -> std::result::Result<JsBigint, E> {
                Ok(JsBigint(v))
            }
            fn visit_u64<E: serde::de::Error>(self, v: u64) -> std::result::Result<JsBigint, E> {
                i64::try_from(v)
                    .map(JsBigint)
                    .map_err(|_| E::invalid_value(serde::de::Unexpected::Unsigned(v), &self))
            }
            fn visit_f64<E: serde::de::Error>(self, v: f64) -> std::result::Result<JsBigint, E> {
                js_bigint(v)
                    .map(JsBigint)
                    .ok_or_else(|| E::invalid_value(serde::de::Unexpected::Float(v), &self))
            }
        }
        deserializer.deserialize_any(Visitor)
    }
}

/// `#[serde(deserialize_with)]` for an `Option<i64>` id given as a JavaScript number.
pub fn de_opt_bigint<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<i64>, D::Error> {
    let id: Option<JsBigint> = serde::Deserialize::deserialize(deserializer)?;
    Ok(id.map(|n| n.0))
}

/// `#[serde(deserialize_with)]` for an `i64` id given as a JavaScript number.
pub fn de_bigint<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<i64, D::Error> {
    JsBigint::deserialize(deserializer).map(|n| n.0)
}

/// `#[serde(deserialize_with)]` for a `u64` row limit given as a JavaScript number: a negative one is no row count.
pub fn de_row_limit<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<u64, D::Error> {
    let limit = JsBigint::deserialize(deserializer)?.0;
    u64::try_from(limit).map_err(|_| {
        serde::de::Error::invalid_value(serde::de::Unexpected::Signed(limit), &"a row count")
    })
}

/// `#[serde(deserialize_with)]` for an `Option<Vec<i64>>` of ids given as JavaScript numbers.
pub fn de_opt_bigints<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<Vec<i64>>, D::Error> {
    let ids: Option<Vec<JsBigint>> = serde::Deserialize::deserialize(deserializer)?;
    Ok(ids.map(|ids| ids.into_iter().map(|n| n.0).collect()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_javascript_number_is_the_bigint_its_text_spells() {
        // `String(n)` in JavaScript, then `int8in`.
        for (number, want) in [
            (0.0, Some(0)),
            (-0.0, Some(0)),
            (2_147_483_648.0, Some(2_147_483_648)),
            (4_294_967_296.0, Some(4_294_967_296)),
            (9_007_199_254_740_992.0, Some(9_007_199_254_740_992)),
            (9_007_199_254_740_994.0, Some(9_007_199_254_740_994)),
            (-9_007_199_254_740_992.0, Some(-9_007_199_254_740_992)),
            // `String(2 ** 62)` is "4611686018427388000", not the 4611686018427387904 the double holds.
            (4_611_686_018_427_387_904.0, Some(4_611_686_018_427_388_000)),
            // `String(2 ** 63)` is "9223372036854776000", past the bigint range.
            (9_223_372_036_854_775_808.0, None),
            (-9_223_372_036_854_775_808.0, None),
            (1e21, None),
            (1.5, None),
            (f64::NAN, None),
            (f64::INFINITY, None),
        ] {
            assert_eq!(js_bigint(number), want, "{number}");
        }
    }

    #[test]
    fn an_id_field_reads_a_number_of_any_size() {
        #[derive(serde::Deserialize)]
        struct Ids {
            #[serde(deserialize_with = "de_bigint")]
            one: i64,
            #[serde(default, deserialize_with = "de_opt_bigint")]
            maybe: Option<i64>,
            #[serde(deserialize_with = "de_opt_bigints")]
            many: Option<Vec<i64>>,
        }
        let ids: Ids = serde_json::from_value(serde_json::json!({
            "one": 4_294_967_296.0, "maybe": 9_007_199_254_740_994.0, "many": [-5, 4_294_967_295u64, 4_294_967_296.0],
        }))
        .unwrap();
        assert_eq!(
            (ids.one, ids.maybe),
            (4_294_967_296, Some(9_007_199_254_740_994))
        );
        assert_eq!(ids.many, Some(vec![-5, 4_294_967_295, 4_294_967_296]));
        let none: Ids =
            serde_json::from_value(serde_json::json!({ "one": 1, "maybe": null, "many": null }))
                .unwrap();
        assert_eq!((none.maybe, none.many), (None, None));
        #[derive(serde::Deserialize)]
        struct Limit {
            #[serde(deserialize_with = "de_row_limit")]
            limit: u64,
        }
        for (given, want) in [
            (serde_json::json!(0), Some(0)),
            (serde_json::json!(4_294_967_296.0), Some(4_294_967_296)),
            (
                serde_json::json!(4_611_686_018_427_387_904.0),
                Some(4_611_686_018_427_388_000),
            ),
            (serde_json::json!(-1), None),
            (serde_json::json!(9.3e18), None),
        ] {
            let read = serde_json::from_value::<Limit>(serde_json::json!({ "limit": given }))
                .ok()
                .map(|l| l.limit);
            assert_eq!(read, want, "{given}");
        }
        for bad in [
            serde_json::json!(1.5),
            serde_json::json!(9.3e18),
            serde_json::json!("7"),
        ] {
            assert!(
                serde_json::from_value::<Ids>(serde_json::json!({ "one": bad, "many": null }))
                    .is_err()
            );
        }
    }

    const CASES: &str = include_str!("pg_input_cases.tsv");

    fn code_of(error: &StoreError) -> &'static str {
        match error.code {
            INVALID_DATETIME_FORMAT => "22007",
            DATETIME_FIELD_OVERFLOW => "22008",
            INVALID_TIME_ZONE_DISPLACEMENT => "22009",
            INVALID_BYTE_SEQUENCE => "22021",
            other => other,
        }
    }

    /// Every input in the table, with what Postgres 16 answered: `ok|<microseconds since 1970>` or `err|<SQLSTATE>|<message>`.
    /// The parser may stop on `unmodeled_input`; it may not answer differently.
    #[test]
    fn answers_what_postgres_answers_or_stops_on_an_unmodeled_form() {
        let (mut agreed, mut stopped) = (0, 0);
        for line in CASES.lines() {
            let (input, answer) = line.split_once('\t').expect("input and answer");
            let input = unescape(input);
            let answer = unescape(answer);
            let got = parse_timestamptz(&input);
            if let Err(e) = &got
                && e.code == UNMODELED_INPUT
            {
                stopped += 1;
                continue;
            }
            let rendered = match &got {
                Ok(us) => format!("ok|{us}"),
                Err(e) => format!("err|{}|{}", code_of(e), e.message),
            };
            assert_eq!(rendered, answer, "input {input:?}");
            agreed += 1;
        }
        assert!(
            agreed > 1000,
            "only {agreed} inputs answered, {stopped} stopped"
        );
    }

    fn unescape(text: &str) -> String {
        let mut out = String::new();
        let mut chars = text.chars();
        while let Some(c) = chars.next() {
            if c != '\\' {
                out.push(c);
                continue;
            }
            match chars.next() {
                Some('t') => out.push('\t'),
                Some('n') => out.push('\n'),
                Some('r') => out.push('\r'),
                Some('v') => out.push('\x0b'),
                Some('f') => out.push('\x0c'),
                Some('\\') => out.push('\\'),
                other => panic!("escape {other:?}"),
            }
        }
        out
    }

    #[test]
    fn the_forms_callers_send_are_read() {
        let day = 1_767_225_600_000_000;
        for (text, want) in [
            ("2026-01-01T00:00:00Z", day),
            ("2026-01-01T00:00:00.000Z", day),
            ("2026-01-01 00:00:00+00", day),
            ("2026-01-01 00:00:00+00:00", day),
            ("2026-01-01 01:00:00+01", day),
            ("2025-12-31 16:00:00-08:00", day),
            ("2026-01-01", day),
            ("  2026-01-01\t", day),
            ("2026-01-01 00:00:00.1234567", day + 123_457),
            ("2026-01-01 00:00:00.0000015", day + 2),
            ("2026-01-01 00:00:00.0000005", day),
            ("2026-01-01 00:00:00.9999995", day + 1_000_000),
            ("2026-01-01 24:00:00", day + 86_400_000_000),
            ("2026-01-01 23:59:60", day + 86_400_000_000),
        ] {
            assert_eq!(parse_timestamptz(text).unwrap(), want, "{text}");
        }
    }

    #[test]
    fn a_bad_date_gets_postgres_own_error() {
        let err = |text: &str| {
            let e = parse_timestamptz(text).unwrap_err();
            (code_of(&e), e.message)
        };
        assert_eq!(
            err("2026-02-30"),
            (
                "22008",
                "date/time field value out of range: \"2026-02-30\"".to_string()
            )
        );
        assert_eq!(
            err("not-a-date"),
            (
                "22007",
                "invalid input syntax for type timestamp with time zone: \"not-a-date\""
                    .to_string()
            )
        );
        assert_eq!(
            err(""),
            (
                "22007",
                "invalid input syntax for type timestamp with time zone: \"\"".to_string()
            )
        );
        assert_eq!(
            err("2026-01-01 00:00:00+16:00"),
            (
                "22009",
                "time zone displacement out of range: \"2026-01-01 00:00:00+16:00\"".to_string()
            )
        );
        assert_eq!(
            err("294277-01-01 00:00:00"),
            (
                "22008",
                "timestamp out of range: \"294277-01-01 00:00:00\"".to_string()
            )
        );
    }

    #[test]
    fn a_nel_is_not_white_space_and_a_nul_is_refused() {
        // Postgres skips C-locale white space only: U+0085 is part of the text, so the text is not a timestamp.
        let nel = "\u{85}2026-01-01T00:00:00Z";
        let e = parse_timestamptz(nel).unwrap_err();
        assert_eq!(
            (code_of(&e), e.message),
            (
                "22007",
                format!("invalid input syntax for type timestamp with time zone: \"{nel}\"")
            )
        );
        for text in [
            "2026-01-01T00:00:00Z\u{85}",
            "2026-01-01\u{a0}00:00:00",
            "\u{2003}2026-01-01",
            "now \u{e9}",
            "2026-02-30 \u{e9}",
        ] {
            let e = parse_timestamptz(text).unwrap_err();
            assert_eq!(code_of(&e), "22007", "{text:?}");
        }
        let e = parse_timestamptz("2026-01-01\0").unwrap_err();
        assert_eq!(
            (code_of(&e), e.message.as_str()),
            ("22021", "invalid byte sequence for encoding \"UTF8\": 0x00")
        );
    }

    #[test]
    fn a_form_not_modeled_is_refused_by_name() {
        for text in [
            "now",
            "Infinity",
            "epoch",
            "2026-01-01 00:00:00 PST",
            "Jan 5 2026",
            "4714-11-23 BC",
        ] {
            assert_eq!(
                parse_timestamptz(text).unwrap_err().code,
                UNMODELED_INPUT,
                "{text}"
            );
        }
    }
}
