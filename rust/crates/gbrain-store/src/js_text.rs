//! JavaScript's idea of whitespace and blank text.
//!
//! Rust's `str::trim` and `char::is_whitespace` use the Unicode `White_Space` property, which
//! differs from JavaScript's `String.prototype.trim` in two places: it counts U+0085 (next line)
//! as space, and it does not count U+FEFF (byte-order mark). Wherever the TypeScript engines
//! trim, or call a body blank with `isBlankBody` (`src/core/utils.ts`), the Rust engine must use
//! this module so the same text is blank on every engine.
//!
//! A site that mirrors a Postgres cast or `btrim` rather than a JavaScript call has its own
//! rule and must not use this module.

/// The characters JavaScript's `trim` strips (ECMAScript WhiteSpace and LineTerminator), as
/// inclusive ranges. `test/rust-js-whitespace-pin.test.ts` parses these rows and compares them
/// with the running JavaScript engine over every code point, so keep one range per line.
const JS_WHITESPACE: &[(u32, u32)] = &[
    (0x0009, 0x000D),
    (0x0020, 0x0020),
    (0x00A0, 0x00A0),
    (0x1680, 0x1680),
    (0x2000, 0x200A),
    (0x2028, 0x2029),
    (0x202F, 0x202F),
    (0x205F, 0x205F),
    (0x3000, 0x3000),
    (0xFEFF, 0xFEFF),
];

/// Whether JavaScript's `trim` strips `c`.
pub(crate) fn is_js_whitespace(c: char) -> bool {
    let c = c as u32;
    JS_WHITESPACE
        .iter()
        .any(|&(low, high)| (low..=high).contains(&c))
}

/// `value.trim()` as JavaScript computes it.
pub(crate) fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_whitespace)
}

/// `isBlankBody` and `value.trim() === ''`: nothing is left after JavaScript's trim.
pub(crate) fn is_js_blank(s: &str) -> bool {
    js_trim(s).is_empty()
}

/// `value.trim().toLowerCase()` as JavaScript computes it.
pub(crate) fn js_trim_lowercase(s: &str) -> String {
    js_trim(s).to_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table_chars() -> Vec<char> {
        JS_WHITESPACE
            .iter()
            .flat_map(|&(low, high)| low..=high)
            .filter_map(char::from_u32)
            .collect()
    }

    #[test]
    fn the_table_is_the_twenty_five_javascript_whitespace_characters() {
        assert_eq!(table_chars().len(), 25);
    }

    #[test]
    fn every_char_is_judged_by_the_table() {
        let listed = table_chars();
        for code in 0..=0x10FFFFu32 {
            let Some(c) = char::from_u32(code) else {
                continue;
            };
            assert_eq!(is_js_whitespace(c), listed.contains(&c), "U+{code:04X}");
        }
    }

    #[test]
    fn rust_whitespace_differs_from_javascript_only_at_next_line_and_byte_order_mark() {
        let mut differing = Vec::new();
        for code in 0..=0x10FFFFu32 {
            let Some(c) = char::from_u32(code) else {
                continue;
            };
            if c.is_whitespace() != is_js_whitespace(c) {
                differing.push(code);
            }
        }
        assert_eq!(differing, vec![0x0085, 0xFEFF]);
    }

    #[test]
    fn js_trim_removes_exactly_the_javascript_whitespace_set() {
        for c in table_chars() {
            assert_eq!(
                js_trim(&format!("{c}x{c}")),
                "x",
                "U+{:04X} is trimmed",
                c as u32
            );
        }
        // U+0085 and U+180E are not JavaScript whitespace, U+200B is a zero-width space.
        for c in ['\u{0085}', '\u{180E}', '\u{200B}'] {
            let kept = format!("{c}x{c}");
            assert_eq!(js_trim(&kept), kept, "U+{:04X} is kept", c as u32);
        }
    }

    #[test]
    fn blank_means_nothing_left_after_a_javascript_trim() {
        for blank in ["", " ", "\u{feff}", " \u{feff}\n", "\u{a0}\u{2028}\u{3000}"] {
            assert!(is_js_blank(blank), "{blank:?} is blank");
        }
        for content in ["\u{85}", "\u{200b}", "\u{180e}", " x "] {
            assert!(!is_js_blank(content), "{content:?} is content");
        }
    }

    #[test]
    fn trim_lowercase_trims_then_lowercases() {
        assert_eq!(js_trim_lowercase("\u{feff} Meeting\u{a0}"), "meeting");
    }
}
