//! The claim fingerprints of the fact withdrawal ledger: Postgres `gbrain_fact_fingerprint` and
//! `gbrain_fact_fingerprint_v1` (src/core/facts/withdrawal-schema.ts) as Rust functions, plus the
//! hashes the same functions give on a Postgres brain on glibc `en_US.utf8`.
//!
//! A copy of the facts family's fingerprint (facts.rs on the facts-sites line), which this base
//! does not have yet. The two copies merge into one when both lines meet.

use sha2::{Digest, Sha256};

/// Code points Postgres `lower()` leaves alone that Rust's `char::to_lowercase` maps (the two
/// Unicode tables differ). Probed on PGLite.
const LOWER_KEEP: [(u32, u32); 41] = [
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
    (0xFEFF, 0xFEFF),
];

/// Postgres `lower()` of one code point: one code point out, the first of the full mapping
/// ('İ' gives 'i').
pub(crate) fn pg_lower_char(c: char) -> char {
    let cp = c as u32;
    if LOWER_KEEP.iter().any(|&(lo, hi)| (lo..=hi).contains(&cp)) {
        return c;
    }
    c.to_lowercase().next().unwrap_or(c)
}

/// `[[:space:]]` in a Postgres regular expression.
pub(crate) fn pg_space(c: char) -> bool {
    matches!(c as u32, 9..=13 | 32 | 133 | 8192..=8198 | 8200..=8202 | 8232 | 8233 | 8287 | 12288)
}

/// Characters `gbrain_fact_normalize` turns into a space (`FINGERPRINT_PUNCTUATION`).
const FINGERPRINT_PUNCTUATION: &str = "!\"$%&'()*,-/:;<=>?@[\\]^_`{|}~\u{2018}\u{2019}\u{201a}\u{201c}\u{201d}\u{201e}\u{00ab}\u{00bb}\u{2039}\u{203a}\u{2013}\u{2014}\u{2015}\u{2026}\u{00b7}\u{2022}\u{00a1}\u{00bf}";

/// `gbrain_fact_normalize(text)`: lower-case, punctuation and whitespace runs to one space, a
/// sentence-ending dot dropped, trimmed.
pub(crate) fn fact_normalize(text: &str) -> String {
    normalize_with(text, pg_space, pg_lower_char)
}

/// `[[:space:]]` of a Postgres brain on glibc `en_US.utf8`, probed on Postgres 16: [`pg_space`] without U+0085, with
/// U+1680.
fn en_us_space(c: char) -> bool {
    (c != '\u{85}' && pg_space(c)) || c == '\u{1680}'
}

/// [`en_us_space`] without U+1680, for a claim that holds no U+0085. The locale's hash of `X\u{1680}Y` is the current
/// hash of `X Y`, so a ledger row under it may be that spelling's, and matching it would withdraw a claim the PGLite and
/// Postgres guards leave alone (the trunk's v353, test/engine-parity/fact-fingerprint-ambiguous.test.ts). A claim that
/// holds U+0085 keeps it in the locale's hash, which no current fingerprint equals, so there U+1680 folds as the locale does.
fn en_us_space_keeping_ogham(c: char) -> bool {
    c != '\u{85}' && pg_space(c)
}

/// `gbrain_fact_fingerprint_v2(text)` of a Postgres brain on glibc `en_US.utf8`, the oracle the embedding-scan tests pin to a
/// Postgres 16 hash: the fingerprint before v353, which folded whitespace and `lower()` by the locale, where it differs from every
/// current fingerprint (the claim keeps U+0085, which the current fold always folds); `None` otherwise, as on PGLite.
/// The store matches it through [`withdrawal_fingerprints`] (the same hash is its first `en_US.utf8` entry for such a
/// claim), so only the tests call this.
#[cfg(test)]
pub(crate) fn fact_fingerprint_v2(text: &str) -> Option<String> {
    text.contains('\u{85}')
        .then(|| hex(&normalize_with(text, en_us_space, en_us_lower_char)))
}

/// Code points in [`LOWER_KEEP`] that `lower()` on glibc `en_US.utf8` still maps, as Rust's `char::to_lowercase` does
/// (probed on Postgres 16, glibc 2.39: 69 code points, for example U+24B6 to U+24D0).
const EN_US_LOWERED: [(u32, u32); 13] = [
    (0x24B6, 0x24CF),
    (0x2C2F, 0x2C2F),
    (0xA7C0, 0xA7C0),
    (0xA7C7, 0xA7C7),
    (0xA7C9, 0xA7C9),
    (0xA7D0, 0xA7D0),
    (0xA7D6, 0xA7D6),
    (0xA7D8, 0xA7D8),
    (0xA7F5, 0xA7F5),
    (0x10570, 0x1057A),
    (0x1057C, 0x1058A),
    (0x1058C, 0x10592),
    (0x10594, 0x10595),
];

fn en_us_lowered(c: char) -> bool {
    let cp = c as u32;
    EN_US_LOWERED
        .iter()
        .any(|&(lo, hi)| (lo..=hi).contains(&cp))
}

/// `lower()` of one code point on glibc `en_US.utf8`.
fn en_us_lower_char(c: char) -> char {
    if en_us_lowered(c) {
        return c.to_lowercase().next().unwrap_or(c);
    }
    pg_lower_char(c)
}

/// Whether a Postgres brain on glibc `en_US.utf8` can fingerprint `text` differently from this store: the text holds a
/// code point the two folds treat apart (U+0085, or one of [`EN_US_LOWERED`]; U+1680 alone does not count, see
/// [`en_us_space_keeping_ogham`]).
fn en_us_differs(text: &str) -> bool {
    text.chars().any(|c| c == '\u{85}' || en_us_lowered(c))
}

/// The fingerprints a Postgres brain on glibc `en_US.utf8` computes for `text` where they differ from `own`, the
/// store's fingerprints of `text`: `gbrain_fact_fingerprint` (the trunk's v353 renames it `gbrain_fact_fingerprint_v2`)
/// and `gbrain_fact_fingerprint_v1`, both of which fold by the locale. Empty when [`en_us_differs`] is false, as on
/// PGLite. A shadow seed copies a Postgres primary's ledger hashes as they are, so a seeded row can carry either.
fn en_us_beyond(text: &str, own: &[String]) -> Vec<String> {
    if !en_us_differs(text) {
        return Vec::new();
    }
    let space: fn(char) -> bool = if text.contains('\u{85}') {
        en_us_space
    } else {
        en_us_space_keeping_ogham
    };
    let mut out: Vec<String> = Vec::with_capacity(2);
    for h in [
        hex(&normalize_with(text, space, en_us_lower_char)),
        hex(&collapse_with(text, space, en_us_lower_char)),
    ] {
        if !own.contains(&h) && !out.contains(&h) {
            out.push(h);
        }
    }
    out
}

/// Every withdrawal ledger hash that names `text`: [`fact_fingerprint`], [`fact_fingerprint_v1`] and the `en_US.utf8`
/// hashes of [`en_us_beyond`], once each. The write-time guard ([`withdrawals_of`]) and the withdrawn checks of repair,
/// label repair and open facts ([`withdrawn_claim`]) and `listUnwithdrawnFacts` match a ledger row on any of them,
/// as a primary matches its own fingerprints, so a claim forgotten on an `en_US.utf8` primary is saved expired here.
///
/// [`withdrawals_of`]: super::withdrawals::withdrawals_of
/// [`withdrawn_claim`]: super::withdrawals::withdrawn_claim
pub(crate) fn withdrawal_fingerprints(text: &str) -> Vec<String> {
    let mut out = vec![fact_fingerprint(text)];
    let v1 = fact_fingerprint_v1(text);
    if v1 != out[0] {
        out.push(v1);
    }
    let extra = en_us_beyond(text, &out);
    out.extend(extra);
    out
}

/// `gbrain_fact_normalize` with whitespace by `space` and `lower()` by `lower`.
fn normalize_with(text: &str, space: fn(char) -> bool, lower: fn(char) -> char) -> String {
    let mut spaced = String::with_capacity(text.len());
    let mut in_space = false;
    for c in text.chars().map(lower) {
        let c = if FINGERPRINT_PUNCTUATION.contains(c) {
            ' '
        } else {
            c
        };
        if space(c) {
            if !in_space {
                spaced.push(' ');
            }
            in_space = true;
        } else {
            spaced.push(c);
            in_space = false;
        }
    }
    // `\.(?=[. ]|$)` to a space, then `' +'` to one space, then btrim.
    let chars: Vec<char> = spaced.chars().collect();
    let mut out = String::with_capacity(spaced.len());
    let mut last_space = false;
    for (i, &c) in chars.iter().enumerate() {
        let c = if c == '.' && chars.get(i + 1).is_none_or(|n| *n == '.' || *n == ' ') {
            ' '
        } else {
            c
        };
        if c == ' ' {
            if !last_space {
                out.push(' ');
            }
            last_space = true;
        } else {
            out.push(c);
            last_space = false;
        }
    }
    out.trim_matches(' ').to_string()
}

/// `gbrain_fact_fingerprint(text)`: the sha256 hex of `gbrain_fact_normalize(text)`.
pub(crate) fn fact_fingerprint(text: &str) -> String {
    hex(&fact_normalize(text))
}

/// `gbrain_fact_fingerprint_v1(text)`: the sha256 hex of
/// `regexp_replace(lower(btrim(claim)), '[[:space:]]+', ' ', 'g')`. `btrim` trims only `' '`, and
/// nothing is trimmed after the collapse.
pub(crate) fn fact_fingerprint_v1(text: &str) -> String {
    hex(&collapse_with(text, pg_space, pg_lower_char))
}

/// The input of `gbrain_fact_fingerprint_v1` with whitespace by `space` and `lower()` by `lower`.
fn collapse_with(text: &str, space: fn(char) -> bool, lower: fn(char) -> char) -> String {
    let mut collapsed = String::with_capacity(text.len());
    let mut in_space = false;
    for c in text.trim_matches(' ').chars().map(lower) {
        if space(c) {
            if !in_space {
                collapsed.push(' ');
            }
            in_space = true;
        } else {
            collapsed.push(c);
            in_space = false;
        }
    }
    collapsed
}

fn hex(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn en_us_fingerprints(text: &str) -> Vec<String> {
        en_us_beyond(text, &[fact_fingerprint(text), fact_fingerprint_v1(text)])
    }

    #[test]
    fn a_claim_both_folds_treat_alike_has_only_the_stores_fingerprints() {
        for text in [
            "Acme raised 5M.",
            "  Acme\tRAISED  ",
            "x",
            "",
            "\u{1C89}\u{FEFF}",
        ] {
            assert!(en_us_fingerprints(text).is_empty(), "{text:?}");
            let mut own = vec![fact_fingerprint(text), fact_fingerprint_v1(text)];
            own.dedup();
            assert_eq!(withdrawal_fingerprints(text), own, "{text:?}");
        }
    }

    #[test]
    fn en_us_fingerprints_follow_the_locale_and_skip_the_stores_own_hashes() {
        // U+0085 folds here and stays on en_US. U+1680 stays here and folds on en_US, which the store does not follow.
        assert_eq!(
            en_us_fingerprints("Alpha\u{85}Beta."),
            vec![hex("alpha\u{85}beta"), hex("alpha\u{85}beta."),]
        );
        assert!(en_us_fingerprints("Alpha\u{1680}Beta.").is_empty());
        let mut own = vec![
            fact_fingerprint("Alpha\u{1680}Beta."),
            fact_fingerprint_v1("Alpha\u{1680}Beta."),
        ];
        own.dedup();
        assert_eq!(withdrawal_fingerprints("Alpha\u{1680}Beta."), own);
        assert_eq!(en_us_lower_char('\u{24B6}'), '\u{24D0}');
        assert_eq!(pg_lower_char('\u{24B6}'), '\u{24B6}');
        assert_eq!(en_us_lower_char('\u{1C89}'), '\u{1C89}');
        // A hash the store already computes is not listed again.
        let all = withdrawal_fingerprints("Alpha\u{85}Beta.");
        assert_eq!(all.len(), 4);
        assert_eq!(all[0], fact_fingerprint("Alpha\u{85}Beta."));
    }

    #[test]
    fn the_v2_fingerprint_is_one_of_the_withdrawal_fingerprints() {
        // The store matches the pre-v353 hash through `withdrawal_fingerprints`, so the test-only oracle must be inside it.
        for text in [
            "Alpha\u{85}Beta.",
            "  Acme\u{85}RAISED 5M.  ",
            "\u{85}",
            "Alpha\u{85}\u{24B6}Beta",
        ] {
            let v2 = fact_fingerprint_v2(text).expect(text);
            assert!(withdrawal_fingerprints(text).contains(&v2), "{text:?}");
        }
        assert_eq!(fact_fingerprint_v2("Acme raised 5M."), None);
    }
}
