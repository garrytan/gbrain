//! How JavaScript writes a number and a JSON value, for the places where the store must count or print the same
//! bytes the TypeScript engines do (`String(n)` and `JSON.stringify`).
//!
//! `serde_json` writes a number its own way: a whole float gets a `.0` (`10000000000.0`), and a small or large one
//! takes the exponent form at other places than JavaScript does (`1e-6` against `0.000001`, `1e16` against
//! `10000000000000000`). The shortest round-trip digits are the same in both, so the digits come from `serde_json` and
//! the layout is the ECMAScript `Number::toString` one, whatever form `serde_json` printed them in.
//! `js_number_cases.tsv` holds what JavaScript printed for each of the test's numbers (written by `String(n)`,
//! pinned by `test/rust-js-number-cases.test.ts`).

use serde_json::Value;

/// `String(value)`: `NaN`, `Infinity`, `-Infinity`, `0` for either zero, else the shortest digits laid out by
/// ECMAScript `Number::toString`.
pub(crate) fn js_number_text(value: f64) -> String {
    if value.is_nan() {
        return "NaN".to_string();
    }
    if value.is_infinite() {
        return if value > 0.0 { "Infinity" } else { "-Infinity" }.to_string();
    }
    if value == 0.0 {
        return "0".to_string();
    }
    let printed = serde_json::to_string(&value.abs()).unwrap_or_default();
    let (mantissa, exponent) = match printed.split_once(['e', 'E']) {
        Some((m, e)) => (m, e.trim_start_matches('+').parse::<i64>().unwrap_or(0)),
        None => (printed.as_str(), 0),
    };
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let all = format!("{whole}{fraction}");
    let leading = all.len() - all.trim_start_matches('0').len();
    let digits = all.trim_matches('0');
    // The value is 0.<digits> * 10^n.
    let n = whole.len() as i64 + exponent - leading as i64;
    let k = digits.len() as i64;
    let sign = if value < 0.0 { "-" } else { "" };
    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let e = n - 1;
        let exp = format!("e{}{}", if e < 0 { '-' } else { '+' }, e.abs());
        if k == 1 {
            format!("{digits}{exp}")
        } else {
            format!("{}.{}{exp}", &digits[..1], &digits[1..])
        }
    };
    format!("{sign}{body}")
}

/// The bytes `String(value)` has: the digit count of a whole number under 1e15, else the text's length.
fn js_number_len(value: f64) -> usize {
    if value.fract() == 0.0 && value.abs() < 1e15 {
        let whole = value.abs() as u64;
        let digits = whole.checked_ilog10().map_or(1, |log| log as usize + 1);
        return digits + usize::from(value < 0.0 && whole != 0);
    }
    js_number_text(value).len()
}

/// The bytes `JSON.stringify(value)` writes for a value the engine received from JavaScript (every number a double).
/// A string is escaped as `JSON.stringify` does (`"` `\` and the control characters; U+2028, U+2029 and DEL stay raw).
pub(crate) fn js_json_len(value: &Value) -> usize {
    match value {
        Value::Null => 4,
        Value::Bool(b) => {
            if *b {
                4
            } else {
                5
            }
        }
        Value::Number(n) => n.as_f64().map_or(4, js_number_len),
        Value::String(s) => js_string_len(s),
        Value::Array(items) => {
            2 + items.iter().map(js_json_len).sum::<usize>() + items.len().saturating_sub(1)
        }
        Value::Object(map) => {
            2 + map
                .iter()
                .map(|(key, item)| js_string_len(key) + 1 + js_json_len(item))
                .sum::<usize>()
                + map.len().saturating_sub(1)
        }
    }
}

/// The bytes of a JSON string literal with its quotes.
fn js_string_len(text: &str) -> usize {
    2 + text
        .chars()
        .map(|c| match c {
            '"' | '\\' | '\u{8}' | '\u{c}' | '\n' | '\r' | '\t' => 2,
            c if c < ' ' => 6,
            c => c.len_utf8(),
        })
        .sum::<usize>()
}

#[cfg(test)]
mod tests {
    use super::*;

    const CASES: &str = include_str!("js_number_cases.tsv");

    /// Each line is the f64's bits in hex, a tab, and the text JavaScript's `String(n)` gave it.
    fn cases() -> impl Iterator<Item = (f64, &'static str)> {
        CASES
            .lines()
            .filter(|l| !l.is_empty() && !l.starts_with('#'))
            .map(|line| {
                let (bits, text) = line.split_once('\t').unwrap();
                (f64::from_bits(u64::from_str_radix(bits, 16).unwrap()), text)
            })
    }

    #[test]
    fn prints_every_number_as_javascript_does() {
        let mut seen = 0;
        for (value, text) in cases() {
            assert_eq!(js_number_text(value), text, "bits {:016x}", value.to_bits());
            assert_eq!(js_number_len(value), text.len(), "length of {text}");
            let json = Value::from(vec![Value::Number(
                serde_json::Number::from_f64(value).unwrap(),
            )]);
            assert_eq!(js_json_len(&json), text.len() + 2, "array of {text}");
            seen += 1;
        }
        assert!(seen > 350, "only {seen} cases");
    }

    /// A double exactly halfway between two shortest texts: JavaScript takes the even last digit. The texts are what
    /// `String(n)` printed in Node for each double's bits. A subnormal cannot sit on such a tie (its exact decimal
    /// expansion runs to hundreds of digits), so the two subnormal rows are boundary controls, not ties.
    #[test]
    fn a_halfway_tie_takes_the_even_digit_as_javascript_does() {
        let cases: [(u64, &str); 8] = [
            (0x42d6_bcc4_1e90_0008, "100000000000000.12"),
            (0x42d6_bcc4_1e90_0018, "100000000000000.38"),
            (0x42d6_bcc4_1e90_0028, "100000000000000.62"),
            (0x42d6_bcc4_1e90_0038, "100000000000000.88"),
            (0xc2d6_bcc4_1e90_0008, "-100000000000000.12"),
            (0xc2d6_bcc4_1e90_0018, "-100000000000000.38"),
            (0x0000_0000_0000_0001, "5e-324"),
            (0x000f_ffff_ffff_ffff, "2.225073858507201e-308"),
        ];
        for (bits, text) in cases {
            let value = f64::from_bits(bits);
            assert_eq!(js_number_text(value), text, "bits {bits:016x}");
            assert_eq!(js_number_len(value), text.len(), "length of {text}");
        }
    }

    #[test]
    fn counts_json_strings_and_containers_as_stringify_does() {
        // The lengths are those of `Buffer.byteLength(JSON.stringify(value))` in Bun.
        let json: Value = serde_json::from_str(
            r#"{"a":[1,2.5,"x\u0000y\u007f\u2028é😀\"\\\n/"],"b":null,"c":true,"d":{}}"#,
        )
        .unwrap();
        assert_eq!(js_json_len(&json), 66);
        assert_eq!(
            js_json_len(&serde_json::json!([1e21, 0.1, 10000000000.0])),
            23
        );
        assert_eq!(js_json_len(&Value::Array(Vec::new())), 2);
        assert_eq!(js_json_len(&Value::Bool(false)), 5);
    }
}
