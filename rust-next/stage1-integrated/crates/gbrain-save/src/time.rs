//! Moments as the facts table writes them: a day, or a time to the second in UTC.

use gbrain_steps::day::Day;

const DAY: i64 = 86_400;

fn written(seconds: i64) -> Option<String> {
    let day = Day(i32::try_from(seconds.div_euclid(DAY)).ok()?);
    let left = seconds.rem_euclid(DAY);
    (1..=9999).contains(&day.ymd().0).then(|| match left {
        0 => day.to_string(),
        _ => format!(
            "{day}T{:02}:{:02}:{:02}Z",
            left / 3600,
            left / 60 % 60,
            left % 60
        ),
    })
}

pub fn today(now: u64) -> String {
    Day(i32::try_from(now / DAY as u64).unwrap_or(i32::MAX)).to_string()
}

/// Seconds since 1970 of `2026-03-01`, or with `T10:30`, seconds and a zone. Without a zone it's UTC.
pub fn instant(text: &str) -> Option<i64> {
    let day = Day::parse(text).filter(|_| text.is_char_boundary(10))?;
    let start = i64::from(day.0) * DAY;
    let Some(rest) = text[10..].strip_prefix(['T', 't', ' ']) else {
        return text[10..].is_empty().then_some(start);
    };
    let two = |s: &str, most: i64| {
        s.parse::<i64>()
            .ok()
            .filter(|n| s.len() == 2 && *n <= most && s.bytes().all(|b| b.is_ascii_digit()))
    };
    let at = rest.find(['Z', 'z', '+', '-']).unwrap_or(rest.len());
    let (time, zone) = rest.split_at(at);
    let parts: Vec<&str> = time.split('.').next()?.split(':').collect();
    let (hours, minutes) = (two(parts.first()?, 23)?, two(parts.get(1)?, 59)?);
    let seconds = parts.get(2).map_or(Some(0), |s| two(s, 59))?;
    let ahead = match zone {
        "" | "Z" | "z" => 0,
        z => {
            let bare = z[1..].replace(':', "");
            let ahead = two(bare.get(..2)?, 23)? * 3600 + two(bare.get(2..)?, 59)? * 60;
            if z.starts_with('-') { -ahead } else { ahead }
        }
    };
    (parts.len() <= 3).then_some(start + hours * 3600 + minutes * 60 + seconds - ahead)
}

/// A date or time as a fact's `valid_from`.
pub fn moment(text: &str) -> Option<String> {
    written(instant(text.trim())?)
}

/// `30d`, `12 hours` from now, or a date or time.
pub fn end(text: &str, now: u64) -> Option<String> {
    let text = text.trim();
    let digits = text.bytes().take_while(u8::is_ascii_digit).count();
    let unit = match text[digits..].trim_start().to_ascii_lowercase().as_str() {
        "s" | "sec" | "second" | "seconds" => 1,
        "m" | "min" | "minute" | "minutes" => 60,
        "h" | "hr" | "hour" | "hours" => 3600,
        "d" | "day" | "days" => DAY,
        _ => return moment(text),
    };
    let length = text[..digits].parse::<i64>().ok()?.checked_mul(unit)?;
    written(length.checked_add(i64::try_from(now).ok()?)?)
}

/// Whether one moment is after another.
pub fn is_after(a: &str, b: &str) -> bool {
    instant(a) > instant(b)
}

/// When a fact ended that another replaced: when that one began, if it was after its own beginning and before its end or now.
/// Otherwise it ended today or earlier, and never before it began.
pub fn replaced(from: &str, until: &str, begins: &str, now: u64) -> String {
    let now = i64::try_from(now).unwrap_or(i64::MAX);
    let (from, until) = (instant(from), instant(until));
    let begun = instant(begins).filter(|b| from.is_none_or(|f| *b > f) && *b < until.unwrap_or(now));
    let end = until.filter(|u| *u < now).unwrap_or(now - now.rem_euclid(DAY));
    let end = begun.unwrap_or_else(|| match from {
        // It began today, or it never held.
        Some(f) if f > end => f.max(now),
        _ => end,
    });
    written(end).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_replaced_fact_ends_when_the_new_one_begins() {
        let end = |from, until, begins| replaced(from, until, begins, 1_796_140_800); // 2026-12-01T16:00:00Z
        assert_eq!(end("2021-05-05", "", "2023-05-05"), "2023-05-05");
        assert_eq!(end("", "", "2023-05-05"), "2023-05-05");
        assert_eq!(end("2021-05-05", "", ""), "2026-12-01");
        assert_eq!(end("2021-05-05", "", "2020-01-01"), "2026-12-01");
        assert_eq!(end("2021-05-05", "2022-01-01", "2023-05-05"), "2022-01-01");
        assert_eq!(end("2021-05-05", "2030-01-01", "2023-05-05"), "2023-05-05");
        assert_eq!(end("2021-05-05", "2030-01-01", ""), "2026-12-01");
        assert_eq!(end("2021-05-05", "2030-01-01", "2027-01-01"), "2027-01-01");
        assert_eq!(end("2027-02-02", "", ""), "2027-02-02");
        assert_eq!(end("2026-01-01", "", "2027-01-01"), "2026-12-01");
        assert_eq!(end("2026-12-01T09:00:00Z", "", "2026-12-01T14:30:00Z"), "2026-12-01T14:30:00Z");
        assert_eq!(end("2026-12-01T09:00:00Z", "", ""), "2026-12-01T16:00:00Z");
        assert_eq!(end("2026-05-05T00:00:00.1|2Z", "", "2026-05-05"), "2026-12-01");
    }

    #[test]
    fn moments_are_written_as_today() {
        let now = 1_790_000_000; // 2026-09-21T14:13:20Z
        assert_eq!(today(now), "2026-09-21");
        assert_eq!(end("30d", now).unwrap(), "2026-10-21T14:13:20Z");
        assert_eq!(end("12 hours", now).unwrap(), "2026-09-22T02:13:20Z");
        assert_eq!(end("2027-01-31", now).unwrap(), "2027-01-31");
        assert_eq!(
            moment("2026-03-01T10:30:00.250+02:00").unwrap(),
            "2026-03-01T08:30:00Z"
        );
        assert_eq!(
            moment("2026-03-01 00:30-0030").unwrap(),
            "2026-03-01T01:00:00Z"
        );
        assert_eq!(moment("2026-03-01T00:00Z").unwrap(), "2026-03-01");
        for bad in [
            "",
            "P30D",
            "2026-02-30",
            "2026-03-01T25:00",
            "2026-03-01x",
            "2026-03-01T1:00",
            "tomorrow",
            "99999999999999999999d",
            "9999999999d",
            "2026-03-01T10:00+é",
        ] {
            assert_eq!(end(bad, now), None, "{bad}");
        }
        assert!(
            is_after("2026-03-01T10:00Z", "2026-03-01") && !is_after("2026-03-01", "2026-03-01")
        );
    }
}
