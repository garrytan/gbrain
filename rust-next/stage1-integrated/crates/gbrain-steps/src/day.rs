//! Calendar days, and the spans of days a question can mean. Nothing here reads a clock.

use serde::{Deserialize, Serialize};
use std::fmt;

/// Days since 1970-01-01.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct Day(pub i32);

impl Day {
    /// None for a day that doesn't exist, such as February 30.
    pub fn new(year: i32, month: u32, day: u32) -> Option<Self> {
        if !(1..=9999).contains(&year) || !(1..=12).contains(&month) || day < 1 || day > month_length(year, month) {
            return None;
        }
        let y = i64::from(if month <= 2 { year - 1 } else { year });
        let shifted = i64::from((month + 9) % 12);
        let era = y.div_euclid(400);
        let of_era = y.rem_euclid(400);
        let of_year = (153 * shifted + 2) / 5 + i64::from(day) - 1;
        let days = era * 146_097 + of_era * 365 + of_era / 4 - of_era / 100 + of_year - 719_468;
        i32::try_from(days).ok().map(Self)
    }

    /// `2025-03-04`, or the start of a longer date and time. For a moment with a zone, use `Zone::day`.
    pub fn parse(text: &str) -> Option<Self> {
        let b = text.as_bytes();
        if b.len() < 10 || b[4] != b'-' || b[7] != b'-' || b.get(10).is_some_and(u8::is_ascii_digit) {
            return None;
        }
        Self::new(text.get(..4)?.parse().ok()?, text.get(5..7)?.parse().ok()?, text.get(8..10)?.parse().ok()?)
    }

    pub fn ymd(self) -> (i32, u32, u32) {
        let z = i64::from(self.0) + 719_468;
        let era = z.div_euclid(146_097);
        let of_era = z.rem_euclid(146_097);
        let year = (of_era - of_era / 1460 + of_era / 36_524 - of_era / 146_096) / 365;
        let of_year = of_era - (365 * year + year / 4 - year / 100);
        let shifted = (5 * of_year + 2) / 153;
        let month = if shifted < 10 { shifted + 3 } else { shifted - 9 };
        let day = of_year - (153 * shifted + 2) / 5 + 1;
        ((year + era * 400 + i64::from(month <= 2)) as i32, month as u32, day as u32)
    }

    pub fn plus(self, days: i32) -> Self {
        Self(self.0 + days)
    }

    /// 0 for Monday to 6 for Sunday.
    pub fn weekday(self) -> i32 {
        (self.0 + 3).rem_euclid(7)
    }
}

impl fmt::Display for Day {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let (y, m, d) = self.ymd();
        write!(f, "{y:04}-{m:02}-{d:02}")
    }
}

impl TryFrom<String> for Day {
    type Error = String;
    fn try_from(text: String) -> Result<Self, String> {
        Self::parse(&text).ok_or_else(|| format!("not a day: {text:?}"))
    }
}

impl From<Day> for String {
    fn from(day: Day) -> Self {
        day.to_string()
    }
}

pub fn month_length(year: i32, month: u32) -> u32 {
    match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// From the first day to the last, both included. An open end is None.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Span {
    pub from: Option<Day>,
    pub to: Option<Day>,
}

impl Span {
    pub fn of(from: Day, to: Day) -> Self {
        Self { from: Some(from), to: Some(to) }
    }

    pub fn year(year: i32) -> Option<Self> {
        Some(Self::of(Day::new(year, 1, 1)?, Day::new(year, 12, 31)?))
    }

    pub fn month(year: i32, month: u32) -> Option<Self> {
        Some(Self::of(Day::new(year, month, 1)?, Day::new(year, month, month_length(year, month))?))
    }

    /// Every day of `other` is in this span.
    pub fn holds(&self, other: &Self) -> bool {
        self.from.is_none_or(|a| other.from.is_some_and(|b| a <= b)) && self.to.is_none_or(|a| other.to.is_some_and(|b| b <= a))
    }

    pub fn touches(&self, other: &Self) -> bool {
        self.from.is_none_or(|a| other.to.is_none_or(|b| a <= b)) && other.from.is_none_or(|a| self.to.is_none_or(|b| a <= b))
    }
}

impl fmt::Display for Span {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match (self.from, self.to) {
            (Some(a), Some(b)) if a == b => write!(f, "{a}"),
            (Some(a), Some(b)) => write!(f, "{a} to {b}"),
            (Some(a), None) => write!(f, "{a} or later"),
            (None, Some(b)) => write!(f, "{b} or earlier"),
            (None, None) => write!(f, "any time"),
        }
    }
}

/// The caller's time zone: from each moment (seconds since 1970, UTC), the number of minutes ahead of UTC. The request carries it.
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
pub struct Zone(pub Vec<(i64, i32)>);

impl Zone {
    pub fn fixed(minutes: i32) -> Self {
        Self(vec![(i64::MIN, minutes)])
    }

    fn minutes(&self, moment: i64) -> i32 {
        let next = self.0.partition_point(|(from, _)| *from <= moment);
        self.0.get(next.saturating_sub(1)).map_or(0, |(_, minutes)| *minutes)
    }

    /// The day in this zone. A plain date stays that date everywhere.
    pub fn day(&self, text: &str) -> Option<Day> {
        let date = Day::parse(text)?;
        let rest = text.get(10..)?;
        if rest.is_empty() {
            return Some(date);
        }
        let number = |a: usize, b: usize| rest.get(a..b).and_then(|t| t.parse::<i64>().ok());
        let seconds = number(1, 3)? * 3600 + number(4, 6)? * 60 + number(7, 9).unwrap_or(0);
        let zone = rest.find('Z').map(|_| 0).or_else(|| {
            let at = rest.rfind(['+', '-'])?;
            let sign = if rest.as_bytes()[at] == b'-' { -1 } else { 1 };
            let digits: String = rest[at + 1..].chars().filter(char::is_ascii_digit).collect();
            Some(sign * (digits.get(..2)?.parse::<i64>().ok()? * 60 + digits.get(2..4).map_or(Some(0), |m| m.parse().ok())?))
        });
        // A time without a zone was written in the brain's own zone, so it already names the right day.
        let Some(zone) = zone else { return Some(date) };
        let moment = i64::from(date.0) * 86_400 + seconds - zone * 60;
        let local = moment + i64::from(self.minutes(moment)) * 60;
        i32::try_from(local.div_euclid(86_400)).ok().map(Day)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn days_convert_both_ways() {
        for d in -800_000..800_000 {
            let (y, m, day) = Day(d).ymd();
            if y >= 1 {
                assert_eq!(Day::new(y, m, day), Some(Day(d)));
            }
        }
        assert_eq!(Day::new(1970, 1, 1), Some(Day(0)));
        assert_eq!(Day::new(2026, 12, 22).unwrap().weekday(), 1);
        assert_eq!(Day::new(2025, 2, 29), None);
    }

    #[test]
    fn the_callers_zone_decides_the_day() {
        let new_year = "2026-01-01T06:30:00Z";
        assert_eq!(Zone::fixed(-480).day(new_year), Day::new(2025, 12, 31));
        assert_eq!(Zone::fixed(540).day(new_year), Day::new(2026, 1, 1));
        assert_eq!(Zone::fixed(-480).day("2026-01-01T00:30:00+09:00"), Day::new(2025, 12, 31));
        assert_eq!(Zone::fixed(-480).day("2026-01-01"), Day::new(2026, 1, 1));
        let summer = Zone(vec![(i64::MIN, 60), (1_700_000_000, 0)]);
        assert_eq!(summer.day("2023-11-14T23:30:00Z"), Day::new(2023, 11, 14));
        assert_eq!(summer.day("2023-10-14T23:30:00Z"), Day::new(2023, 10, 15));
    }
}
