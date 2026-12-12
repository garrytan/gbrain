p='rust/crates/gbrain-store/src/jobs.rs'
s=open(p).read()
def rep(o,n):
    global s
    assert s.count(o)==1, o
    s=s.replace(o,n,1)
rep('''use crate::error::{CONSTRAINT_VIOLATION, INVALID_ARGUMENT, Result, StoreError};''',
'''use crate::error::{
    CONSTRAINT_VIOLATION, INTERVAL_FIELD_OVERFLOW, INVALID_ARGUMENT, INVALID_DATETIME_FORMAT, Result,
    StoreError, TIMESTAMP_OUT_OF_RANGE,
};
use crate::facts::repair_home::{END_TIMESTAMP_US, MIN_TIMESTAMP_US};''')
rep('''        uuid_arg("acquireCycleLock", &opts.acquisition_token)?;
        self.write(|tx| {
            let now = self.env.now_micros();
            let key = lock_key(lock_id);
            if let Some(held) = get_json::<LockRecord>(tx, &key)? {''',
'''        // `$4::interval` is read before `$6::uuid`, and `NOW() + $4` for the VALUES row before the conflict check.
        let ttl = ttl_interval_us(opts.ttl_minutes)?;
        uuid_arg("acquireCycleLock", &opts.acquisition_token)?;
        self.write(|tx| {
            let now = self.env.now_micros();
            let ttl_expires_at = lease_expiry(now, ttl)?;
            let key = lock_key(lock_id);
            if let Some(held) = get_json::<LockRecord>(tx, &key)? {''')
rep('''                ttl_expires_at: now + minutes_us(opts.ttl_minutes),
                last_refreshed_at: Some(now),
                acquisition_token: opts.acquisition_token.to_lowercase(),
            };
            put_json(tx, &key, &record)?;
            Ok(Some(''','''                ttl_expires_at,
                last_refreshed_at: Some(now),
                acquisition_token: opts.acquisition_token.to_lowercase(),
            };
            put_json(tx, &key, &record)?;
            Ok(Some(''')
rep('''            .ok_or_else(|| StoreError::invalid("refreshCycleLock: ttlMinutes is required"))?;
        self.write(|tx| {''','''            .ok_or_else(|| StoreError::invalid("refreshCycleLock: ttlMinutes is required"))?;
        // The `$1::interval` parameter is read even when no row matches; `NOW() + $1` only for the row the UPDATE sets.
        let ttl = ttl_interval_us(ttl)?;
        self.write(|tx| {''')
rep('''            held.ttl_expires_at = now + minutes_us(ttl);
            held.last_refreshed_at = Some(now);
            put_json(tx, &key, &held)?;
            Ok(true)
        })
    }

    /// `releaseCycleLock`''','''            held.ttl_expires_at = lease_expiry(now, ttl)?;
            held.last_refreshed_at = Some(now);
            put_json(tx, &key, &held)?;
            Ok(true)
        })
    }

    /// `releaseCycleLock`''')
rep('''fn minutes_us(minutes: f64) -> i64 {''','''/// `` `${ttlMinutes} minutes`::interval `` as Postgres reads it (engine-sql/cycle-locks.ts), in microseconds.
///
/// The text is JavaScript's `String(number)`. An exponent (`1e+21`), `NaN` or `Infinity` is no interval (22007). Otherwise
/// the whole minutes are an `int64` times a minute, and a whole part or product past `int64` is 22015
/// (`AdjustMicroseconds`). The `.digits` fraction is `strtod(".digits")` (negated after a `-`) times a minute, truncated,
/// then rounded off at more than half a microsecond (`AdjustFractMicroseconds`); its sum past `int64` is 22015 too.
fn ttl_interval_us(minutes: f64) -> Result<i64> {
    let text = if minutes == 0.0 {
        "0".to_string()
    } else {
        format!("{minutes}")
    };
    let shown = format!("\\"{text} minutes\\"");
    let syntax = || {
        StoreError::new(
            INVALID_DATETIME_FORMAT,
            format!("invalid input syntax for type interval: {shown}"),
        )
    };
    let overflow = || {
        StoreError::new(
            INTERVAL_FIELD_OVERFLOW,
            format!("interval field value out of range: {shown}"),
        )
    };
    // Rust prints every finite f64 without an exponent; JavaScript uses one at and past 1e21 and below 1e-6.
    if !minutes.is_finite() || minutes.abs() >= 1e21 || minutes.abs() < 1e-6 && minutes != 0.0 {
        let exp = format!("{minutes:e}");
        let js = match exp.split_once('e') {
            Some((m, e)) if !e.starts_with('-') && minutes.is_finite() => format!("{m}e+{e}"),
            Some(_) => exp,
            None if minutes.is_nan() => "NaN".into(),
            None => (if minutes > 0.0 { "Infinity" } else { "-Infinity" }).into(),
        };
        return Err(StoreError::new(
            INVALID_DATETIME_FORMAT,
            format!("invalid input syntax for type interval: \\"{js} minutes\\""),
        ));
    }
    let (negative, body) = match text.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, text.as_str()),
    };
    let (whole, fraction) = match body.split_once('.') {
        Some((whole, fraction)) => (whole, Some(fraction)),
        None => (body, None),
    };
    let magnitude: i64 = whole.parse().map_err(|_| {
        if whole.bytes().all(|b| b.is_ascii_digit()) {
            overflow()
        } else {
            syntax()
        }
    })?;
    let val = if negative { -magnitude } else { magnitude };
    let mut usec = val.checked_mul(MINUTE_US).ok_or_else(overflow)?;
    if let Some(fraction) = fraction {
        let mut frac: f64 = format!("0.{fraction}").parse().map_err(|_| syntax())?;
        if negative {
            frac = -frac;
        }
        let scaled = frac * MINUTE_US as f64;
        // `as` truncates toward zero, as C's `(int64)` does; the product is under one minute.
        let mut part = scaled as i64;
        let rest = scaled - part as f64;
        if rest > 0.5 {
            part += 1;
        } else if rest < -0.5 {
            part -= 1;
        }
        usec = usec.checked_add(part).ok_or_else(overflow)?;
    }
    Ok(usec)
}

const MINUTE_US: i64 = 60_000_000;

/// `NOW() + interval`: a sum outside the timestamp range Postgres stores is 22008 "timestamp out of range". The store
/// keeps Unix microseconds in an `i64`, so the last years of that range (past `i64::MAX`) are refused too.
fn lease_expiry(now: i64, interval_us: i64) -> Result<i64> {
    let at = i128::from(now) + i128::from(interval_us);
    if (MIN_TIMESTAMP_US..END_TIMESTAMP_US).contains(&at) {
        if let Ok(at) = i64::try_from(at) {
            return Ok(at);
        }
    }
    Err(StoreError::new(
        TIMESTAMP_OUT_OF_RANGE,
        "timestamp out of range",
    ))
}

fn minutes_us(minutes: f64) -> i64 {''')
open(p,'w').write(s)
q='rust/crates/gbrain-store/src/facts/repair_home.rs'
t=open(q).read()
for c in ['const MIN_TIMESTAMP_US','const END_TIMESTAMP_US']:
    assert t.count(c)==1
    t=t.replace(c,'pub(crate) '+c,1)
open(q,'w').write(t)
