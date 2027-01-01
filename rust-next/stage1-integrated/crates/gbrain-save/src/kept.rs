//! A page that is saved again without its facts, takes or links table, or without its timeline, keeps it: the file is the record here, so without it the
//! rows would be gone. Today's GBrain keeps them too. Only a table or a timeline without rows takes them all away, and one without a row takes that one.

use crate::commands::notice;
use crate::facts::{as_the_store, end_of_line, timeline};
use crate::page::{body, mark};
use crate::{Result, refuse};
use gbrain_pages::entries;
use gbrain_pages::tables::{self, FACTS, Kind, LINKS, TAKES, Table};
use gbrain_pages::text::{lines, timeline_heading, trim, without_code};
use gbrain_records::rows::TimelineEntry;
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

/// The timeline with its mark and heading, if it has an entry.
pub(crate) fn dated(file: &str) -> Option<Range<usize>> {
    dated_parts(file).into_iter().next()
}
fn is_named(line: &str, name: &str) -> bool {
    line.to_lowercase().split_whitespace().eq(["##", name])
}
/// What of the page is its timeline, in parts that have an entry: below the mark all up to a table. Without a mark it's the section `## Timeline` and every
/// `## History` after it, or that one alone. One before `## Timeline` belongs to the page's own text.
fn dated_parts(file: &str) -> Vec<Range<usize>> {
    let (from, marked) = (body(file), timeline(file));
    let seen = without_code(&file[from..], true);
    let all: Vec<(usize, &str)> = lines(&seen).map(|(at, line)| (from + at, line)).collect();
    let part = |start: usize| {
        let below: Vec<&(usize, &str)> = all.iter().filter(|l| l.0 > start && !trim(l.1).is_empty()).collect();
        let is_table = |i: usize| below.get(i).is_some_and(|l| l.1.starts_with("<!--- gbrain:"));
        let is_over = |i: usize| {
            let l = below[i].1;
            // Right below the mark's rule stands the heading that it belongs to.
            let heads = l.starts_with("# ") || l.starts_with("## ");
            is_table(i) || heads && (is_table(i + 1) || start != marked)
        };
        let end = (0..below.len()).find(|i| is_over(*i)).map_or(file.len(), |i| below[i].0);
        (!entries(&seen[start - from..end - from]).is_empty()).then_some(start..end)
    };
    if let Some(all) = Some(marked).filter(|at| *at < file.len()).and_then(part) {
        return vec![all];
    }
    let named = |name: &'static str| all.iter().filter(move |l| is_named(l.1, name)).map(|l| l.0);
    let first = named("timeline").next().unwrap_or(0);
    let mut starts: Vec<usize> = named("timeline").chain(named("history").filter(|at| *at > first)).collect();
    starts.sort_unstable();
    starts.into_iter().filter_map(part).collect()
}

/// The entries of the old text that the new one doesn't have.
fn left_out(old: &str, new: &str) -> Vec<TimelineEntry> {
    let read = |file: &str| entries(&without_code(&file[body(file)..], true));
    let now = read(new);
    let is_same = |a: &TimelineEntry, b: &TimelineEntry| (&a.date, &a.source, &a.summary) == (&b.date, &b.source, &b.summary);
    read(old).into_iter().filter(|e| !now.iter().any(|o| is_same(e, o))).collect()
}

/// A whole new text without a timeline gets the old one, and whoever leaves entries out is told. The mark or `## Timeline` says itself what stays, and so
/// does `## History` with entries about the page's own section of that name: otherwise it can be about anything.
pub fn with_timeline_of(old: &str, new: &str) -> Result<(String, Option<Value>)> {
    let (old, sent) = (as_the_store(old), as_the_store(new));
    let gone = left_out(&old, &sent);
    if gone.is_empty() {
        return Ok((new.into(), None));
    }
    let seen = without_code(&sent[body(&sent)..], true);
    let says_itself = timeline(&sent) < sent.len() || lines(&seen).any(|l| is_named(l.1, "timeline"));
    let has_history = dated(&sent).is_some();
    let is_missing = |had: &Range<usize>| {
        let was = &old[had.clone()];
        let is_history = had.start < timeline(&old) && lines(was).next().is_some_and(|l| is_named(l.1, "history"));
        !(is_history && has_history) && !left_out(&format!("\n{was}"), &sent).is_empty()
    };
    let had = dated_parts(&old).into_iter().filter(|had| !says_itself && is_missing(had));
    let had: Vec<&str> = had.map(|had| old[had].trim_end()).collect();
    if !had.is_empty() {
        let nl = end_of_line(new);
        let was = had.join(&format!("{nl}{nl}"));
        let file = format!("{}{nl}{nl}{was}{nl}", new.trim_end());
        // Fields that somebody left open would take it in.
        if body(&file) != body(new) || mark(&file) != mark(new) || !left_out(&format!("\n{was}"), &file).is_empty() {
            return refuse(
                "timeline_rows_would_be_removed",
                "The new text leaves out the page's timeline, and there is no place in it to keep it. Nothing was saved.",
                "Send the page with its timeline, as get_page gave it. To take entries away, send the heading ## Timeline with those that stay.",
            );
        }
        let lost = left_out(&old, &as_the_store(&file));
        if !lost.is_empty() {
            return Ok((file, Some(removed(&lost))));
        }
        let said = "The new text has no timeline, so the page keeps the one it had. To take entries away, save the page with the heading ## Timeline and those that stay.";
        return Ok((file, Some(notice("timeline_kept", said))));
    }
    Ok((new.into(), Some(removed(&gone))))
}
fn removed(gone: &[TimelineEntry]) -> Value {
    let days: Vec<&str> = gone.iter().take(5).map(|e| &*e.date).collect();
    let more = if gone.len() > days.len() { ", …" } else { "" };
    let said = format!("The new text leaves out {} dated entries that the page had ({}{more}), so they are gone from it. If they should stay, save it with them.", gone.len(), days.join(", "));
    notice("timeline_rows_removed", &said)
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
        .map(str::len);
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
