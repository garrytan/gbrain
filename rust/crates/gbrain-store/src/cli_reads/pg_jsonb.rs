//! Postgres's `jsonb::text` of a JSON text, read from the text itself: `jsonb` stores a number as
//! `numeric`, which keeps the digits and the scale of the literal (`1.0`, `1.50`, `100e-2` prints
//! `1.00`, `1e2` prints `100`), where a `serde_json::Value` keeps only an `f64` (`1`, `1.5`, `1`).
//! A text scrub that matches needles in `lower(column::text)` must see the digits Postgres prints,
//! so the generation ledger (generations.rs) and each seeded jsonb column (`jsonb_exact.rs`) keep
//! this text beside the value they store.
//!
//! The rest is the jsonb form `pg_text::jsonb_text` also prints: object keys by (length, bytes)
//! with the last of duplicate keys kept, `", "` and `": "` separators, strings escaped as JSON.

use serde_json::Value;

/// A JSON value as `jsonb` holds it; a number is its `numeric` text.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Jsonb {
    Null,
    Bool(bool),
    Number(String),
    String(String),
    Array(Vec<Jsonb>),
    Object(Vec<(String, Jsonb)>),
    /// A jsonb text saved as Postgres printed it, printed as written. It holds a value this
    /// reader does not take (a number past `numeric_text`'s range written before the writer
    /// refused one), so it is never built from parsed input.
    Saved(String),
}

impl Jsonb {
    /// `value::text` of the jsonb value.
    pub(crate) fn text(&self) -> String {
        let mut out = String::new();
        self.write(&mut out);
        out
    }

    /// `value->key` of a jsonb object: None for a missing key or a value that is not an object.
    pub(crate) fn get(&self, key: &str) -> Option<&Jsonb> {
        match self {
            Jsonb::Object(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    fn write(&self, out: &mut String) {
        match self {
            Jsonb::Null => out.push_str("null"),
            Jsonb::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            Jsonb::Number(n) | Jsonb::Saved(n) => out.push_str(n),
            Jsonb::String(s) => out.push_str(&Value::String(s.clone()).to_string()),
            Jsonb::Array(items) => {
                out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push_str(", ");
                    }
                    item.write(out);
                }
                out.push(']');
            }
            Jsonb::Object(entries) => {
                out.push('{');
                for (i, (key, item)) in entries.iter().enumerate() {
                    if i > 0 {
                        out.push_str(", ");
                    }
                    out.push_str(&Value::String(key.clone()).to_string());
                    out.push_str(": ");
                    item.write(out);
                }
                out.push('}');
            }
        }
    }
}

/// The jsonb value of a JSON text, or None when the text is not JSON this reader takes (the caller
/// has parsed it already, so None means a number outside `numeric_text`'s range).
pub(crate) fn parse(text: &str) -> Option<Jsonb> {
    let mut parser = Parser {
        text,
        bytes: text.as_bytes(),
        at: 0,
    };
    let value = parser.value()?;
    parser.space();
    (parser.at == parser.bytes.len()).then_some(value)
}

/// The largest exponent Postgres's `numeric` input takes (`INT_MAX / 2`); a larger one overflows,
/// even on zero.
const MAX_EXPONENT: i64 = 1_073_741_823;
/// `NUMERIC_DSCALE_MAX`: the most fraction digits a `numeric` keeps.
const MAX_SCALE: i64 = 16_383;
/// The most digits before the point a `numeric` keeps: `NUMERIC_WEIGHT_MAX` (32767) + 1 base-10000
/// digits of 4 decimal digits each.
const MAX_WHOLE_DIGITS: i64 = 131_072;

/// The `numeric` text Postgres prints for a JSON number literal: every digit of the literal, the
/// point moved by the exponent, `max(0, fraction digits - exponent)` fraction digits, no leading
/// zeros, and no sign on zero. None for text that is not a JSON number, and for a number Postgres
/// refuses with "value overflows numeric format": an exponent past `MAX_EXPONENT`, more than
/// `MAX_SCALE` fraction digits, or more than `MAX_WHOLE_DIGITS` digits before the point.
pub(crate) fn numeric_text(literal: &str) -> Option<String> {
    let (negative, rest) = match literal.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, literal),
    };
    let (mantissa, exponent) = match rest.find(['e', 'E']) {
        Some(at) => (&rest[..at], rest[at + 1..].parse::<i64>().ok()?),
        None => (rest, 0),
    };
    let (int, frac) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let digits_only = |s: &str| s.bytes().all(|c| c.is_ascii_digit());
    // A signed range check: `exponent.abs()` overflows at `i64::MIN`.
    if int.is_empty()
        || !digits_only(int)
        || !digits_only(frac)
        || !(-MAX_EXPONENT..=MAX_EXPONENT).contains(&exponent)
    {
        return None;
    }
    let digits = format!("{int}{frac}");
    let point = int.len() as i64 + exponent;
    let scale = frac.len() as i64 - exponent;
    if scale > MAX_SCALE {
        return None;
    }
    let scale = scale.max(0) as usize;
    let zero = digits.bytes().all(|c| c == b'0');
    if zero {
        // Zero keeps only its scale, whatever its exponent, so nothing is built from the exponent.
        return Some(match scale {
            0 => "0".to_string(),
            _ => format!("0.{}", "0".repeat(scale)),
        });
    }
    let leading_zeros = digits.bytes().take_while(|&c| c == b'0').count() as i64;
    if point - leading_zeros > MAX_WHOLE_DIGITS {
        return None;
    }
    let (whole, fraction) = if point <= 0 {
        (
            "0".to_string(),
            format!("{}{digits}", "0".repeat(point.unsigned_abs() as usize)),
        )
    } else if point as usize >= digits.len() {
        (
            format!("{digits}{}", "0".repeat(point as usize - digits.len())),
            String::new(),
        )
    } else {
        (
            digits[..point as usize].to_string(),
            digits[point as usize..].to_string(),
        )
    };
    debug_assert_eq!(fraction.len(), scale);
    let whole = match whole.trim_start_matches('0') {
        "" => "0",
        trimmed => trimmed,
    };
    let mut out = String::with_capacity(whole.len() + scale + 2);
    if negative {
        out.push('-');
    }
    out.push_str(whole);
    if scale > 0 {
        out.push('.');
        out.push_str(&fraction);
    }
    Some(out)
}

struct Parser<'a> {
    text: &'a str,
    bytes: &'a [u8],
    at: usize,
}

impl Parser<'_> {
    fn space(&mut self) {
        while matches!(self.bytes.get(self.at), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }

    fn word(&mut self, word: &str, value: Jsonb) -> Option<Jsonb> {
        self.text[self.at..].starts_with(word).then(|| {
            self.at += word.len();
            value
        })
    }

    fn value(&mut self) -> Option<Jsonb> {
        self.space();
        match *self.bytes.get(self.at)? {
            b'n' => self.word("null", Jsonb::Null),
            b't' => self.word("true", Jsonb::Bool(true)),
            b'f' => self.word("false", Jsonb::Bool(false)),
            b'"' => self.string().map(Jsonb::String),
            b'[' => self.array(),
            b'{' => self.object(),
            b'-' | b'0'..=b'9' => self.number(),
            _ => None,
        }
    }

    fn string(&mut self) -> Option<String> {
        let start = self.at;
        self.at += 1;
        loop {
            match *self.bytes.get(self.at)? {
                b'\\' => self.at += 2,
                b'"' => {
                    self.at += 1;
                    break;
                }
                _ => self.at += 1,
            }
        }
        serde_json::from_str(self.text.get(start..self.at)?).ok()
    }

    fn number(&mut self) -> Option<Jsonb> {
        let start = self.at;
        while matches!(
            self.bytes.get(self.at),
            Some(b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9')
        ) {
            self.at += 1;
        }
        numeric_text(&self.text[start..self.at]).map(Jsonb::Number)
    }

    /// After `open`: `]` or `}` closes an empty list at once; otherwise each element, then `,` or the close.
    fn elements(
        &mut self,
        close: u8,
        mut element: impl FnMut(&mut Self) -> Option<()>,
    ) -> Option<()> {
        self.at += 1;
        self.space();
        if self.bytes.get(self.at) == Some(&close) {
            self.at += 1;
            return Some(());
        }
        loop {
            element(self)?;
            self.space();
            match *self.bytes.get(self.at)? {
                b',' => self.at += 1,
                c if c == close => {
                    self.at += 1;
                    return Some(());
                }
                _ => return None,
            }
        }
    }

    fn array(&mut self) -> Option<Jsonb> {
        let mut items = Vec::new();
        self.elements(b']', |p| {
            items.push(p.value()?);
            Some(())
        })?;
        Some(Jsonb::Array(items))
    }

    fn object(&mut self) -> Option<Jsonb> {
        let mut entries: Vec<(String, Jsonb)> = Vec::new();
        self.elements(b'}', |p| {
            p.space();
            if p.bytes.get(p.at) != Some(&b'"') {
                return None;
            }
            let key = p.string()?;
            p.space();
            if p.bytes.get(p.at) != Some(&b':') {
                return None;
            }
            p.at += 1;
            let value = p.value()?;
            // jsonb keeps the last value of a duplicate key.
            match entries.iter_mut().find(|(k, _)| *k == key) {
                Some(entry) => entry.1 = value,
                None => entries.push((key, value)),
            }
            Some(())
        })?;
        entries.sort_by(|a, b| {
            a.0.len()
                .cmp(&b.0.len())
                .then_with(|| a.0.as_bytes().cmp(b.0.as_bytes()))
        });
        Some(Jsonb::Object(entries))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_print_as_postgres_numeric_prints_them() {
        // Each pair is a JSON literal and `literal::jsonb::text` on Postgres 16 and PGLite.
        for (literal, text) in [
            ("1", "1"),
            ("1.0", "1.0"),
            ("1.50", "1.50"),
            ("1e2", "100"),
            ("1.0e2", "100"),
            ("100e-2", "1.00"),
            ("-0", "0"),
            ("-0.0", "0.0"),
            ("1e+21", "1000000000000000000000"),
            ("1.5e-7", "0.00000015"),
            ("0.5e1", "5"),
            ("007", "7"),
            ("-12.340", "-12.340"),
            (
                "123456789012345678901234567890",
                "123456789012345678901234567890",
            ),
        ] {
            assert_eq!(numeric_text(literal).as_deref(), Some(text), "{literal}");
        }
        assert_eq!(numeric_text("1e2000000"), None);
        assert_eq!(numeric_text(".5"), None);
    }

    #[test]
    fn numbers_past_postgres_numeric_range_are_refused() {
        // Each literal is where Postgres 16 starts or stops refusing it with "value overflows
        // numeric format"; the length is `length(literal::jsonb::text)` when Postgres takes it.
        let len = |literal: &str| numeric_text(literal).map(|t| t.len());
        assert_eq!(len("0e1000001"), Some(1));
        assert_eq!(len("0e1073741823"), Some(1));
        assert_eq!(len("0e1073741824"), None);
        assert_eq!(len("0e-1073741824"), None);
        assert_eq!(len("0.00e1000000"), Some(1));
        assert_eq!(len("0e-16383"), Some(16385));
        assert_eq!(len("0e-16384"), None);
        assert_eq!(len("0.0e-16382"), Some(16385));
        assert_eq!(len("0.0e-16383"), None);
        assert_eq!(len("1e-16383"), Some(16385));
        assert_eq!(len("1e-16384"), None);
        assert_eq!(len("1.5e-16382"), Some(16385));
        assert_eq!(len("1.5e-16383"), None);
        assert_eq!(len("1e131071"), Some(131072));
        assert_eq!(len("1e131072"), None);
        assert_eq!(len("12e131070"), Some(131072));
        assert_eq!(len("12e131071"), None);
        assert_eq!(len("1.0e131071"), Some(131072));
        assert_eq!(len("00012e131070"), Some(131072));
        assert_eq!(len("0e99999999999999999999"), None);
        assert_eq!(numeric_text("-0e1000001").as_deref(), Some("0"));
        assert_eq!(numeric_text("-0.00e1").as_deref(), Some("0.0"));
    }

    #[test]
    fn an_exponent_at_the_i64_limits_is_refused_without_overflow() {
        // The exponent parses as an i64; at its limits the range check must not overflow.
        assert_eq!(numeric_text("1e-9223372036854775808"), None);
        assert_eq!(numeric_text("0e-9223372036854775808"), None);
        assert_eq!(numeric_text("-1E-9223372036854775808"), None);
        assert_eq!(numeric_text("1e9223372036854775807"), None);
        assert_eq!(numeric_text("1.5e-9223372036854775807"), None);
        assert_eq!(parse(r#"{"n": 1e-9223372036854775808}"#), None);
    }

    #[test]
    fn text_orders_keys_keeps_the_last_duplicate_and_the_number_digits() {
        let text =
            r#" {"bb": [1.0, {"z": null}], "a": 1, "a": "x\n\u0001", "c": true, "b": 1.50} "#;
        assert_eq!(
            parse(text).unwrap().text(),
            r#"{"a": "x\n\u0001", "b": 1.50, "c": true, "bb": [1.0, {"z": null}]}"#
        );
        assert_eq!(parse("null").unwrap(), Jsonb::Null);
        assert_eq!(
            parse(r#"{"fence":{"n":100e-2}}"#)
                .unwrap()
                .get("fence")
                .unwrap()
                .text(),
            r#"{"n": 1.00}"#
        );
        assert_eq!(parse("[] x"), None);
        assert_eq!(parse("{}").unwrap().text(), "{}");
    }
}
