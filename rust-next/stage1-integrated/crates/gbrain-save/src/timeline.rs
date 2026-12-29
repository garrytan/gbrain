//! `add_timeline_entry`: one dated line in a page's timeline, and what else is about time or standing rules in a page.

use crate::commands::{Ask, Plan};
use crate::facts::{end_of_line, timeline};
use crate::page::{body, headings, no_markers};
use crate::{Result, refuse};
use gbrain_git::Base;
use gbrain_pages::text::{closes, lines, opens, timeline_heading, trim, without_code};
use gbrain_pages::{Files, entries, is_own_note};
use gbrain_records::files::Pages;
use gbrain_records::rows::TimelineEntry;
use gbrain_steps::day::Day;
use serde_json::{Value, json};

/// As in today's GBrain.
const FROM_MOST: usize = 2648;
/// Who said it, if nobody is named. Without a name the line would be read as something else.
const BY_HAND: &str = "manual";

/// The day a line of the timeline is about, and nothing for any other line.
fn day_of(line: &str) -> Option<&str> {
    let rest = line.strip_prefix('-')?.trim_start();
    let day = rest.strip_prefix("**")?.split_once("**")?;
    (day.1.trim_start().starts_with('|') && Day::parse(day.0).is_some()).then_some(day.0)
}

/// Puts the lines where their day belongs, in the order that the timeline has: newest first, unless it's clearly the other way round. Nothing else
/// changes. Something below the last entry, such as a facts table, stays below it.
fn with_entry(file: &str, day: &str, entry: &str) -> String {
    let nl = end_of_line(file);
    let entry = entry.replace('\n', nl);
    let from = body(file);
    let seen = without_code(&file[from..], true);
    let all: Vec<(usize, &str)> = lines(&seen).map(|(at, line)| (from + at, line)).collect();
    let end = |n: usize| all.get(n).map_or(file.len(), |l| l.0);
    let heading = |l: &str| timeline_heading(l).is_some_and(|rest| trim(rest).is_empty());
    let marked = all.iter().position(|l| l.0 == timeline(file));
    // Some have only the heading.
    let Some(top) = marked.or_else(|| all.iter().position(|l| heading(l.1))) else {
        let text = file.trim_end();
        return format!("{text}{nl}{nl}<!-- timeline -->{nl}{nl}## Timeline{nl}{nl}{entry}{nl}");
    };
    let over = |l: &str| marked.is_none() && l.starts_with("## ") || l.starts_with("# ");
    let below = (top + 1..all.len()).find(|n| over(all[*n].1));
    let below = below.unwrap_or(all.len());
    let days: Vec<(usize, &str)> = (top + 1..below)
        .filter_map(|n| Some((n, day_of(all[n].1)?)))
        .collect();
    let put = |at: usize| {
        let (before, after) = file.split_at(at);
        let gap = if before.ends_with('\n') { "" } else { nl };
        format!("{before}{gap}{entry}{nl}{after}")
    };
    // Below which line a new entry takes no text from the one above it. Whoever reads the page counts further lines, indented or not, until another entry, a
    // point of a list or a heading. They're looked at as they are, because there can be code among them, and a block of it goes on to its end.
    let line = |n: usize| &file[all[n].0..end(n + 1)];
    let past = |from: usize| {
        let (mut after, mut next, mut in_table) = (from, from, false);
        while next < all.len() && !line(next).starts_with(['-', '*', '#']) && !is_own_note(line(next)) {
            let text = trim(line(next));
            let is_mark = text.starts_with("<!--- gbrain:");
            in_table = if is_mark { text.ends_with(":begin -->") } else { in_table };
            let block = opens(line(next)).and_then(|marks| (next + 1..all.len()).find(|n| closes(line(*n), marks)));
            next = block.unwrap_or(next) + 1;
            if !(text.is_empty() || is_mark || in_table) {
                after = next;
            }
        }
        after
    };
    let (Some(first), Some(last)) = (days.first(), days.last()) else {
        let named = (top..below).find(|n| heading(all[*n].1));
        if let Some(n) = named {
            // The empty line below a heading stays there.
            let empty = usize::from(all.get(n + 1).is_some_and(|l| trim(l.1).is_empty()));
            return put(end(past(n + 1).max(n + 1 + empty)));
        }
        let at = end(past(top + 1));
        let (before, after) = file.split_at(at);
        let gap = if before.ends_with('\n') { "" } else { nl };
        return format!("{before}{gap}{nl}## Timeline{nl}{nl}{entry}{nl}{after}");
    };
    let is_oldest_first = first.1 < last.1;
    let next = days
        .iter()
        .find(|(_, d)| if is_oldest_first { *d > day } else { *d <= day });
    if let Some((n, _)) = next {
        // A note of GBrain's own belongs to the line below it.
        let mut n = *n;
        while n > top + 1 && is_own_note(all[n - 1].1) {
            n -= 1;
        }
        return put(all[n].0);
    }
    put(end(past(last.0 + 1)))
}

fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

impl Ask<'_> {
    /// The lines for the page, and the entry as it's read from them.
    fn entry(&self) -> Result<(String, TimelineEntry)> {
        let day = self.need("date", self.p.date.as_ref())?;
        let year = day.get(..4).and_then(|y| y.parse().ok());
        if Day::parse(day).is_none() || !year.is_some_and(|y: u32| (1900..2200).contains(&y)) {
            return refuse(
                "invalid_params",
                format!("{day} is no day from 1900 to 2199. Nothing was saved."),
                "Pass date as YYYY-MM-DD, such as 2026-04-03.",
            );
        }
        let summary = one_line(self.need("summary", self.p.summary.as_ref())?);
        let from = one_line(self.p.source.as_deref().unwrap_or_default());
        if from.len() > FROM_MOST {
            return refuse(
                "invalid_params",
                format!("source is longer than {FROM_MOST} bytes. Nothing was saved."),
                "Pass a short name or an address as source, and the text in summary or detail.",
            );
        }
        let from = if from.is_empty() { BY_HAND } else { &from };
        let detail = self.p.detail.as_deref().unwrap_or_default().lines().map(trim);
        let detail: Vec<&str> = detail.filter(|l| !l.is_empty()).collect();
        let mut text = format!("- **{day}** | {from} — {summary}");
        for line in &detail {
            text += &format!("\n  {line}");
        }
        no_markers(&text)?;
        let is_closed = !trim(without_code(&format!("{text}\nEnd"), false).lines().last().unwrap_or_default()).is_empty();
        // One that opens another block in it, or a heading, would change how the rest of the page is read.
        let is_plain = headings(&text).is_empty() && without_code(&text, true) == without_code(&text, false);
        let is_same = |e: &TimelineEntry| (&*e.date, &*e.source, &e.summary, &e.detail) == (day, from, &summary, &detail.join(" "));
        match <[TimelineEntry; 1]>::try_from(entries(&text)) {
            Ok([e]) if is_same(&e) && is_closed && is_plain && timeline(&text) == text.len() => Ok((text, e)),
            _ => refuse(
                "invalid_params",
                "This wouldn't be read back from the page as it is. Nothing was saved.",
                "Pass a source without a dash between spaces, one line as summary, and a detail without headings, dates at the start of a line, timeline marks and blocks of code that aren't closed.",
            ),
        }
    }

    pub fn add_timeline_entry(&self) -> Result<Value> {
        let slug = self.slug()?;
        let (text, new) = self.entry()?;
        self.save(|| {
            let source = self.target()?;
            let Some(old) = self.page(&source, &slug)? else {
                return self.gone(&source, &slug);
            };
            if self.p.expected_revision.is_some() {
                crate::commands::expect(&self.p, Some(&old.seen))?;
            }
            let there = match Files.read(&source, &old.path, old.seen.as_bytes()) {
                Ok(Some(page)) => page.content.entries,
                _ => Vec::new(),
            };
            let same = (there.iter())
                .find(|e| (&e.date, &e.source, &e.summary) == (&new.date, &new.source, &new.summary));
            if same.is_some_and(|e| e.detail != new.detail) {
                return refuse(
                    "invalid_params",
                    "The page has this entry already, with another detail. Nothing was changed.",
                    "Read the page and change that line with edit_page.",
                );
            }
            let is_there = same.is_some();
            let page = if is_there { old.seen.clone() } else { with_entry(&old.seen, &new.date, &text) };
            let mut plan = self.changed(source, &slug, Some(&old), &page, true)?;
            plan.answer["status"] = if is_there { "skipped" } else { "ok" }.into();
            if is_there {
                plan.answer["reason"] = "duplicate".into();
            }
            plan.answer["entry"] = json!({ "date": new.date, "source": new.source, "summary": new.summary });
            plan.answer["bullet"] = text.clone().into();
            Ok(plan)
        })
    }

    /// A standing rule in a source that others read too is for all of them. Whoever doesn't own the source can only propose one.
    pub(crate) fn check_rules(&self, plan: &Plan) -> Result<()> {
        let access = self.access();
        if self.owns(&access, &plan.source) || self.is_unnamed() && !access.is_shared() {
            return Ok(());
        }
        for file in &plan.files {
            let slug = Files.slug(&file.path).unwrap_or_else(|| file.path.to_lowercase());
            if !["rules/me/", "rules/team/"].iter().any(|r| slug.starts_with(r)) {
                continue;
            }
            let bytes = file.bytes.as_ref().map_or(&[][..], |b| &b.0);
            let new = Files.read(&plan.source, &file.path, bytes).ok().flatten();
            let is_proposed = slug.starts_with("rules/team/")
                && new.is_some_and(|p| p.content.page.frontmatter["status"] == "proposed");
            if !is_proposed || !matches!(file.base, Base::Nothing) {
                return refuse(
                    "rule_owner_only",
                    format!("{slug} is a standing rule for everybody who reads the source {}, and only its owner changes it. Nothing was saved.", plan.source),
                    "Propose a rule with correct and scope: team. The source's owner approves it by saving the same rule with correct.",
                );
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{entries, with_entry};

    fn put(file: &str, day: &str) -> String {
        with_entry(file, day, &format!("- **{day}** | manual — New\n  More"))
    }

    #[test]
    fn an_entry_goes_where_its_day_belongs_and_nothing_else_changes() {
        // A page without a timeline gets one.
        assert_eq!(
            put("---\ntitle: A\n---\n\nText.\n\n", "2026-03-01"),
            "---\ntitle: A\n---\n\nText.\n\n<!-- timeline -->\n\n## Timeline\n\n- **2026-03-01** | manual — New\n  More\n"
        );
        let new = "- **2026-03-01** | manual — New\n  More\n";
        let (a, b) = (
            "- **2026-01-01** | x — A\n  Detail\n",
            "- **2026-04-01** | x — B\n",
        );
        let rest = "\n## Facts\n\n| a |\n";
        // Between two, in the order they have. One alone is taken for the newest first.
        for (before, after) in [
            (format!("{a}{b}"), format!("{a}{new}{b}")),
            (format!("{b}{a}"), format!("{b}{new}{a}")),
            (a.to_owned(), format!("{new}{a}")),
            (b.to_owned(), format!("{b}{new}")),
        ] {
            for top in [
                "Text.\n\n<!-- timeline -->\n\n## Timeline\n\n",
                "Text.\n\n## Timeline\n\n",
                "<!-- timeline -->\n",
            ] {
                assert_eq!(
                    put(&format!("{top}{before}{rest}"), "2026-03-01"),
                    format!("{top}{after}{rest}")
                );
            }
        }
        // What is indented belongs to the entry above, also if it's code.
        for more in ["  `bun test`\n", "  ```\n  a\n\n  b\n  ```\n", "\n  More of it.\n"] {
            let top = format!("## Timeline\n\n{b}{more}");
            assert_eq!(put(&format!("{top}{rest}"), "2026-03-01"), format!("{top}{new}{rest}"));
        }
        // So does what isn't, as far as it's read as more of that entry.
        for more in ["The rent.\n", "\nThe rent.\n", "One.\n\n```\n# a\n\nb\n```\n\nTwo.\n", "\n<!--- gbrain:facts:begin -->\n| a |\n<!--- gbrain:facts:end -->\n\nThe rent.\n"] {
            for (old, day) in [(b, "2026-03-01"), (a, "2026-05-01")] {
                let first = if old == a { "- **2025-12-01** | x — C\n" } else { "" };
                let top = format!("## Timeline\n\n{first}{old}{more}");
                let new = new.replace("2026-03-01", day);
                let page = format!("{top}{rest}");
                assert_eq!(put(&page, day), format!("{top}{new}{rest}"));
                let now = entries(&put(&page, day));
                assert!(entries(&page).iter().all(|e| now.contains(e)) && now.iter().any(|e| e.detail == "More"), "{now:?}");
                assert_eq!(put(&format!("{top}\n- A point\n\nText.\n"), day), format!("{top}{new}\n- A point\n\nText.\n"));
            }
        }
        // A table below the last one stays below, and text below the heading above.
        let table = "\n<!--- gbrain:facts:begin -->\n| a |\n<!--- gbrain:facts:end -->\n";
        assert_eq!(put(&format!("## Timeline\n\n{b}{table}"), "2026-03-01"), format!("## Timeline\n\n{b}{new}{table}"));
        assert_eq!(put("## Timeline\n\nThe rent.\n\n## Next\n", "2026-03-01"), format!("## Timeline\n\nThe rent.\n{new}\n## Next\n"));
        assert_eq!(put("<!-- timeline -->\nThe rent.\n", "2026-03-01"), format!("<!-- timeline -->\nThe rent.\n\n## Timeline\n\n{new}"));
        // An empty one.
        assert_eq!(
            put("T\n\n## Timeline\n\n## Next\n", "2026-03-01"),
            format!("T\n\n## Timeline\n\n{new}## Next\n")
        );
        // A file that ends without a line break, and one with those of Windows.
        assert_eq!(
            put(&format!("## Timeline\n\n{}", b.trim_end()), "2026-03-01"),
            format!("## Timeline\n\n{b}{new}")
        );
        assert_eq!(
            put("## Timeline\r\n\r\n- **2026-04-01** | x — B\r\n", "2026-03-01"),
            "## Timeline\r\n\r\n- **2026-04-01** | x — B\r\n- **2026-03-01** | manual — New\r\n  More\r\n"
        );
        // What stands in a block of code is no timeline.
        let code = "```\n## Timeline\n- **2026-04-01** | x — B\n```\n";
        assert!(put(code, "2026-03-01").starts_with(code));
    }
}
