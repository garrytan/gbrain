//! The restore write of `gbrain repair unwithdrawn-facts` (`src/core/engine-sql/part7b-74-d.ts`,
//! `restoreUnwithdrawnFact`): a fact a fence generation retired gets its recorded lifecycle back.
//!
//! The row is saved through [`write_fact`], so the trust stamp, the withdrawal guard, the purge guard and the unique
//! indexes run as they do for the `UPDATE`. It adds no keys. See rust/docs/store/facts.md.
//!
//! The ids and the row number arrive as the text the SQL engines bind (the adapter sends a number as JavaScript's
//! `String(n)`, as postgres.js does), and are read here as the `::bigint` / `::integer` casts read them, in bind order.

use super::remember_reads::require_fact;
use super::{FactRecord, page_rows, read_fact, write_fact};
use crate::Store;
use crate::env::iso;
use crate::error::{
    INVALID_TEXT_REPRESENTATION, NUMERIC_VALUE_OUT_OF_RANGE, Result, StoreError, VALUE_OUT_OF_RANGE,
};
use crate::persistence::projection_queue::parse_timestamptz;
use crate::pg_input::no_nul_pg;
use serde::Deserialize;

/// The fact as the ledger recorded it before the retirement: the columns the restore sets back.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UnwithdrawnPreimage {
    pub fact: String,
    pub row_num: Option<String>,
    pub expired_at: Option<String>,
    pub valid_until: Option<String>,
    pub superseded_by: Option<String>,
    pub consolidated_at: Option<String>,
    pub consolidated_into: Option<String>,
}

/// `restoreUnwithdrawnFact({ sourceId, slug, id, retiredAt, preimage })`: `retiredAt` is the UTC instant the
/// retirement set, to the microsecond.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnwithdrawnRestoreArgs {
    pub source_id: String,
    pub slug: String,
    pub id: Option<String>,
    pub retired_at: String,
    pub preimage: UnwithdrawnPreimage,
}

fn instant(what: &str, text: &Option<String>) -> Result<Option<i64>> {
    text.as_deref()
        .map(|t| parse_timestamptz(t, &format!("restoreUnwithdrawnFact {what}")))
        .transpose()
}

/// Postgres's `int8in` / `int4in` (`pg_strtoint64_safe` / `pg_strtoint32_safe`, src/backend/utils/adt/numutils.c):
/// C-locale white space around an optional sign and a decimal, `0x`, `0o` or `0b` number whose digits single
/// underscores may separate (not before the first decimal digit, never last). A value past the type's range is out of
/// range as soon as the digits read so far pass it, before any trailing text is looked at.
pub(crate) fn pg_int(text: &str, bits: u32, type_name: &str) -> Result<i64> {
    // A NUL byte is refused when the text is read from the message, before the cast sees it.
    no_nul_pg(&[text])?;
    let invalid = || {
        StoreError::new(
            INVALID_TEXT_REPRESENTATION,
            format!("invalid input syntax for type {type_name}: \"{text}\""),
        )
    };
    let out_of_range = || {
        StoreError::new(
            VALUE_OUT_OF_RANGE,
            format!("value \"{text}\" is out of range for type {type_name}"),
        )
    };
    let s = text.as_bytes();
    let at = |k: usize| s.get(k).copied();
    let space = |c: Option<u8>| matches!(c, Some(b' ' | b'\t' | b'\n' | 0x0b | 0x0c | b'\r'));
    // The magnitude of the type's minimum: 2^63 or 2^31.
    let magnitude: u64 = 1 << (bits - 1);
    let mut i = 0;
    while space(at(i)) {
        i += 1;
    }
    let negative = at(i) == Some(b'-');
    if negative || at(i) == Some(b'+') {
        i += 1;
    }
    let radix: u64 = match (at(i), at(i + 1)) {
        (Some(b'0'), Some(b'x' | b'X')) => 16,
        (Some(b'0'), Some(b'o' | b'O')) => 8,
        (Some(b'0'), Some(b'b' | b'B')) => 2,
        _ => 10,
    };
    if radix != 10 {
        i += 2;
    }
    let digit = |c: Option<u8>| {
        c.and_then(|c| (c as char).to_digit(radix as u32))
            .map(u64::from)
    };
    // C: `tmp > -(PG_INT64_MIN / radix)` before each digit, so `tmp * radix + digit` never wraps.
    let limit = magnitude / radix;
    let first = i;
    let mut value: u64 = 0;
    loop {
        if let Some(d) = digit(at(i)) {
            if value > limit {
                return Err(out_of_range());
            }
            value = value * radix + d;
            i += 1;
        } else if at(i) == Some(b'_') {
            if radix == 10 && i == first {
                return Err(invalid());
            }
            i += 1;
            if digit(at(i)).is_none() {
                return Err(invalid());
            }
        } else {
            break;
        }
    }
    if i == first {
        return Err(invalid());
    }
    while space(at(i)) {
        i += 1;
    }
    if i != s.len() {
        return Err(invalid());
    }
    if negative {
        if value > magnitude {
            return Err(out_of_range());
        }
        return Ok((value as i128).wrapping_neg() as i64);
    }
    if value > magnitude - 1 {
        return Err(out_of_range());
    }
    Ok(value as i64)
}

fn int8(text: &Option<String>) -> Result<Option<i64>> {
    text.as_deref().map(|t| pg_int(t, 64, "bigint")).transpose()
}

fn int4(text: &Option<String>) -> Result<Option<i32>> {
    // In range by construction: pg_int(_, 32, _) answers only values that fit an i32.
    Ok(text
        .as_deref()
        .map(|t| pg_int(t, 32, "integer"))
        .transpose()?
        .map(|n| n as i32))
}

impl Store {
    /// `restoreUnwithdrawnFact(a)`: sets the named fact's lifecycle columns back to the preimage's while the fact
    /// is still as the retirement left it (same source, same text, no row number, not superseded, expired at
    /// `retiredAt`). The row number goes back when no other fact of the page holds it, else one past the highest of
    /// the page, expired rows counted. True when it changed the row.
    pub fn restore_unwithdrawn_fact(&self, a: &UnwithdrawnRestoreArgs) -> Result<bool> {
        const OP: &str = "restoreUnwithdrawnFact";
        let p = &a.preimage;
        // Bind order of the SQL statement: expired_at, valid_until, superseded_by, consolidated_at, consolidated_into,
        // slug, row_num (twice), slug, sourceId, id, fact, retiredAt. Postgres reads each text as it takes it from
        // the message (a NUL byte is 22021, then the cast of its column type), so the first value that is refused is
        // the error, whatever the later ones hold.
        let expired_at = instant("expired_at", &p.expired_at)?;
        let valid_until = instant("valid_until", &p.valid_until)?;
        let superseded_by = int8(&p.superseded_by)?;
        let consolidated_at = instant("consolidated_at", &p.consolidated_at)?;
        let consolidated_into = int8(&p.consolidated_into)?;
        no_nul_pg(&[a.slug.as_str()])?;
        let wanted_row = int4(&p.row_num)?;
        no_nul_pg(&[a.source_id.as_str()])?;
        // A null id matches no row (`f.id = NULL`), as an id no fact can have does.
        let id = int8(&a.id)?
            .and_then(|id| u64::try_from(id).ok())
            .filter(|id| *id >= 1);
        no_nul_pg(&[p.fact.as_str(), a.retired_at.as_str()])?;
        let Some(id) = id else {
            return Ok(false);
        };
        let trust = &self.write_trust()?;
        self.write(|tx| {
            let Some(old) = read_fact(&*tx, id)? else {
                return Ok(false);
            };
            if old.source_id != a.source_id
                || old.fact != p.fact
                || old.row_num.is_some()
                || old.superseded_by.is_some()
                || old.expired_at_us.map(iso).as_deref() != Some(a.retired_at.as_str())
            {
                return Ok(false);
            }
            let others: Vec<FactRecord> = page_rows(&*tx, &a.source_id, &a.slug)?;
            let row_num = match wanted_row {
                None => None,
                Some(n)
                    if !others
                        .iter()
                        .any(|o| o.id != old.id && o.row_num == Some(n)) =>
                {
                    Some(n)
                }
                // SQL: `max(row_num) + 1` over an integer column, which raises 22003 past i32::MAX; a wrapped number
                // or a panic would be a different answer. Nothing has been built or written yet.
                Some(_) => Some(
                    others
                        .iter()
                        .filter(|o| o.id != old.id)
                        .filter_map(|o| o.row_num)
                        .max()
                        .unwrap_or(0)
                        .checked_add(1)
                        .ok_or_else(|| {
                            StoreError::new(
                                NUMERIC_VALUE_OUT_OF_RANGE,
                                format!("{OP}: integer out of range"),
                            )
                        })?,
                ),
            };
            // The foreign key is checked on the row the statement updates, after the row number is worked out: an id
            // that names no fact (a negative one too) is refused as `facts_superseded_by_fkey` refuses it, and only
            // for a row that matched. `consolidated_into` has no foreign key, so it takes any id.
            let superseded_by = superseded_by.map(|by| require_fact(&*tx, by)).transpose()?;
            let mut new = old.clone();
            new.expired_at_us = expired_at;
            new.valid_until_us = valid_until;
            new.superseded_by = superseded_by;
            new.consolidated_at_us = consolidated_at;
            new.consolidated_into = consolidated_into;
            new.row_num = row_num;
            write_fact(tx, trust, Some(&old), &new)?;
            Ok(true)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{UnwithdrawnRestoreArgs, pg_int};
    use serde_json::{Value, json};

    fn read(text: &str, bits: u32) -> std::result::Result<i64, (String, String)> {
        let name = if bits == 64 { "bigint" } else { "integer" };
        pg_int(text, bits, name).map_err(|e| (e.code.to_string(), e.message))
    }

    #[test]
    fn reads_the_spellings_the_postgres_integer_casts_accept() {
        for (text, want) in [
            ("42", 42),
            (" \t\n\x0b\x0c\r42 \r\n", 42),
            ("+42", 42),
            ("-42", -42),
            ("-0", 0),
            ("0x1F", 31),
            ("0X1f", 31),
            ("0o17", 15),
            ("0B101", 5),
            ("4_2", 42),
            ("0_1", 1),
            ("0x_1", 1),
            ("1_000_000", 1_000_000),
            ("9223372036854775807", i64::MAX),
            ("-9223372036854775808", i64::MIN),
            ("-0x8000000000000000", i64::MIN),
        ] {
            assert_eq!(read(text, 64), Ok(want), "{text:?}");
        }
        assert_eq!(read("2147483647", 32), Ok(2_147_483_647));
        assert_eq!(read("-2147483648", 32), Ok(-2_147_483_648));
    }

    #[test]
    fn refuses_what_the_casts_refuse_with_their_code_and_message() {
        let syntax = |t: &str, ty: &str| {
            Err((
                "invalid_text_representation".to_string(),
                format!("invalid input syntax for type {ty}: \"{t}\""),
            ))
        };
        let range = |t: &str, ty: &str| {
            Err((
                "value_out_of_range".to_string(),
                format!("value \"{t}\" is out of range for type {ty}"),
            ))
        };
        for text in [
            "", " ", "+", "-", "_1", "-_1", "1__0", "0x__1", "1_000_", "0x1_", "0x", "0b2", "0o8",
            "1.5", "1e2", "1e+21", "\u{a0}7", "\u{ff11}", "4 2", "42x", "NaN", "true",
        ] {
            assert_eq!(read(text, 64), syntax(text, "bigint"), "{text:?}");
        }
        for text in [
            "9223372036854775808",
            "-9223372036854775809",
            "99999999999999999999x",
            "0x8000000000000000",
            "0x10000000000000000",
        ] {
            assert_eq!(read(text, 64), range(text, "bigint"), "{text:?}");
        }
        assert_eq!(read("2147483648", 32), range("2147483648", "integer"));
        assert_eq!(read("-2147483649", 32), range("-2147483649", "integer"));
        assert_eq!(read("2.0", 32), syntax("2.0", "integer"));
    }

    const NUL_REFUSAL: (&str, &str) =
        ("22021", "invalid byte sequence for encoding \"UTF8\": 0x00");

    #[test]
    fn a_nul_byte_in_an_integer_text_is_refused_before_the_cast_reads_it() {
        for (text, bits, name) in [
            ("1\0", 64, "bigint"),
            ("\0", 32, "integer"),
            ("4\u{0}2", 64, "bigint"),
        ] {
            let (code, message) = read(text, bits).expect_err("a NUL byte");
            assert_eq!(
                (code.as_str(), message.as_str()),
                ("invalid_byte_sequence", NUL_REFUSAL.1),
                "{name}"
            );
        }
    }

    /// The call with one text changed, and the `(code, message)` it is refused with.
    fn refused(change: impl FnOnce(&mut Value)) -> (String, String) {
        let mut args = json!({ "sourceId": "default", "slug": "notes/a", "id": "1", "retiredAt": "2026-01-01T00:00:00.000000Z",
            "preimage": { "fact": "claim", "row_num": "1", "expired_at": null, "valid_until": null, "superseded_by": null,
                "consolidated_at": null, "consolidated_into": null } });
        change(&mut args);
        let args: UnwithdrawnRestoreArgs = serde_json::from_value(args).unwrap();
        let e = crate::test_support::store()
            .restore_unwithdrawn_fact(&args)
            .unwrap_err();
        (e.code.to_string(), e.message)
    }

    const NOT_A_DATE: &str =
        "invalid input syntax for type timestamp with time zone: \"not-a-date\"";

    #[test]
    fn the_first_bound_text_that_is_refused_decides_the_error() {
        let nul = (
            "invalid_byte_sequence".to_string(),
            NUL_REFUSAL.1.to_string(),
        );
        // Each text of the statement, bound in order: expired_at, valid_until, superseded_by, consolidated_at,
        // consolidated_into, slug, row_num, source id, id, claim, retirement instant.
        for (field, at_preimage) in [
            ("expired_at", true),
            ("valid_until", true),
            ("superseded_by", true),
            ("consolidated_at", true),
            ("consolidated_into", true),
            ("row_num", true),
            ("fact", true),
            ("id", false),
            ("slug", false),
            ("sourceId", false),
            ("retiredAt", false),
        ] {
            let bad = if matches!(field, "expired_at" | "valid_until" | "consolidated_at") {
                "2026-01-01T00:00:00Z\0"
            } else {
                "1\0"
            };
            let got = refused(|a| {
                let at = if at_preimage { &mut a["preimage"] } else { a };
                at[field] = json!(bad);
            });
            assert_eq!(got, nul, "a NUL byte in {field}");
        }
        // A NUL byte after a refused cast, and a refused cast after a NUL byte.
        let invalid = |t: &str, name: &str| {
            (
                "invalid_text_representation".to_string(),
                format!("invalid input syntax for type {name}: \"{t}\""),
            )
        };
        assert_eq!(
            refused(|a| {
                a["slug"] = json!("n\0");
                a["preimage"]["expired_at"] = json!("not-a-date");
            })
            .1,
            NOT_A_DATE
        );
        assert_eq!(
            refused(|a| {
                a["preimage"]["expired_at"] = json!("not-a-date");
                a["preimage"]["fact"] = json!("c\0");
            })
            .1,
            NOT_A_DATE
        );
        assert_eq!(
            refused(|a| {
                a["preimage"]["expired_at"] = json!("2026-01-01T00:00:00Z\0");
                a["preimage"]["superseded_by"] = json!("abc");
            }),
            nul
        );
        assert_eq!(
            refused(|a| {
                a["preimage"]["superseded_by"] = json!("abc");
                a["preimage"]["consolidated_at"] = json!("2026-01-01T00:00:00Z\0");
            }),
            invalid("abc", "bigint")
        );
        assert_eq!(
            refused(|a| {
                a["preimage"]["superseded_by"] = json!("1\0");
                a["preimage"]["consolidated_into"] = json!("abc");
            }),
            nul
        );
        assert_eq!(
            refused(|a| {
                a["preimage"]["row_num"] = json!("1\0");
                a["id"] = json!("abc");
            }),
            nul
        );
        assert_eq!(
            refused(|a| {
                a["preimage"]["row_num"] = json!("abc");
                a["id"] = json!("1\0");
            }),
            invalid("abc", "integer")
        );
        assert_eq!(
            refused(|a| {
                a["sourceId"] = json!("d\0");
                a["id"] = json!("abc");
            }),
            nul
        );
        assert_eq!(
            refused(|a| {
                a["id"] = json!("abc");
                a["preimage"]["fact"] = json!("c\0");
            }),
            invalid("abc", "bigint")
        );
        // A missing id matches no row, but the texts after it are still read.
        assert_eq!(
            refused(|a| {
                a["id"] = Value::Null;
                a["preimage"]["fact"] = json!("c\0");
            }),
            nul
        );
    }
}
