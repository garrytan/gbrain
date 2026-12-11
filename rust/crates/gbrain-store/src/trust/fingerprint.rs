//! The claim fingerprints of the fact withdrawal ledger: Postgres `gbrain_fact_fingerprint` and
//! `gbrain_fact_fingerprint_v1` (src/core/facts/withdrawal-schema.ts) as Rust functions, plus the
//! hashes the same functions give on a Postgres brain on glibc `en_US.utf8`.
//!
//! WithdrawalMatcher selects one validated store fold for ledger lookup and backing identity.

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
/// sentence-ending dot dropped, trimmed. Private: store code folds a claim only through
/// [`WithdrawalMatcher`], so a seeded store never mixes folds.
fn fact_normalize(text: &str) -> String {
    normalize_with(text, pg_space, pg_lower_char)
}

/// `[[:space:]]` of a Postgres brain on glibc `en_US.utf8`, probed on Postgres 16: [`pg_space`] without U+0085, with
/// U+1680.
fn en_us_space(c: char) -> bool {
    (c != '\u{85}' && pg_space(c)) || c == '\u{1680}'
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

/// Fingerprint semantics fixed by the store's validated seed context.
///
/// Current and v1 are versions
/// within ONE fold. A hash from another fold is never evidence of claim identity.
#[derive(Debug, Clone, Copy)]
pub(crate) struct WithdrawalMatcher {
    context: crate::withdrawal_context::SeedFingerprintContext,
}

impl WithdrawalMatcher {
    pub(crate) fn load(read: &dyn crate::kv::KvRead) -> crate::Result<Self> {
        Ok(Self {
            context: crate::withdrawal_context::context(read)?,
        })
    }

    pub(crate) fn normalize(&self, text: &str) -> String {
        match self.context {
            crate::withdrawal_context::SeedFingerprintContext::Native => fact_normalize(text),
            crate::withdrawal_context::SeedFingerprintContext::EnUs => {
                normalize_with(text, en_us_space, en_us_lower_char)
            }
        }
    }

    pub(crate) fn current(&self, text: &str) -> String {
        hex(&self.normalize(text))
    }

    pub(crate) fn hashes(&self, text: &str) -> Vec<String> {
        let current = self.current(text);
        let legacy = self.legacy(text);
        let mut hashes = vec![current];
        if legacy != hashes[0] {
            hashes.push(legacy);
        }
        hashes
    }

    pub(crate) fn legacy(&self, text: &str) -> String {
        match self.context {
            crate::withdrawal_context::SeedFingerprintContext::Native => fact_fingerprint_v1(text),
            crate::withdrawal_context::SeedFingerprintContext::EnUs => {
                hex(&collapse_with(text, en_us_space, en_us_lower_char))
            }
        }
    }

    /// The ledger keys of a lookup: the claim's own hashes, or the caller's digest only when it
    /// gives no claim text. A digest from another fold never joins this fold's keys.
    pub(crate) fn lookup_hashes(&self, text: &str, supplied: &str) -> Vec<String> {
        if text.is_empty() {
            return vec![supplied.to_owned()];
        }
        self.hashes(text)
    }

    /// `lower(text)` in this store's fold: the text a discovery `LIKE` pattern is matched against.
    pub(crate) fn lower(&self, text: &str) -> String {
        match self.context {
            crate::withdrawal_context::SeedFingerprintContext::Native => {
                text.chars().map(pg_lower_char).collect()
            }
            crate::withdrawal_context::SeedFingerprintContext::EnUs => {
                text.chars().map(en_us_lower_char).collect()
            }
        }
    }

    /// `lower(text)` as a derivation purge's SQL prefilter sees it: PGLite's case table on a native store, and the
    /// seed's `en_US.utf8` fold on an en-US store, the fold its claim forms and patterns were made in.
    pub(crate) fn derivation_lower(&self, text: &str) -> String {
        match self.context {
            crate::withdrawal_context::SeedFingerprintContext::Native => {
                crate::cli_reads::pg_text::pg_lower(text)
            }
            crate::withdrawal_context::SeedFingerprintContext::EnUs => {
                text.chars().map(en_us_lower_char).collect()
            }
        }
    }

    /// `factFingerprintV2Sql(text)` of a Postgres brain on glibc `en_US.utf8`: the fingerprint before v353, which folded
    /// whitespace and `lower()` by the locale. A purge of a claim also redacts the events a shadow seed or a restore copied
    /// under it from such a brain, whatever fold this store keeps; it differs from [`Self::current`] only where the two folds treat
    /// a character apart (U+0085, U+1680 or one of [`EN_US_LOWERED`]).
    pub(crate) fn locale_v2(&self, text: &str) -> String {
        hex(&normalize_with(text, en_us_space, en_us_lower_char))
    }

    pub(crate) fn same_claim(&self, a: &str, b: &str) -> bool {
        self.normalize(a) == self.normalize(b)
    }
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
#[cfg(test)]
fn fact_fingerprint(text: &str) -> String {
    hex(&fact_normalize(text))
}

/// `gbrain_fact_fingerprint_v1(text)`: the sha256 hex of
/// `regexp_replace(lower(btrim(claim)), '[[:space:]]+', ' ', 'g')`. `btrim` trims only `' '`, and
/// nothing is trimmed after the collapse.
fn fact_fingerprint_v1(text: &str) -> String {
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

/// The native fold, for tests that pin the SQL functions. Production code has no route to it.
#[cfg(test)]
pub(crate) mod native {
    pub(crate) fn fact_normalize(text: &str) -> String {
        super::fact_normalize(text)
    }
    pub(crate) fn fact_fingerprint(text: &str) -> String {
        super::fact_fingerprint(text)
    }
    pub(crate) fn fact_fingerprint_v1(text: &str) -> String {
        super::fact_fingerprint_v1(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::withdrawal_context::SeedFingerprintContext;

    #[test]
    fn effective_fold_never_unions_cross_fold_claims() {
        let native = WithdrawalMatcher {
            context: SeedFingerprintContext::Native,
        };
        let seeded = WithdrawalMatcher {
            context: SeedFingerprintContext::EnUs,
        };
        assert!(!native.same_claim("Alpha Beta", "Alpha\u{1680}Beta"));
        assert!(!native.same_claim("Ⓐ", "ⓐ"));
        assert!(seeded.same_claim("Alpha Beta", "Alpha\u{1680}Beta"));
        assert!(seeded.same_claim("Ⓐ", "ⓐ"));
        assert!(!seeded.same_claim("Alpha\u{85}Beta.", "Alpha\u{1680}Beta."));
        assert_eq!(
            seeded.current("Alpha\u{85}Beta."),
            "aa0ba198c62bb24a1ec70caff7f8a53d7e423117ac7cb452e1d5e77251bba9ec"
        );
        assert_eq!(
            seeded.hashes("Alpha\u{85}Beta.")[1],
            "1307b1a4c5c4075976f02e9a9e958d15637aef9411454ed9b48008db1507d28d"
        );
        assert!(seeded.same_claim("Alpha\u{85}Beta.", "Alpha\u{85}Beta"));
    }
}
