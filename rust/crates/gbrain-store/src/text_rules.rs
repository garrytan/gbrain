//! Text rules the store copies from Postgres and JavaScript, in one place (core domain, so every
//! domain imports it). Each function says which behavior it mirrors and why it differs from a
//! neighbor that looks alike.
//!
//! - Postgres: [`pg_lower_char`] / [`pg_lower`] (`lower()` on PGLite) and [`is_pg_space`]
//!   (`[[:space:]]`).
//! - JavaScript: [`is_edge_space`] / [`js_trim`] (`String.prototype.trim`), [`utf16_cmp`] (default
//!   string order), [`js_number`] and [`js_number_plain`] (number to text).
//!
//! jsonb key order is [`crate::jsonb::key_cmp`], the one copy of that rule.
//!
//! [`NOT_LOWERCASED`] was checked against the Unicode version of the toolchain; the
//! `unicode_version_is_the_one_the_tables_were_checked_against` test fails when the toolchain moves.

use std::cmp::Ordering;

/// Code points that Rust's `char::to_lowercase` maps but the libc in the parity database does not
/// (newer Unicode additions and the circled capital letters). Inclusive ranges, sorted. Checked
/// against the Unicode version of the toolchain (the `unicode_version_is_the_one_the_tables_were_checked_against` test pins it).
const NOT_LOWERCASED: &[(u32, u32)] = &[
    (0x1C89, 0x1C89),
    (0x24B6, 0x24CF),
    (0x2C2F, 0x2C2F),
    (0xA7C0, 0xA7C0),
    (0xA7C7, 0xA7C7),
    (0xA7C9, 0xA7C9),
    (0xA7CB, 0xA7CC),
    (0xA7CE, 0xA7CE),
    (0xA7D0, 0xA7D0),
    (0xA7D2, 0xA7D2),
    (0xA7D4, 0xA7D4),
    (0xA7D6, 0xA7D6),
    (0xA7D8, 0xA7D8),
    (0xA7DA, 0xA7DA),
    (0xA7DC, 0xA7DD),
    (0xA7E2, 0xA7E2),
    (0xA7F5, 0xA7F5),
    (0xAB6C, 0xAB6D),
    (0x10570, 0x1057A),
    (0x1057C, 0x1058A),
    (0x1058C, 0x10592),
    (0x10594, 0x10595),
    (0x10D50, 0x10D65),
    (0x16EA0, 0x16EB8),
    (0x1DF40, 0x1DF40),
    (0x1DF48, 0x1DF48),
    (0x1DF4A, 0x1DF4A),
    (0x1DF4D, 0x1DF4D),
    (0x1DF51, 0x1DF51),
    (0x1DF68, 0x1DF68),
    (0x1DF6A, 0x1DF6A),
    (0x1DF6C, 0x1DF6C),
    (0x1DF6E, 0x1DF6E),
    (0x1DF72, 0x1DF72),
    (0x1DF74, 0x1DF74),
    (0x1DF76, 0x1DF76),
    (0x1DF78, 0x1DF78),
    (0x1DF7A, 0x1DF7A),
    (0x1DF7C, 0x1DF7C),
    (0x1DF7E, 0x1DF7E),
];

/// Postgres `lower()` of one character on PGLite (PostgreSQL 18, `C.UTF-8` ctype, `towlower`):
/// one character out, the first of Rust's full lowercase mapping (`İ` gives `i`, not `i` plus a
/// combining dot), and a code point in [`NOT_LOWERCASED`] stays as it is. There are no
/// multi-character mappings and no final-sigma rule. ASCII takes a fast path.
///
/// Postgres on glibc `en_US.utf8` maps 13 of the table's ranges differently; the withdrawal
/// fingerprint keeps that fold as `en_us_lower_char` (trust/fingerprint.rs).
pub(crate) fn pg_lower_char(c: char) -> char {
    if c.is_ascii() {
        return c.to_ascii_lowercase();
    }
    let cp = c as u32;
    let kept = NOT_LOWERCASED
        .binary_search_by(|&(lo, hi)| {
            if hi < cp {
                Ordering::Less
            } else if lo > cp {
                Ordering::Greater
            } else {
                Ordering::Equal
            }
        })
        .is_ok();
    if kept {
        return c;
    }
    c.to_lowercase().next().unwrap_or(c)
}

/// Postgres `lower(text)` on PGLite: [`pg_lower_char`] on every character.
pub(crate) fn pg_lower(text: &str) -> String {
    if text.is_ascii() {
        return text.to_ascii_lowercase();
    }
    text.chars().map(pg_lower_char).collect()
}

/// `[[:space:]]` in a Postgres regular expression as PGLite reads it (`iswspace` of its libc under
/// `C.UTF-8`): U+0009..=U+000D, U+0020, U+0085, U+2000..=U+2006, U+2008..=U+200A, U+2028, U+2029,
/// U+205F and U+3000. Unlike JavaScript's `\s` it holds U+0085 and not U+00A0, U+1680, U+2007,
/// U+202F or U+FEFF. Postgres on glibc also counts U+1680, and glibc `en_US.utf8` drops U+0085
/// (`en_us_space`, trust/fingerprint.rs).
pub(crate) fn is_pg_space(c: char) -> bool {
    matches!(
        c as u32,
        9..=13 | 32 | 133 | 8192..=8198 | 8200..=8202 | 8232 | 8233 | 8287 | 12288
    )
}

/// Whether JavaScript's `String.prototype.trim` strips `c` (WhiteSpace and LineTerminator):
/// U+0009..=U+000D, U+0020, U+00A0, U+1680, U+2000..=U+200A, U+2028, U+2029, U+202F, U+205F,
/// U+3000 and U+FEFF. U+0085 is not in it (JavaScript does not trim NEL, while [`is_pg_space`]
/// holds it).
///
/// It is also the set `edgeTrimSql` gives Postgres `btrim(x, set)` on a UTF-8 database
/// (`EDGE_WHITESPACE`, src/core/edge-whitespace.ts, held equal to what `trim` strips), so the
/// store's SQL-twin trims use it too. Plain `btrim(x)` strips U+0020 only.
pub(crate) fn is_edge_space(c: char) -> bool {
    matches!(
        c,
        '\u{9}'..='\u{d}'
            | ' '
            | '\u{a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

/// JavaScript `String.prototype.trim`: both ends stripped of [`is_edge_space`] characters.
pub(crate) fn js_trim(text: &str) -> &str {
    text.trim_matches(is_edge_space)
}

/// JavaScript's default string order (`a < b`, `Array.prototype.sort()` with no comparator): by
/// UTF-16 code unit. It differs from Rust's byte order on supplementary characters, which sort
/// before U+E000..=U+FFFF here (their surrogates are U+D800..=U+DFFF).
pub(crate) fn utf16_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// The text JavaScript gives a number (`String(n)`), for a message that names one: `NaN`,
/// `Infinity`, `-Infinity`, an exponent form (`1e-7`, `1.5e+21`) below 1e-6 and from 1e21, else
/// plain digits. It differs from JavaScript in two known cases: negative zero prints `-0` (JavaScript
/// prints `0`), and where two shortest decimals name the same double Rust may pick the other one
/// (`2813227656115.5313` for JavaScript's `2813227656115.5312`).
pub(crate) fn js_number(value: f64) -> String {
    if value.is_nan() {
        "NaN".to_string()
    } else if value.is_infinite() {
        if value > 0.0 { "Infinity" } else { "-Infinity" }.to_string()
    } else if value != 0.0 && (value.abs() < 1e-6 || value.abs() >= 1e21) {
        let text = format!("{value:e}");
        match text.split_once('e') {
            Some((mantissa, exp)) if !exp.starts_with('-') => format!("{mantissa}e+{exp}"),
            _ => text,
        }
    } else {
        format!("{value}")
    }
}

/// A JavaScript number as `String(n)` prints it, for the facts warning texts, for the row numbers
/// those texts name: a whole number below 1e21 prints through `i128` and any other number through
/// Rust's plain `Display`. Unlike [`js_number`] it is right for negative zero, but it never uses
/// the exponent form, spells infinity `inf`, and prints a whole number above 2^53 with its exact
/// digits (`123456789012345683968`, where JavaScript prints `123456789012345680000`). Kept apart
/// from [`js_number`] so each call site keeps the text it had.
pub(crate) fn js_number_plain(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e21 {
        format!("{}", n as i128)
    } else {
        format!("{n}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fingerprint_fixture::{lower_mismatches, space_mismatches};

    #[test]
    fn unicode_version_is_the_one_the_tables_were_checked_against() {
        assert_eq!(
            char::UNICODE_VERSION,
            (18, 0, 0),
            "NOT_LOWERCASED was checked against Unicode 18.0.0 (the Rust 1.100.0 toolchain). The toolchain now \
             has another Unicode version: re-check the NOT_LOWERCASED table (and the keep table of \
             en_us_lowered in trust/fingerprint.rs) against PGLite, then update this expected value"
        );
    }

    #[test]
    fn the_not_lowercased_table_is_sorted_and_disjoint() {
        for w in NOT_LOWERCASED.windows(2) {
            assert!(w[0].0 <= w[0].1 && w[0].1 < w[1].0, "{w:x?}");
        }
        assert_eq!(NOT_LOWERCASED.len(), 40);
    }

    #[test]
    fn lower_and_the_space_class_match_pglite_on_every_code_point() {
        assert_eq!(lower_mismatches(pg_lower_char), Vec::<String>::new());
        assert_eq!(space_mismatches(is_pg_space), Vec::<String>::new());
    }

    #[test]
    fn pg_lower_follows_libc_not_newer_unicode() {
        assert_eq!(pg_lower("ÀÉÎ ABC ΣΑ İ"), "àéî abc σα i");
        assert_eq!(pg_lower("ΣΑΣ"), "σασ");
        assert_eq!(pg_lower("Ⓐ\u{A7C0}\u{1C89}"), "Ⓐ\u{A7C0}\u{1C89}");
        assert_eq!(pg_lower("ABC"), "abc");
        assert_eq!(pg_lower_char('\u{FEFF}'), '\u{FEFF}');
    }

    #[test]
    fn js_trim_strips_what_javascript_trim_strips() {
        let all = "\u{9}\u{a}\u{b}\u{c}\u{d} \u{a0}\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}\u{2007}\u{2008}\u{2009}\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
        assert_eq!(js_trim(&format!("{all}a b{all}")), "a b");
        assert_eq!(js_trim(all), "");
        assert_eq!(all.chars().count(), 25);
        assert!(all.chars().all(is_edge_space));
        // Not trimmed: NEL, the zero-width and mongolian separators, the line-separator controls, NUL.
        for c in [
            '\u{85}', '\u{200b}', '\u{180e}', '\u{1c}', '\u{0}', '\u{2060}', 'a',
        ] {
            assert!(!is_edge_space(c), "{c:?}");
        }
        assert_eq!(js_trim("\u{85}x\u{85}"), "\u{85}x\u{85}");
        assert_eq!(js_trim(" a\u{3000}b "), "a\u{3000}b");
        // Exactly the 25 characters, over every scalar value.
        assert_eq!(
            (0..=0x10FFFFu32)
                .filter_map(char::from_u32)
                .filter(|c| is_edge_space(*c))
                .count(),
            25
        );
    }

    #[test]
    fn utf16_order_puts_a_supplementary_character_before_a_high_bmp_one() {
        assert_eq!(utf16_cmp("\u{10000}", "\u{ffff}"), Ordering::Less);
        assert_eq!("\u{10000}".cmp("\u{ffff}"), Ordering::Greater);
        assert_eq!(utf16_cmp("a", "b"), Ordering::Less);
        assert_eq!(utf16_cmp("ab", "a"), Ordering::Greater);
        assert_eq!(utf16_cmp("", ""), Ordering::Equal);
    }

    /// One row of tests/fixtures/js_numbers.json: the double (by its bits) and the text this
    /// JavaScript runtime prints for `String(n)`, written by rust/scripts/js-number-fixture.ts.
    #[derive(serde::Deserialize)]
    struct NumberRow {
        name: String,
        bits: String,
        text: String,
    }

    #[test]
    fn js_number_prints_every_row_of_the_javascript_table() {
        let rows: Vec<NumberRow> =
            serde_json::from_str(include_str!("../tests/fixtures/js_numbers.json")).unwrap();
        assert!(rows.len() > 400, "{} rows", rows.len());
        let wrong: Vec<String> = rows
            .iter()
            .filter_map(|row| {
                let value = f64::from_bits(u64::from_str_radix(&row.bits, 16).unwrap());
                let got = js_number(value);
                (got != row.text).then(|| format!("{} ({}): got {got}, JavaScript {}", row.name, row.bits, row.text))
            })
            .collect();
        assert_eq!(wrong, Vec::<String>::new());
    }

    #[test]
    fn js_number_prints_the_text_javascript_prints() {
        assert_eq!(js_number(101.5), "101.5");
        assert_eq!(js_number(1e-7), "1e-7");
        assert_eq!(js_number(1.5e21), "1.5e+21");
        assert_eq!(js_number(1e20), "100000000000000000000");
        assert_eq!(js_number(f64::NEG_INFINITY), "-Infinity");
        assert_eq!(js_number(f64::NAN), "NaN");
        // JavaScript's `String(-0)` is "0".
        assert_eq!(js_number(-0.0), "0");
        assert_eq!(js_number(7.0), "7");
        assert_eq!(js_number(1e21), "1e+21");
        assert_eq!(js_number(1e-6), "0.000001");
        assert_eq!(js_number(f64::INFINITY), "Infinity");
        // A whole number past 2^53 prints its shortest digits, then zeros, not its exact value.
        assert_eq!(js_number(123456789012345680000.0), "123456789012345680000");
    }
}
