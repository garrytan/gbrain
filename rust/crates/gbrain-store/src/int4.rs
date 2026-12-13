//! Ids and cursors bound to an `integer` (int4) column.
//!
//! Postgres refuses a value outside int4 at the bind (SQLSTATE 22003, `value "N" is out of range
//! for type integer`). A store that read such a value as an id naming no row would answer `[]` or
//! `null` where the SQL engines fail, so every id bound to an int4 column goes through [`check`].

use crate::error::StoreError;
use serde::de::{Deserializer, Unexpected, Visitor};
use std::fmt;

/// SQLSTATE `numeric_value_out_of_range`.
pub const NUMERIC_VALUE_OUT_OF_RANGE: &str = "22003";

/// `id` when it is an int4, else the error Postgres raises when it binds a value of that size to
/// an `integer`.
pub fn check(id: i64) -> Result<i64, StoreError> {
    if i32::try_from(id).is_err() {
        return Err(StoreError::new(
            NUMERIC_VALUE_OUT_OF_RANGE,
            format!("value \"{id}\" is out of range for type integer"),
        ));
    }
    Ok(id)
}

/// A JSON number that is a whole number within the safe range of a JS number. A JS number past
/// 2^31 reaches serde as a float, so a plain `i64` field would refuse a negative id past int4 as
/// a decode error instead of reading it as the id it is.
struct Whole;

impl Visitor<'_> for Whole {
    type Value = i64;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a whole number")
    }

    fn visit_i64<E: serde::de::Error>(self, v: i64) -> Result<i64, E> {
        Ok(v)
    }

    fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<i64, E> {
        i64::try_from(v).map_err(|_| E::invalid_value(Unexpected::Unsigned(v), &self))
    }

    fn visit_f64<E: serde::de::Error>(self, v: f64) -> Result<i64, E> {
        if v.is_finite() && v.fract() == 0.0 && v.abs() <= 9_007_199_254_740_991.0 {
            Ok(v as i64)
        } else {
            Err(E::invalid_type(Unexpected::Float(v), &self))
        }
    }
}

/// `#[serde(deserialize_with = "crate::int4::whole")]`: an `i64` field that also reads a whole
/// number the JS bridge sent as a float. The range check against int4 is [`check`]'s, made where
/// the store binds the value.
pub fn whole<'de, D: Deserializer<'de>>(d: D) -> Result<i64, D::Error> {
    d.deserialize_any(Whole)
}

/// [`whole`] for an optional field (`null` and a missing field are `None`).
pub fn whole_opt<'de, D: Deserializer<'de>>(d: D) -> Result<Option<i64>, D::Error> {
    struct Opt;
    impl<'de> Visitor<'de> for Opt {
        type Value = Option<i64>;

        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("a whole number or null")
        }

        fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_some<D2: Deserializer<'de>>(self, d: D2) -> Result<Self::Value, D2::Error> {
            whole(d).map(Some)
        }
    }
    d.deserialize_option(Opt)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct One {
        #[serde(deserialize_with = "whole")]
        n: i64,
        #[serde(default, deserialize_with = "whole_opt")]
        m: Option<i64>,
    }

    fn read(json: &str) -> Result<One, serde_json::Error> {
        serde_json::from_str(json)
    }

    #[test]
    fn int4_bounds_are_ids_and_one_past_them_is_22003() {
        assert_eq!(check(i64::from(i32::MAX)).unwrap(), 2_147_483_647);
        assert_eq!(check(i64::from(i32::MIN)).unwrap(), -2_147_483_648);
        for (id, text) in [
            (2_147_483_648, "2147483648"),
            (-2_147_483_649, "-2147483649"),
        ] {
            let e = check(id).unwrap_err();
            assert_eq!(e.code, "22003");
            assert_eq!(
                e.message,
                format!("value \"{text}\" is out of range for type integer")
            );
        }
    }

    #[test]
    fn a_whole_number_reads_as_an_integer_or_a_float() {
        assert_eq!(read(r#"{"n": 7}"#).unwrap().n, 7);
        assert_eq!(read(r#"{"n": -2147483649.0}"#).unwrap().n, -2_147_483_649);
        assert_eq!(read(r#"{"n": 2147483648.0, "m": 3.0}"#).unwrap().m, Some(3));
        assert_eq!(read(r#"{"n": 1, "m": null}"#).unwrap().m, None);
        assert_eq!(read(r#"{"n": 1}"#).unwrap().m, None);
    }

    #[test]
    fn a_fraction_or_an_unsafe_number_is_not_an_id() {
        assert!(read(r#"{"n": 1.5}"#).is_err());
        assert!(read(r#"{"n": 1e300}"#).is_err());
        assert!(read(r#"{"n": 9007199254740993.0}"#).is_err());
        assert!(read(r#"{"n": "7"}"#).is_err());
    }
}
