//! A page that is saved again without its facts, takes or links table keeps the table: the file is the record here, so without it the rows would be gone.
//! Today's GBrain keeps them too. Only a table without rows takes them all away, and one without a row takes that one. The same goes for the dated
//! entries of its timeline.

use crate::commands::notice;
use crate::facts::{as_the_store, end_of_line, timeline};
use crate::page::{body, mark, with_field};
use crate::{Result, refuse};
use gbrain_pages::tables::{self, FACTS, Kind, LINKS, TAKES, Table};
use gbrain_pages::entries;
use gbrain_pages::text::{halves, is_dated, lines, timeline_heading, trim, without_code};
use serde_json::Value;
use std::ops::Range;

/// The new text with every table that only the old one has, and what to say about it. `old` is the page as whoever saves it may read it, and only its
/// owner can also change its facts with a text.
pub fn with_tables_of(old: &str, new: &str, owns: bool) -> Result<(String, Vec<Value>)> {
    let (old, mut new, mut said) = (as_the_store(old), new.to_owned(), Vec::new());
    let by_text = "save the page with the table and without their rows";
    let forget = format!("use forget, or {by_text}");
    let how = if owns { &*forget } else { "use forget" };
    for (kind, name, how) in [(&FACTS, "facts", how), (&TAKES, "takes", by_text), (&LINKS, "links", by_text)] {
        if let Some(kept) = with_table(&old, &new, kind, name)? {
            new = kept;
            said.push(notice(
                &format!("{name}_kept"),
                &format!(
                    "The new text has no {name} table, so the page keeps the one it had. To take {name} away, {how}."
                ),
            ));
        }
    }
    Ok((new, said))
}

/// The new text with the old one's type and tags, if it says nothing about them, and what to say about it. An agent often sends a page as a heading and
/// text, and its lists would lose the page. Also whether tags are among them.
pub fn with_labels_of(old: &str, new: &str) -> (String, Vec<Value>, bool) {
    let fields = |text: &str| gbrain_pages::split(text).ok().map(|(all, _)| all);
    let (mut new, mut said, mut has_tags) = (new.to_owned(), Vec::new(), false);
    let Some(had) = fields(old) else {
        return (new, said, false);
    };
    for name in ["type", "tags"] {
        let Some(was) = had.get(name) else { continue };
        let plain = match was {
            Value::String(one) if !one.trim().is_empty() => one.clone(),
            Value::Array(all) if !all.is_empty() => {
                let all: Vec<&str> = all.iter().filter_map(Value::as_str).collect();
                format!("[{}]", all.join(", "))
            }
            _ => continue,
        };
        // A text without fields has none, and one whose fields can't be read is refused later.
        let Some(now) = fields(&new).filter(|n| !n.contains_key(name)) else {
            continue;
        };
        let is_kept = |text: &String| {
            fields(text).is_some_and(|mut f| f.remove(name).as_ref() == Some(was) && f == now) && text[body(text)..].trim_start() == new[body(&new)..].trim_start()
        };
        let Some(kept) = [plain, was.to_string()]
            .iter()
            .map(|value| with_field(&new, name, value))
            .find(is_kept)
        else {
            continue;
        };
        new = kept;
        has_tags |= name == "tags";
        let how = if name == "tags" {
            "To take them away, save the page with `tags: []` between the --- lines."
        } else {
            "To change it, write another one between the --- lines."
        };
        said.push(notice(
            &format!("{name}_kept"),
            &format!("The new text doesn't say the page's {name}, so the page keeps what it had: {name}: {was}. {how}"),
        ));
    }
    (new, said, has_tags)
}

/// The tables of one kind, with their places in the text below the fields.
fn read(text: &str, kind: &Kind) -> std::result::Result<Vec<Table>, String> {
    tables::read(text, &without_code(text, true), kind)
}
/// Every line that a table has to say something, and those of them that can't be read.
fn said<'a>(text: &'a str, all: &[Table]) -> (Vec<&'a str>, Vec<&'a str>) {
    let line = |at: &Range<usize>| trim(&text[at.clone()]);
    let rows = all.iter().flat_map(|t| &t.rows).map(|r| line(&r.line));
    let broken: Vec<&str> = all
        .iter()
        .flat_map(|t| &t.skipped)
        .map(|(at, _)| line(at))
        .collect();
    (rows.chain(broken.iter().copied()).collect(), broken)
}

fn with_table(old: &str, new: &str, kind: &Kind, name: &str) -> Result<Option<String>> {
    let lost = |why: &str, how: &str| {
        refuse(
            "invalid_fence",
            format!("{why}. Nothing was saved, because the page could lose {name}."),
            how,
        )
    };
    let had = &old[body(old)..];
    let read_new = as_the_store(new);
    let now = &read_new[body(&read_new)..];
    let (before, after) = (read(had, kind), read(now, kind));
    let all = match (before, after) {
        (Err(why), Ok(after)) if after.is_empty() => {
            return lost(
                &format!(
                    "The new text has no {name} table, and the one that the page has can't be read: {why}"
                ),
                "Correct the table in the page's file, or send the page with a table that can be read.",
            );
        }
        (Ok(before), after) if !said(had, &before).0.is_empty() => {
            let broken = said(had, &before).1;
            match &after {
                Ok(after) if after.is_empty() => before,
                Err(why) => {
                    return lost(
                        &format!("The {name} table of the new text can't be read: {why}"),
                        "Send the table as get_page gave it.",
                    );
                }
                Ok(after) => {
                    let new_ones = said(now, after).1;
                    return match new_ones.iter().find(|l| !broken.contains(l)) {
                        Some(line) => lost(
                            &format!(
                                "The {name} table of the new text has a line that can't be read: {line}"
                            ),
                            "Send the table as get_page gave it.",
                        ),
                        None => Ok(None),
                    };
                }
            }
        }
        _ => return Ok(None),
    };
    if new.contains('\0') {
        return refuse(
            "invalid_params",
            "The text has a NUL in it. Nothing was saved.",
            "Send it without.",
        );
    }
    match placed(had, &all, new, kind, name) {
        Some(file) => Ok(Some(file)),
        None => lost(
            &format!(
                "The new text has no {name} table, and there is no place in it for the one that the page has"
            ),
            "Send the page with its table as get_page gave it.",
        ),
    }
}

/// The sections of a page's timeline: with a mark everything from there on, otherwise what its headings name.
fn dated(file: &str, plain: &str) -> Vec<Range<usize>> {
    let from = body(file);
    let all: Vec<(usize, &str)> = lines(plain).map(|(at, line)| (from + at, trim(line))).filter(|l| !l.1.is_empty()).collect();
    let marked = timeline(file);
    let is_marked = marked < file.len();
    let begin = if is_marked { marked } else { from };
    let mut starts: Vec<(usize, &str)> = Vec::new();
    for (n, (at, line)) in all.iter().enumerate().filter(|(_, l)| l.0 >= begin) {
        // The heading right below the mark belongs to it.
        let is_its = is_marked && n > 0 && all[n - 1].0 == marked && timeline_heading(line).is_some();
        if *at == begin || is_heading(line) && !is_its {
            starts.push((*at, line));
        }
    }
    let ends = starts.iter().skip(1).map(|s| s.0).chain([file.len()]);
    let mut parts: Vec<Range<usize>> = starts.iter().zip(ends).map(|(s, end)| s.0..end).collect();
    let says = |at: &Range<usize>| file[at.clone()].lines().skip(1).any(|l| !trim(l).is_empty() && timeline_heading(l).is_none());
    if is_marked {
        let is_first_empty = !says(&parts[0]);
        parts.drain(..usize::from(is_first_empty));
        return parts;
    }
    parts.retain(|at| {
        let text = &plain[at.start - from..at.end - from];
        let line = trim(text.lines().next().unwrap_or_default());
        // Somebody's history is one if GBrain reads entries in it, or if it's nothing but dated lines.
        let has_days = || !entries(text).is_empty() || !halves(&format!("x\n\n{text}")).1.is_empty();
        let is_called_so = || timeline_heading(line) == Some("") && line.to_lowercase().ends_with("timeline");
        timeline_heading(line).is_some() && (is_called_so() && says(at) || has_days())
    });
    parts
}
fn is_heading(line: &str) -> bool {
    line.starts_with("## ") || line.starts_with("# ")
}
/// What its dated lines say, one by one. `plain` is the same text without its code, where no line is an entry.
fn days(text: &str, plain: &str) -> Vec<String> {
    let one = |line: &str| {
        let read = entries(line).pop().map(|e| format!("{} {} {}", e.date, e.source, e.summary));
        read.or_else(|| is_dated(line).then(|| trim(line).to_owned()))
    };
    let all = text.lines().zip(plain.lines());
    all.filter_map(|(line, plain)| one(plain).map(|day| one(line).unwrap_or(day))).collect()
}

/// The new text with the sections of the old one's timeline that it leaves out. With a timeline of its own, also an empty one, it counts as it is.
/// Otherwise it has a section if it has its heading or one of its dated lines, as often as the old one.
pub fn with_timeline_of(old: &str, new: &str) -> Result<Option<String>> {
    let plain = |text: &str| without_code(&text[body(text)..], true).into_owned();
    let (was, now) = (plain(old), plain(new));
    let name = |line: &str| line.split_whitespace().map(str::to_lowercase).collect::<Vec<_>>().join(" ");
    let is_mark = |line: &str| matches!(&*name(line), "<!-- timeline -->" | "<!--timeline-->" | "--- timeline ---" | "## timeline");
    if now.lines().any(is_mark) {
        return Ok(None);
    }
    let keys = |text: &str, plain: &str| -> Vec<String> {
        let headings = plain.lines().map(trim).filter(|l| is_heading(l)).map(name);
        headings.chain(days(text, plain)).collect()
    };
    let from = body(old);
    let (had, has) = (keys(&old[from..], &was), keys(&new[body(new)..], &now));
    let count = |all: &[String], key: &String| all.iter().filter(|k| *k == key).count();
    let is_sent = |at: &Range<usize>| {
        let part = keys(&old[at.clone()], &was[at.start - from..at.end - from]);
        part.iter().any(|key| count(&has, key) >= count(&had, key))
    };
    let parts: Vec<Range<usize>> = dated(old, &was).into_iter().filter(|at| !is_sent(at)).collect();
    let Some(first) = parts.first() else {
        return Ok(None);
    };
    let kept: Vec<&str> = parts.iter().map(|at| old[at.clone()].trim_end()).collect();
    let mut kept = kept.join("\n\n").replace("\r\n", "\n") + "\n";
    let no_place = || refuse(
        "timeline_rows_would_be_removed",
        "The new text has no timeline, and there is no place below it for the dated entries that the page has. Nothing was saved, because the page would lose them.",
        "Send the page with its timeline as get_page gave it. A heading \"## Timeline\" with nothing below it takes the entries away.",
    );
    // A table among the entries is kept by itself. One that can't be read would spoil the new one.
    for (kind, name) in [(&FACTS, "facts"), (&TAKES, "takes"), (&LINKS, "links")] {
        let Ok(tables) = read(&kept, kind) else {
            if new.contains(&kind.begin()) {
                return no_place();
            }
            continue;
        };
        for table in tables.iter().rev() {
            let above = kept[..table.all.start].trim_end();
            let line = above.rfind('\n').map_or(0, |at| at + 1);
            let is_its = trim(&above[line..]).eq_ignore_ascii_case(&format!("## {name}"));
            let start = if is_its { line } else { table.all.start };
            kept.replace_range(start..table.all.end, "");
        }
    }
    if lines(&kept).all(|(_, l)| trim(l).is_empty() || timeline_heading(l).is_some() || is_mark(l)) {
        return Ok(None);
    }
    let had = days(&kept, &without_code(&kept, true));
    let nl = end_of_line(new);
    let marker = if first.start == timeline(old) { "" } else { "<!-- timeline -->\n\n" };
    let kept = format!("{marker}{}\n", kept.trim_end()).replace('\n', nl);
    let above = format!("{}{nl}{nl}", new.trim_end());
    let file = format!("{above}{kept}");
    let now = days(&file[body(&file)..], &plain(&file));
    if timeline(&file) > above.len() || body(&file) != body(new) || mark(&file) != mark(new) || had.iter().any(|e| !now.contains(e)) {
        return no_place();
    }
    Ok(Some(file))
}

/// The place after the empty lines there.
fn past_empty(text: &str, at: usize) -> usize {
    let empty = lines(&text[at..]).take_while(|l| trim(l.1).is_empty());
    at + empty.map(|l| l.0 + l.1.len()).last().unwrap_or(0)
}

/// The new text with the old tables in the first place where they are read again as they were, and nothing else is read otherwise.
fn placed(had: &str, all: &[Table], new: &str, kind: &Kind, name: &str) -> Option<String> {
    let from = body(new);
    let (fields, now) = new.split_at(from);
    let nl = end_of_line(new);
    let is_heading = |line: &str| trim(line).eq_ignore_ascii_case(&format!("## {name}"));
    let first = &all.first()?.all;
    let above = had[..first.start].trim_end();
    let line = above.rfind('\n').map_or(0, |at| at + 1);
    let heading = if is_heading(&above[line..]) {
        line
    } else {
        first.start
    };
    let tables: Vec<&str> = all.iter().map(|t| &had[t.all.clone()]).collect();
    let bare = tables.join(&nl.repeat(2));
    let whole = format!("{}{bare}", &had[heading..first.start]);

    // Below a text that both have above the table, and the empty lines there.
    let below = |same: &str| {
        let (same, all) = (same.trim(), now.trim_start());
        let rest = all.strip_prefix(same)?;
        let is_line = same.is_empty() || trim(rest.split('\n').next()?).is_empty();
        let to = if same.is_empty() {
            0
        } else {
            now.len() - rest.len()
        };
        is_line.then(|| past_empty(now, to))
    };
    let seen = without_code(now, true);
    let under = lines(&seen).find(|l| is_heading(l.1));
    let under = under.map(|(at, line)| past_empty(now, at + line.len()));
    let end = had[all.last()?.all.end..].trim();
    let over = Some(end)
        .filter(|e| !e.is_empty())
        .and_then(|e| now.trim_end().strip_suffix(e))
        .filter(|a| a.is_empty() || a.ends_with('\n'))
        // Above the timeline if it was.
        .map(|a| if first.start < timeline(had) { a.len().min(timeline(new) - from) } else { a.len() });
    let places = [
        (below(above).filter(|_| !above.trim().is_empty()), &bare),
        (under, &bare),
        (below(&had[..heading]), &whole),
        (over, &whole),
        (Some(timeline(new) - from), &whole),
        (Some(now.len()), &whole),
        (Some(0), &whole),
    ];
    let one = |text: &str, kind: &Kind| -> Option<Vec<String>> {
        let all = read(text, kind).ok()?;
        Some(said(text, &all).0.into_iter().map(str::to_owned).collect())
    };
    let others = [&FACTS, &TAKES, &LINKS].map(|k| (k, k.begin() == kind.begin()));
    places
        .into_iter()
        .filter_map(|(at, text)| Some((at?, text)))
        .map(|(at, text)| {
            let (above, below) = now.split_at(at);
            let gap = if above.is_empty() || above.ends_with("\n\n") || above.ends_with("\r\n\r\n")
            {
                String::new()
            } else if above.ends_with('\n') {
                nl.into()
            } else {
                nl.repeat(2)
            };
            let end = if below.is_empty() { "" } else { nl };
            format!("{above}{gap}{text}{nl}{end}{below}")
        })
        .map(|text| format!("{fields}{text}"))
        .find(|file| {
            // With the end of a line of fields that he left open, the table could become one of them.
            body(file) == from
                && mark(file) == mark(new)
                && others.iter().all(|(k, is_it)| {
                    let was = if *is_it { had } else { now };
                    read(was, k).is_err() || one(&file[from..], k) == one(was, k)
                })
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page::{with_mark, with_trust_of};

    const FIELDS: &str = "---\ntitle: P\n---\n";
    fn facts(rows: &str) -> String {
        format!(
            "<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source |\n|--|--|--|--|--|--|--|--|--|\n{rows}<!--- gbrain:facts:end -->"
        )
    }
    fn takes(rows: &str) -> String {
        format!(
            "<!--- gbrain:takes:begin -->\n| # | claim | kind | who | weight | since |\n|--|--|--|--|--|--|\n{rows}<!--- gbrain:takes:end -->"
        )
    }
    const ROW: &str = "| 1 | a | fact | 1.0 | world | medium |  |  | chat |\n";
    const TAKE: &str = "| 1 | b | take | me | 0.5 | 2026-01-01 |\n";
    fn kept(old: &str, new: &str) -> (String, Vec<String>) {
        let (text, said) =
            with_tables_of(old, new, true).unwrap_or_else(|e| panic!("{e:?}\n{new}"));
        let codes = said.iter().map(|n| n["code"].as_str().unwrap().into());
        (text, codes.collect())
    }
    fn code(old: &str, new: &str) -> String {
        with_tables_of(old, new, true).map_or_else(|e| e.code.into(), |a| a.0)
    }

    const DAYS: &str = "- **2025-02-20** | desk — Signed\n- **2025-01-10** | desk — Met\n  twice\n";

    #[test]
    fn a_timeline_that_was_left_out_stays() {
        let (f, t) = (facts(ROW), takes(TAKE));
        let with = |old: &str, new: &str| with_timeline_of(old, new).unwrap().unwrap_or_default();
        let marked = format!("<!-- timeline -->\n\n{DAYS}");
        let named = format!("<!-- timeline -->\n\n## Timeline\n\n{DAYS}");
        for (old, kept) in [
            (format!("x\n\n{marked}"), &marked),
            (format!("x\n\n{named}"), &named),
            // Only a heading, also with more below it.
            (format!("x\n\n## Timeline\n\n{DAYS}"), &named),
            (format!("x\n\n## Timeline\n\n{DAYS}\n## More\n\nz\n"), &named),
            // What the page keeps in tables goes back by itself.
            (format!("x\n\n{named}\n## Facts\n\n{f}\n\n{t}\n"), &named),
        ] {
            for new in [
                "y\n",
                "y",
                "---\ntitle: P\n---\n",
                "",
                "y\n\n## History\n\nFounded by three friends.\n",
                "y\n\n## Timeline of the harbor\n\nLong.\n",
                "y\n\n```\n## Timeline\n<!-- timeline -->\n```\n",
                "---\ntitle: P\n---\ny\n\n---\n\n## History\n\nFounded by three friends.\n",
            ] {
                let all = with(&old, new);
                assert_eq!(all, format!("{}\n\n{kept}", new.trim_end()), "{old}\n---\n{new}");
                assert_eq!(with_timeline_of(&old, &all).unwrap(), None);
            }
            let all = with(&old.replace('\n', "\r\n"), "y\r\n");
            assert_eq!(all, format!("y\n\n{kept}").replace('\n', "\r\n"));
        }
        let history = format!("x\n\n---\n\n## History\n\n{DAYS}");
        assert_eq!(with(&history, "y\n"), format!("y\n\n---\n\n## History\n\n{DAYS}"));
        // Both go back where they belong.
        let old = format!("x\n\n## Facts\n\n{f}\n\n{named}");
        let (all, _) = kept(&old, &with(&old, "y\n"));
        assert_eq!(all, format!("y\n\n## Facts\n\n{f}\n\n{named}"));
    }

    #[test]
    fn a_timeline_in_other_words_stays_too() {
        for lines in [
            format!("Key dates:\n\n{DAYS}"),
            format!("### 2026\n\n{DAYS}"),
            "### 2026-02-01 — Signed the lease\n\nAt the harbor.\n".into(),
            format!("{DAYS}\nMore in the archive.\n"),
            "- 2026-02-01: Signed the lease\n".into(),
            "- 2026-02: Signed the lease\n".into(),
            "- 2026: Signed the lease\n".into(),
            "Signed the lease in the spring.\n".into(),
        ] {
            let named = format!("<!-- timeline -->\n\n## Timeline\n\n{lines}");
            let bare = format!("<!-- timeline -->\n\n{lines}");
            for (old, kept) in [
                (format!("x\n\n## Timeline\n\n{lines}"), &named),
                (format!("x\n\n## Timeline\n\n{lines}\n## More\n\nz\n"), &named),
                (format!("x\n\n{named}"), &named),
                (format!("x\n\n{bare}"), &bare),
            ] {
                let all = with_timeline_of(&old, "y\n").unwrap();
                assert_eq!(all, Some(format!("y\n\n{kept}")), "{old}");
                assert_eq!(with_timeline_of(&old, "y\n\n## Timeline\n").unwrap(), None);
            }
        }
    }

    #[test]
    fn each_section_of_the_timeline_stays_unless_the_new_text_has_it() {
        let keeps = |old: &str, new: &str, kept: &str| {
            let after = (!kept.is_empty()).then(|| format!("{}\n\n{kept}", new.trim_end()));
            assert_eq!(with_timeline_of(old, new).unwrap(), after, "{old}\n---\n{new}");
            // And again with nothing of it.
            if let Some(after) = after {
                assert_eq!(with_timeline_of(&after, new).unwrap(), Some(after));
            }
        };
        let named = format!("<!-- timeline -->\n\n## Timeline\n\n{DAYS}");
        let (address, moved) = ("## Address\n\nNew street 2\n", "## Address\n\nOld street 1\n");
        for below in [moved, "## 2025\n\nMoved in spring.\n", "## 2025-12-01 — First call\n\nShort.\n", "## Timeline\n\nSigned in spring.\n", "## Visits\n\n- **2024-03-01** | desk — Came by\n", "## Visits\n\n- 2024-03-01: Came by\n"] {
            let old = format!("x\n\n{named}\n{below}");
            keeps(&old, "y\n", &format!("{named}\n{below}"));
            if !below.contains("Timeline") {
                let heading = below.lines().next().unwrap();
                keeps(&old, &format!("y\n\n{below}"), &named);
                keeps(&old, &format!("y\n\n{heading}\n\nNew.\n"), &named);
                keeps(&format!("{old}\n{moved}"), &format!("y\n\n{below}\n{address}"), &named);
            }
            keeps(&old, "y\n\n## Timeline\n", "");
            keeps(&format!("x\n\n<!-- timeline -->\n\n## Timeline\n\n{below}"), "y\n", &format!("<!-- timeline -->\n\n{below}"));
        }
        // One of the same name further up is another one.
        let old = format!("x\n\n{moved}\n{named}\n{moved}");
        keeps(&old, &format!("y\n\n{address}"), &format!("{named}\n{moved}"));
        // With only headings.
        for day in ["- 2019: Moved to Milan", "- **2019-05-01** | desk — Moved to Milan"] {
            let history = format!("## History\n\nBorn in Genoa.\n\n{day}\n");
            let old = format!("x\n\n{history}\n## Timeline\n\n{DAYS}");
            keeps(&old, &format!("y\n\n{history}"), &named);
            keeps(&old, "y\n\n## History\n\nBorn in Genoa.\n", &named);
        }
        keeps(&format!("x\n\n## Timeline\n\n{DAYS}\n# Other\n\nz\n"), "y\n\n# Other\n\nz\n", &named);
        keeps("x\n\n## History\n\nBorn in Genoa.\n\n- 2019: Moved to Milan\n", "y\n", "");
        keeps("x\n\n## History\n\n- 2019: Moved to Milan\n", "y\n", "<!-- timeline -->\n\n## History\n\n- 2019: Moved to Milan\n");
        // A heading in another language, and nothing but one below the mark.
        let days = format!("## Cronologia\n\n{DAYS}");
        keeps(&format!("x\n\n<!-- timeline -->\n\n{days}"), "y\n\n## Cronologia\n\n- **2026-02-03** | desk — Cancelled\n", "");
        let history = format!("## History\n\n{DAYS}");
        keeps(&format!("x\n\n<!-- timeline -->\n\n## Timeline\n\n{history}"), "y\n", &format!("<!-- timeline -->\n\n{history}"));
    }

    #[test]
    fn an_entry_with_code_stays() {
        for days in ["- **2026-02-01** | desk — Ran `bun test` on the lease\n", "- **2026-02-01** | desk — Ran it\n\n```\n- 2026-01-01: in the log\n```\n", "```\n- 2026-01-01: in the log\n```\n"] {
            let named = format!("<!-- timeline -->\n\n## Timeline\n\n{days}");
            for old in [format!("x\n\n{named}"), format!("x\n\n## Timeline\n\n{days}")] {
                assert_eq!(with_timeline_of(&old, "y\n").unwrap(), Some(format!("y\n\n{named}")));
            }
        }
        // Another one on the same day, and the same one.
        let old = "x\n\n<!-- timeline -->\n\n- **2026-02-01** | ci — `v1.0`\n- **2026-01-01** | desk — Signed\n";
        let latest = |v: &str| format!("y\n\n## Latest\n\n- **2026-02-01** | ci — `{v}`\n");
        assert_eq!(with_timeline_of(old, &latest("v1.1")).unwrap(), Some(format!("{}\n{}", latest("v1.1"), &old[3..])));
        assert_eq!(with_timeline_of(old, &latest("v1.0")).unwrap(), None);
    }

    #[test]
    fn a_broken_table_below_the_timeline_does_not_come_back_beside_the_mended_one() {
        let f = facts(ROW);
        let broken = f.replace("\n<!--- gbrain:facts:end -->", "");
        assert_ne!(broken, f);
        let old = format!("x\n\n<!-- timeline -->\n\n{DAYS}\n{broken}\n");
        let new = format!("y\n\n## Facts\n\n{f}\n");
        assert_eq!(with_timeline_of(&old, &new).unwrap_err().code, "timeline_rows_would_be_removed");
        assert_eq!(with_timeline_of(&old, &format!("{new}\n## Timeline\n\n{DAYS}")).unwrap(), None);
    }

    #[test]
    fn a_timeline_that_he_sends_counts() {
        for (heading, new) in [
            ("## Timeline", "y\n\n## Timeline\n"),
            ("## Timeline", "y\n\n<!-- timeline -->\n"),
            ("## Timeline", "y\n\n## Timeline\n\n- **2026-01-01** | desk — New\n"),
            ("## Timeline", "y\n\n## Log\n\n- **2025-01-10** | desk — Met\n"),
            ("## History", "y\n\n## History\n"),
            ("## History", "y\n\n## Timeline\n"),
        ] {
            let old = format!("x\n\n<!-- timeline -->\n\n{heading}\n\n{DAYS}");
            assert_eq!(with_timeline_of(&old, new).unwrap(), None, "{new}");
        }
        for old in ["x\n", "x\n\n<!-- timeline -->\n", "x\n\n## History\n\nFounded in 2001.\n"] {
            assert_eq!(with_timeline_of(old, "y\n").unwrap(), None, "{old}");
        }
    }

    #[test]
    fn a_table_goes_back_where_it_was() {
        let (f, t) = (facts(ROW), takes(TAKE));
        for (old, new, after) in [
            // The end, the middle, the beginning.
            (
                format!("x\n\n## Facts\n\n{f}\n"),
                "y\n",
                format!("y\n\n## Facts\n\n{f}\n"),
            ),
            (
                format!("x\n\n## Facts\n\n{f}\n\nz\n"),
                "x\n\nnew\n",
                format!("x\n\n## Facts\n\n{f}\n\nnew\n"),
            ),
            (
                format!("x\n\n## Facts\n\n{f}\n\nz\n"),
                "new\n\nz\n",
                format!("new\n\n## Facts\n\n{f}\n\nz\n"),
            ),
            (
                format!("## Facts\n\n{f}\n\nz\n"),
                "new\n",
                format!("## Facts\n\n{f}\n\nnew\n"),
            ),
            // Its heading is still there, or another one that he gave it.
            (
                format!("x\n\n## Facts\n\n{f}\n"),
                "y\n\n## Facts\n\n## More\n",
                format!("y\n\n## Facts\n\n{f}\n\n## More\n"),
            ),
            (
                format!("x\n\n### Known\n\n{f}\n\nz\n"),
                "x\n\n### Known\n\nq\n",
                format!("x\n\n### Known\n\n{f}\n\nq\n"),
            ),
            // Before the timeline.
            (
                format!("x\n\n{f}\n"),
                "y\n\n<!-- timeline -->\n- a\n",
                format!("y\n\n{f}\n\n<!-- timeline -->\n- a\n"),
            ),
            // Both, in their order.
            (
                format!("x\n\n## Facts\n\n{f}\n\n## Takes\n\n{t}\n"),
                "y\n",
                format!("y\n\n## Facts\n\n{f}\n\n## Takes\n\n{t}\n"),
            ),
            // No line break at the end, and no text at all.
            (format!("x\n\n{f}"), "y", format!("y\n\n{f}\n")),
            (format!("x\n\n{f}"), "", format!("{f}\n")),
            // Words that go on aren't the same text.
            (
                format!("x\n\n{f}\n"),
                "x and y\n\nz\n",
                format!("x and y\n\nz\n\n{f}\n"),
            ),
        ] {
            let (old, new, after) = (
                format!("{FIELDS}{old}"),
                format!("{FIELDS}{new}"),
                format!("{FIELDS}{after}"),
            );
            let (text, codes) = kept(&old, &new);
            assert_eq!(text, after, "{new}");
            let both = old.contains(":takes:");
            assert_eq!(
                codes,
                if both {
                    vec!["facts_kept", "takes_kept"]
                } else {
                    vec!["facts_kept"]
                }
            );
            // The same text again changes nothing, and what was read may be sent back.
            assert_eq!(kept(&text, &new).0, text);
            assert_eq!(kept(&text, &text), (text, vec![]));
        }
    }

    #[test]
    fn a_table_in_the_new_text_counts() {
        let old = format!(
            "x\n\n{}\n\n{}\n",
            facts(&(ROW.to_owned() + &ROW.replace("| 1 |", "| 2 |"))),
            takes(TAKE)
        );
        for (f, t) in [("", ""), (ROW, ""), ("", TAKE)] {
            for new in [
                format!("y\n\n{}\n\n{}\n", facts(f), takes(t)),
                format!("{}\n", old.replace("x\n", "y\n")),
            ] {
                assert_eq!(kept(&old, &new), (new.clone(), vec![]));
            }
        }
        let bare = "<!--- gbrain:facts:begin -->\n<!--- gbrain:facts:end -->\n<!--- gbrain:takes:begin --><!--- gbrain:takes:end -->";
        assert_eq!(kept(&old, bare), (bare.into(), vec![]));
        // Nothing to lose.
        for old in [
            "x\n".to_owned(),
            facts(""),
            format!("```\n{}\n```\n", facts(ROW)),
            bare.into(),
        ] {
            assert_eq!(kept(&old, "y"), ("y".into(), vec![]));
        }
    }

    #[test]
    fn an_example_in_code_is_no_table() {
        let old = format!("x\n\n{}\n", facts(ROW));
        let example = format!("```\n{}\n```\n", facts(""));
        assert_eq!(
            kept(&old, &example).0,
            format!("{example}\n{}\n", facts(ROW))
        );
        // A block that never ends takes nothing with it.
        let (text, codes) = kept(&old, "```\ny\n");
        assert!(text.contains(ROW) && codes == ["facts_kept"], "{text}");
    }

    #[test]
    fn what_was_struck_out_and_what_cannot_be_read_stay() {
        for row in [
            ROW.replace("| a |", "| ~~a~~ |"),
            format!("{ROW}| 2 | half\n"),
            format!("{ROW}a note\n"),
        ] {
            let old = format!("x\n\n{}\n", facts(&row));
            assert_eq!(kept(&old, "y\n").0, old.replace("x\n", "y\n"));
        }
        let two = format!(
            "x\n\n{}\n\nz\n\n{}\n",
            facts(ROW),
            facts(&ROW.replace("| a |", "| c |"))
        );
        let (text, _) = kept(&two, "y\n");
        assert!(text.contains("| a |") && text.contains("| c |"), "{text}");
        assert_eq!(kept(&text, "y\n").0, text);
    }

    #[test]
    fn a_text_that_could_lose_rows_is_refused() {
        let old = format!("x\n\n{}\n", facts(ROW));
        let end = "<!--- gbrain:facts:end -->";
        assert_eq!(code(&old, &old.replace(end, "")), "invalid_fence");
        assert_eq!(code(&old, &old.replace(ROW, "| 1 | a\n")), "invalid_fence");
        assert_eq!(code(&old.replace(end, ""), "y"), "invalid_fence");
        assert_eq!(code(&old, "y\0"), "invalid_params");
        // Its text may still be changed around it, and the table mended.
        let broken = old.replace(ROW, &format!("{ROW}| 2 | half\n"));
        for (old, new) in [
            (&broken, broken.replace('x', "y")),
            (&broken, old.clone()),
            (&old.replace(end, ""), old.clone()),
            (
                &old.replace(end, ""),
                old.replace(end, "").replace('x', "y"),
            ),
        ] {
            assert_eq!(code(old, &new), new);
        }
    }

    #[test]
    fn a_table_never_gets_among_the_fields() {
        let private = "---\ntitle: P\nvisibility: private\n---\n";
        for (kind, table) in [("facts", facts(ROW)), ("takes", takes(TAKE))] {
            let table = table.replace("\n", "\n ").replace(
                &format!(" <!--- gbrain:{kind}:end"),
                &format!("visibility: world\n---\n<!--- gbrain:{kind}:end"),
            );
            let old = format!("{private}x\n\n {table}\n");
            let new = "---\ntitle: P\nnote: |\n";
            let (text, codes) = kept(&old, new);
            assert_eq!(
                (body(&text), mark(&text), codes.len()),
                (0, mark(new), 1),
                "{text}"
            );
            let marked = with_mark(true, &text).unwrap();
            assert_eq!(mark(&marked), crate::page::Mark::Private);
            for row in [ROW, TAKE] {
                assert_eq!(
                    marked[body(&marked)..].contains(row),
                    old.contains(row),
                    "{marked}"
                );
            }
            assert!(marked.contains(new), "{marked}");
        }
    }

    #[test]
    fn by_chance() {
        let (f, t) = (facts(ROW), takes(TAKE));
        let parts = [
            "x\n",
            "\n",
            "\r\n",
            "z",
            "## Facts\n",
            "## Takes\n",
            "## facts",
            "<!-- timeline -->\n",
            "---\n",
            "```\n",
            "~~~\n",
            "`",
            "- a\n",
            "    b\n",
            "# H\n",
            " \n",
            "\u{feff}",
            "> q\n",
            "<!--\n",
            "-->\n",
            "ü\n",
            "## Timeline\n",
            FIELDS,
            "---\nvisibility: private\n---\n",
            "note: |\n",
            "visibility: world\n",
        ];
        let mut seed = 7_u64;
        let mut next = |n: usize| {
            seed = seed
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            usize::try_from(seed >> 33).unwrap() % n
        };
        let (mut put, mut refused) = (0, 0);
        for _ in 0..4_000 {
            let mut text = |tables: bool| {
                let mut all: String = if next(2) == 0 {
                    FIELDS.into()
                } else {
                    String::new()
                };
                for _ in 0..next(7) {
                    all += parts[next(parts.len())];
                }
                if tables {
                    for table in [&f, &t] {
                        if next(3) > 0 {
                            all += &format!("\n{table}\n");
                        }
                        for _ in 0..next(4) {
                            all += parts[next(parts.len())];
                        }
                    }
                }
                all
            };
            let (old, new) = (text(true), text(false));
            let lines = |text: &str, k| {
                let text = &text[body(text)..];
                read(text, k).map(|all| {
                    said(text, &all)
                        .0
                        .iter()
                        .map(|l| (*l).to_owned())
                        .collect::<Vec<_>>()
                })
            };
            let Ok((after, codes)) = with_tables_of(&old, &new, true) else {
                refused += 1;
                continue;
            };
            put += codes.len();
            assert_eq!(body(&after), body(&new), "{old:?}\n{new:?}\n{after:?}");
            for k in [&FACTS, &TAKES] {
                assert_eq!(
                    lines(&after, k),
                    lines(&old, k),
                    "{old:?}\n{new:?}\n{after:?}"
                );
            }
            assert_eq!(mark(&after), mark(&new), "{old:?}\n{new:?}\n{after:?}");
            // Also after the lines that a save adds to the fields.
            if let Ok(marked) = with_mark(true, &after) {
                let last = with_trust_of(Some(&old), &marked).unwrap();
                for k in [&FACTS, &TAKES] {
                    assert_eq!(
                        lines(&last, k),
                        lines(&old, k),
                        "{old:?}\n{new:?}\n{last:?}"
                    );
                }
            }
            // His own text is all there, in its order.
            let mut rest = after.as_str();
            for line in new
                .trim_start_matches('\u{feff}')
                .lines()
                .filter(|l| !trim(l).is_empty())
            {
                let at = rest
                    .find(line)
                    .unwrap_or_else(|| panic!("{old:?}\n{new:?}\n{after:?}"));
                rest = &rest[at + line.len()..];
            }
            if let Ok((again, _)) = with_tables_of(&after, &new, true) {
                assert_eq!(again, after, "{old:?}\n{new:?}");
            } else {
                panic!("{old:?}\n{new:?}\n{after:?}");
            }
        }
        assert!(put > 2_000 && refused < 40, "{put} {refused}");
    }
}
