//! The text JavaScript gives a number, for a store message that names one. It lives in `core` so every
//! domain that prints a number in a message (the facts warnings, the vector refusals) shares one copy
//! without importing another domain.

/// The text JavaScript gives a number (`String(n)`, ECMAScript `Number::toString`), for a message that names one:
/// `NaN`, `Infinity`, `-Infinity`, `0` for both zeros, an exponent form (`1e-7`, `1.5e+21`) below 1e-6 and from
/// 1e21, else plain digits. The one formatter the store's messages use (the facts warnings, the vector refusals).
///
/// The digits are the shortest that read back as the same double, and where two such decimals name it the one
/// nearest the double, as V8 prints them. Rust's `Display` breaks that tie the other way (`2813227656115.5313`
/// for JavaScript's `2813227656115.5312`), so the digits come from the shortest-round-trip printer `serde_json`
/// uses for a float, and only the layout below is written out here. `tests/fixtures/js_numbers.json` holds
/// numbers JavaScript printed.
pub(crate) fn js_number(value: f64) -> String {
    if value.is_nan() {
        return "NaN".to_string();
    }
    if value.is_infinite() {
        return if value > 0.0 { "Infinity" } else { "-Infinity" }.to_string();
    }
    if value == 0.0 {
        return "0".to_string();
    }
    let (digits, point) = shortest_digits(value.abs());
    let k = digits.len() as i32;
    let mut out = String::new();
    if value < 0.0 {
        out.push('-');
    }
    if k <= point && point <= 21 {
        out.push_str(&digits);
        out.extend(std::iter::repeat_n('0', (point - k) as usize));
    } else if 0 < point && point <= 21 {
        out.push_str(&digits[..point as usize]);
        out.push('.');
        out.push_str(&digits[point as usize..]);
    } else if -6 < point && point <= 0 {
        out.push_str("0.");
        out.extend(std::iter::repeat_n('0', (-point) as usize));
        out.push_str(&digits);
    } else {
        let exponent = point - 1;
        out.push_str(&digits[..1]);
        if k > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        out.push('e');
        out.push(if exponent < 0 { '-' } else { '+' });
        out.push_str(&exponent.unsigned_abs().to_string());
    }
    out
}

/// The shortest decimal digits of a finite positive double and the position of the decimal point before them:
/// `(digits, point)` means `0.digits * 10^point` (so `1` is `("1", 1)` and `0.001` is `("1", -2)`). `digits` has no
/// leading or trailing zero.
fn shortest_digits(positive: f64) -> (String, i32) {
    let text = serde_json::to_string(&positive).expect("a finite float serialises");
    let (mantissa, exponent) = match text.split_once(['e', 'E']) {
        Some((mantissa, exponent)) => {
            (mantissa, exponent.parse::<i32>().expect("a float exponent"))
        }
        None => (text.as_str(), 0),
    };
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let all = format!("{whole}{fraction}");
    let leading = all.len() - all.trim_start_matches('0').len();
    let digits = all.trim_matches('0');
    (
        digits.to_string(),
        whole.len() as i32 + exponent - leading as i32,
    )
}

#[cfg(test)]
mod tests {
    use super::js_number;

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
                (got != row.text).then(|| {
                    format!(
                        "{} ({}): got {got}, JavaScript {}",
                        row.name, row.bits, row.text
                    )
                })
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
