//! Calendar days, and spans of days. Nothing here reads a clock.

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

    /// A day as people write it in a page's fields: `2025-03-04`, `2025/3/4`, `March 4, 2025`, `Tue, 4 Mar 2025`, `15.06.2024`, `March 2025`. Of two
    /// numbers before a year the day is first with dots, and the month is first otherwise, unless that can't be. A time of day after it is left out.
    /// Neither a form that is only guessed at nor one without a day may name a year before 1990.
    pub fn written(text: &str) -> Option<Self> {
        let text = text.trim().to_lowercase();
        // Chats write "1:56 pm on 8 May, 2023".
        let text = text.split_once(" on ").filter(|(time, _)| time.contains(':')).map_or(&*text, |(_, day)| day);
        let text = text.split_once(':').map_or(text, |(day, _)| day.rsplit_once([' ', 't']).map_or("", |(day, _)| day));
        let mut parts: Vec<&str> = text.split([' ', ',', '/', '.', '-']).filter(|p| !p.is_empty()).collect();
        if parts.len() == 4 && WEEKDAYS.iter().any(|d| parts[0].starts_with(d)) {
            parts.remove(0);
        }
        let dotted = text.contains('.') && !text.contains(['/', '-']);
        let year = |p: &str| (p.len() == 4).then(|| p.parse::<i32>().ok()).flatten();
        let number = |p: &str| {
            let p = ["st", "nd", "rd", "th"].iter().find_map(|end| p.strip_suffix(end)).unwrap_or(p);
            (p.len() <= 2).then(|| p.parse::<u32>().ok()).flatten()
        };
        let recent = |day: &Self| day.ymd().0 >= 1990;
        match *parts {
            [a, b, c] => {
                if let (Some(y), Some(d)) = (year(a), number(c)) {
                    return Self::new(y, month(b).or_else(|| number(b))?, d);
                }
                let short = || c.parse::<i32>().ok().filter(|_| dotted && c.len() == 2).map(|y| if y < 50 { 2000 + y } else { 1900 + y });
                let y = year(c).or_else(short)?;
                match (month(a), month(b)) {
                    (Some(m), _) => Self::new(y, m, number(b)?),
                    (_, Some(m)) => Self::new(y, m, number(a)?),
                    _ => match (number(a)?, number(b)?) {
                        (a, b) if a > 12 || dotted && b <= 12 => Self::new(y, b, a),
                        (a, b) => Self::new(y, a, b).filter(|day| dotted || recent(day)),
                    },
                }
            }
            [a, b] => match (year(a), year(b)) {
                (Some(y), _) if text.contains('-') => Self::new(y, number(b)?, 1),
                (_, Some(y)) => Self::new(y, month(a)?, 1),
                _ => None,
            }
            .filter(recent),
            _ => None,
        }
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

const WEEKDAYS: [&str; 7] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const MONTHS: [&str; 12] = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

fn month(name: &str) -> Option<u32> {
    let is = |m: &&str| **m == *name || m[..3] == *name || name == "sept" && m.starts_with(name);
    (1..).zip(MONTHS).find(|(_, m)| is(m)).map(|(n, _)| n)
}

fn month_length(year: i32, month: u32) -> u32 {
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

    /// Every day of `other` is in this span.
    pub fn holds(&self, other: &Self) -> bool {
        self.from.is_none_or(|a| other.from.is_some_and(|b| a <= b)) && self.to.is_none_or(|a| other.to.is_some_and(|b| b <= a))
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
        self.day_of(i64::from(date.0) * 86_400 + seconds - zone * 60)
    }

    /// The day in this zone of a moment in seconds since 1970.
    pub fn day_of(&self, moment: i64) -> Option<Day> {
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
        assert_eq!(Day::new(2025, 2, 29), None);
    }

    #[test]
    fn a_day_is_read_as_people_write_it() {
        let day = |text: &str| Day::written(text).map(|d| d.to_string());
        for text in ["2026-03-05", "2026/3/5", "2026.03.05", "March 5, 2026", "Mar. 5th 2026", "5 March 2026", "Thu, 5 Mar 2026", "Thursday, March 5, 2026", "5-Mar-2026", "2026 March 5",
            "5.3.2026", "5. 3. 26", "03.05.26 ", "3/5/2026", "1:56 pm on 5 March, 2026", "March 5, 2026 10:30 AM", "Thu, 05 Mar 2026 10:30:00 GMT"] {
            let expected = if text.starts_with("03.05") { "2026-05-03" } else { "2026-03-05" };
            assert_eq!(day(text).as_deref(), Some(expected), "{text}");
        }
        for (text, is) in [("15.06.2024", "2024-06-15"), ("06.15.2024", "2024-06-15"), ("15/06/2024", "2024-06-15"), ("05/06/2024", "2024-05-06"), ("2024-05", "2024-05-01"),
            ("May 2024", "2024-05-01"), ("Sept 3, 1939", "1939-09-03"), ("3 May 1808", "1808-05-03")] {
            assert_eq!(day(text).as_deref(), Some(is), "{text}");
        }
        for text in ["", "soon", "2024", "20260305", "2024-02-30", "30.02.2024", "31/02/2024", "Monday", "Marchand 5, 2026", "May 1808", "5/6/1808", "10:30", "2024-05-06-07-08", "é:"] {
            assert_eq!(day(text), None, "{text}");
        }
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
