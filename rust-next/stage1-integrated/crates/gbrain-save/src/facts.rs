//! The facts table of a page, in the form of today's GBrain. A change writes only the lines it is about.

use crate::page::{BOM, body, with_mark, with_trust_of};
use crate::{Result, refuse};
use gbrain_pages::Files;
use gbrain_pages::tables::{self, FACTS, Row};
use gbrain_pages::text::{lines, space, trim, without_code};
use gbrain_records::files::Pages;
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::ops::Range;

/// How many columns a table has that needs no others.
const USUAL: usize = 10;
/// Where facts go that belong to no page. A row says in its last column what it is about. Today's GBrain reads that column only here and on the page
/// of this name in the folder of what the row is about. On any other it takes the whole table for broken.
pub const HOLDING: &str = "memory/unattributed";
/// Where private facts go that are about nothing in a folder.
pub const PRIVATE: &str = "memory/private";
/// What a row's last cell says if another one took its place, with that one's number.
pub(crate) const REPLACED: &str = "superseded by #";

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Fact {
    pub row: u64,
    pub claim: String,
    pub kind: String,
    pub visibility: String,
    pub valid_from: String,
    pub valid_until: String,
    pub source: String,
    pub context: String,
    pub entity: String,
    /// Not struck out.
    pub active: bool,
}

fn broken<T>(why: &str) -> Result<T> {
    refuse(
        "invalid_fence",
        format!(
            "The page's facts table can't be read: {why}. Nothing was saved, because a change could lose rows."
        ),
        "Correct the table in the page's file, then try again.",
    )
}

/// A claim as it's read back from its cell. None if it would be read as one that was struck out.
pub fn as_read(claim: &str) -> Option<String> {
    let read = tables::shown(&written(claim)).replace("\\|", "|");
    let read = trim(&read).to_owned();
    let is_struck = read.len() > 4 && read.starts_with("~~") && read.ends_with("~~");
    (!is_struck).then_some(read)
}
/// So that it stays one cell in one line, and no marker. The store takes every NUL out of a file, which could make one.
fn written(text: &str) -> String {
    let mut out = text
        .replace('\0', "")
        .replace('|', "\\|")
        .replace("\r\n", "<br>")
        .replace(['\r', '\n'], "<br>");
    for kind in ["facts", "takes", "links"] {
        for edge in ["begin", "end"] {
            let after = format!("{kind}:{edge}");
            // One that was written so already gets another `amp;`, and the reader takes one away.
            let parts: Vec<&str> = out.split(&after).collect();
            let last = parts.len() - 1;
            let new: Vec<String> = parts
                .iter()
                .enumerate()
                .map(|(n, p)| {
                    if n == last {
                        (*p).to_owned()
                    } else {
                        no_marker(p)
                    }
                })
                .collect();
            out = new.join(&after);
        }
    }
    out
}
fn no_marker(before: &str) -> String {
    if let Some(name) = before.strip_suffix("gbrain:") {
        return format!("{name}gbrain&#58;");
    }
    let bare = before
        .strip_suffix("#58;")
        .map(|b| b.trim_end_matches("amp;"));
    match bare.and_then(|b| b.strip_suffix("gbrain&")) {
        Some(name) => format!(
            "{name}gbrain&amp;{}",
            &before[name.len() + "gbrain&".len()..]
        ),
        None => before.into(),
    }
}

fn is_private(row: &Row) -> bool {
    !row.get("visibility").eq_ignore_ascii_case("world")
}
fn number(row: &Row) -> u64 {
    row.number().unwrap_or(0)
}

/// The facts tables that the store finds. Between the --- lines there is none.
fn tables_of(file: &str) -> Result<Vec<tables::Table>> {
    let from = body(file);
    let text = &file[from..];
    let mut all =
        tables::read(text, &without_code(text, true), &FACTS).or_else(|why| broken(&why))?;
    for table in &mut all {
        let places = [&mut table.header, &mut table.all].into_iter();
        for at in places.chain(table.rows.iter_mut().map(|r| &mut r.line)) {
            *at = at.start + from..at.end + from;
        }
    }
    Ok(all)
}
/// The page's table, if every line in it is understood. One that has only its markers has no columns. A change of any other could lose rows.
fn table(file: &str) -> Result<Option<tables::Table>> {
    let mut all = tables_of(file)?;
    let Some(table) = all.pop() else {
        return Ok(None);
    };
    if !all.is_empty() {
        return broken("it is there more than once");
    }
    if let Some((_, why)) = table.skipped.first() {
        return broken(why);
    }
    let mut numbers = BTreeSet::new();
    for row in &table.rows {
        if number(row) == 0 || !numbers.insert(number(row)) {
            return broken("a row has no number, or the number of another one");
        }
        if !["private", "world"]
            .iter()
            .any(|v| row.get("visibility").eq_ignore_ascii_case(v))
        {
            return broken("a row says neither private nor world");
        }
    }
    Ok(Some(table))
}
/// The store takes a mark at the beginning away, and then every NUL. Only a first mark is none of the text.
pub(crate) fn as_the_store(file: &str) -> Cow<'_, str> {
    if !file.contains('\0') {
        return file.into();
    }
    let text = file.strip_prefix(BOM).unwrap_or(file).replace('\0', "");
    format!("{BOM}{text}").into()
}
/// Where a table begins and ends that may be broken.
fn around(file: &str) -> Option<Range<usize>> {
    let from = body(file);
    gbrain_pages::around(&file[from..], &FACTS).map(|at| at.start + from..at.end + from)
}
/// Where its rows end.
fn end_of_rows(table: &tables::Table) -> usize {
    table.rows.last().map_or(table.header.end, |r| r.line.end)
}

/// The file with a number of its own for each fact, as the store reads it.
fn numbered(file: &str) -> Cow<'_, str> {
    let Ok([table]) = <[tables::Table; 1]>::try_from(tables_of(file).unwrap_or_default()) else {
        return file.into();
    };
    let mut out = Cow::from(file);
    for (row, n) in table.rows.iter().zip(tables::numbers(&table.rows)).rev() {
        if let (Some(n), Some(at)) = (n.filter(|n| *n != number(row)), row.cell("#")) {
            let at = row.line.start + at.start..row.line.start + at.end;
            out.to_mut().replace_range(at, &format!(" {n} "));
        }
    }
    out
}

pub fn facts(file: &str) -> Result<Vec<Fact>> {
    let one = |r: &Row| {
        let (claim, active) = r.claim();
        let get = |name: &str| r.get(name).to_owned();
        Fact {
            row: number(r),
            claim: claim.into(),
            kind: get("kind"),
            visibility: get("visibility").to_lowercase(),
            valid_from: get("valid_from"),
            valid_until: get("valid_until"),
            source: get("source"),
            context: get("context"),
            entity: get("entity"),
            active,
        }
    };
    Ok(table(&numbered(file))?
        .map(|t| t.rows.iter().map(one).collect())
        .unwrap_or_default())
}

fn row(columns: &[&str], fact: &Fact, end_of_line: &str) -> String {
    let mut line = String::from("|");
    for name in columns {
        let cell = match *name {
            "#" => fact.row.to_string(),
            "claim" if fact.active => written(&fact.claim),
            "claim" => format!("~~{}~~", written(&fact.claim)),
            "kind" => fact.kind.clone(),
            "confidence" => "1.0".into(),
            "visibility" => fact.visibility.clone(),
            "notability" => "medium".into(),
            "valid_from" => fact.valid_from.clone(),
            "valid_until" => fact.valid_until.clone(),
            "source" => written(&fact.source),
            "context" => written(&fact.context),
            "entity" => written(&fact.entity),
            _ => String::new(),
        };
        line.extend([" ", &cell, " |"]);
    }
    line + end_of_line
}

/// The two lines above the rows.
fn header(columns: &[&str], end_of_line: &str) -> String {
    let names: String = columns.iter().map(|c| format!(" {c} |")).collect();
    let rule: String = columns
        .iter()
        .map(|c| format!("{}|", "-".repeat(c.len() + 2)))
        .collect();
    format!("|{names}{end_of_line}|{rule}{end_of_line}")
}

pub(crate) fn end_of_line(file: &str) -> &'static str {
    if file.contains("\r\n") { "\r\n" } else { "\n" }
}

/// Where a page's timeline begins: facts come before it.
pub(crate) fn timeline(file: &str) -> usize {
    let from = body(file);
    let seen = without_code(&file[from..], true);
    let all: Vec<(usize, &str)> = lines(&seen).filter(|l| !trim(l.1).is_empty()).collect();
    let is_timeline = |line: &str| {
        let words: Vec<String> = line.split_whitespace().map(str::to_lowercase).collect();
        words == ["##", "timeline"] || words == ["##", "history"]
    };
    let found = all.iter().enumerate().find(|(n, (_, line))| {
        let bare = trim(line);
        matches!(bare, "<!-- timeline -->" | "<!--timeline-->")
            || bare
                .split_whitespace()
                .map(str::to_lowercase)
                .eq(["---", "timeline", "---"])
            || bare == "---" && *n > 0 && all.get(n + 1).is_some_and(|next| is_timeline(next.1))
    });
    found.map_or(file.len(), |(_, (at, _))| from + at)
}

/// Adds a row at the table's end, or a table to the page. Gives the row's number.
pub fn with_fact(file: &str, new: &Fact) -> Result<(String, u64)> {
    let file = &*numbered(file);
    let nl = end_of_line(file);
    let Some(table) = table(file)? else {
        let columns = if new.entity.is_empty() {
            &FACTS.columns[..USUAL]
        } else {
            FACTS.columns
        };
        let new = Fact {
            row: 1,
            ..new.clone()
        };
        let (before, after) = file.split_at(timeline(file));
        let gap = if before.is_empty() || before.ends_with("\n\n") || before.ends_with("\r\n\r\n") {
            String::new()
        } else if before.ends_with('\n') {
            nl.into()
        } else {
            nl.repeat(2)
        };
        let below = if after.is_empty() { "" } else { nl };
        let made = format!(
            "## Facts{nl}{nl}{}{nl}{nl}{}{}{}{nl}",
            FACTS.begin(),
            header(columns, nl),
            row(columns, &new, nl),
            FACTS.end()
        );
        return Ok((format!("{before}{gap}{made}{below}{after}"), 1));
    };
    if table.columns.is_empty() {
        // It goes on as an empty one with a header.
        let (above, below) = file.split_at(table.header.start);
        let gap = if above.ends_with('\n') { "" } else { nl };
        return with_fact(
            &format!("{above}{gap}{}{below}", header(&FACTS.columns[..USUAL], nl)),
            new,
        );
    }
    let last = table.rows.iter().map(number).max().unwrap_or(0);
    let Some(number) = last.checked_add(1) else {
        return broken("no number is left for another row");
    };
    let new = Fact {
        row: number,
        ..new.clone()
    };
    let at = end_of_rows(&table);
    // The marker below may be in the line of the last row.
    let end = if file[..at].ends_with('\n') { "" } else { nl };
    if new.entity.is_empty() || table.columns.contains(&"entity") {
        return Ok((
            format!(
                "{}{end}{}{}",
                &file[..at],
                row(&table.columns, &new, nl),
                &file[at..]
            ),
            number,
        ));
    }
    // The rows there are may stay shorter than the header.
    if !FACTS.columns.starts_with(&table.columns) {
        return broken(
            "it has no column for what a fact is about, and its columns are in another order",
        );
    }
    let (above, rows) = (&file[..table.header.start], &file[table.header.end..at]);
    Ok((
        format!(
            "{above}{}{rows}{end}{}{}",
            header(FACTS.columns, nl),
            row(FACTS.columns, &new, nl),
            &file[at..]
        ),
        number,
    ))
}

/// What the last cell of a row begins with if nobody should be shown it again.
pub(crate) const FORGOTTEN: &str = "forgotten:";

/// Strikes a row out. It stays as history, with its end and the reason in its last cell. One that is struck out already only learns that it's forgotten.
pub fn struck(file: &str, row_number: u64, until: &str, why: &str) -> Result<String> {
    let file = &*numbered(file);
    let table = table(file)?;
    let found = table
        .as_ref()
        .and_then(|t| t.rows.iter().find(|r| r.number() == Some(row_number)));
    let Some(found) = found else {
        return refuse(
            "not_found",
            "The page has no such fact any more. Nothing was changed.",
            "Recall the entity to find the right fact.",
        );
    };
    let (claim, active) = found.claim();
    let knows = !why.starts_with(FORGOTTEN) || found.get("context").starts_with(FORGOTTEN);
    if !active && knows {
        return Ok(file.into());
    }
    let context = match found.get("context") {
        "" => why.to_owned(),
        said => format!("{why} | {said}"),
    };
    let mut changes = vec![
        ("claim", format!("~~{}~~", written(claim))),
        ("context", written(&context)),
    ];
    if !until.is_empty() && found.get("valid_until") != until {
        changes.push(("valid_until", written(until)));
    }
    let mut line = file[found.line.clone()].to_owned();
    let mut missing = std::collections::BTreeMap::new();
    let mut there = Vec::new();
    for (name, text) in changes {
        match (found.cell(name), found.place(name).0) {
            (Some(at), _) => there.push((at, format!(" {text} "))),
            (None, Some(at)) => {
                missing.insert(at, text);
            }
            (None, None) => return broken("it has no column for the reason"),
        }
    }
    // An editor may have dropped the last bar, and empty cells at the end.
    let end = line.trim_end_matches(space).len();
    let is_closed = line[..end].ends_with('|') && !line[..end].ends_with("\\|");
    let mut tail = String::from(if is_closed { "" } else { " |" });
    if let Some((last, _)) = missing.last_key_value() {
        for at in found.place("claim").1..=*last {
            let text = missing.get(&at).map_or("", String::as_str);
            tail.extend([" ", text, " |"]);
        }
    }
    line.insert_str(end, &tail);
    put(&mut line, there);
    // With the marker in the same line, a backtick in the reason could make code of it.
    if !line.ends_with('\n') {
        line += end_of_line(file);
    }
    Ok(format!(
        "{}{line}{}",
        &file[..found.line.start],
        &file[found.line.end..]
    ))
}

/// Puts texts in places of the same line.
fn put(line: &mut String, mut all: Vec<(Range<usize>, String)>) {
    // From the right, so that the places before stay.
    all.sort_by_key(|(at, _)| std::cmp::Reverse(at.start));
    for (at, text) in all {
        line.replace_range(at, &text);
    }
}

/// The table with its heading, if whoever doesn't own the page may read none of its rows: all of them are private, there are none, or the table can't be
/// read. An empty one would say that something is there.
fn closed(file: &str) -> Option<Range<usize>> {
    if let Ok(table) = table(file)
        && table.is_none_or(|t| t.rows.iter().any(|r| !is_private(r)))
    {
        return None;
    }
    // An example in code is none of it, unless nobody can say what is one.
    let Range { mut start, mut end } = match tables_of(file) {
        Ok(all) => all.first()?.all.start..all.last()?.all.end,
        Err(_) => around(file)?,
    };
    let from = body(file);
    let above = file[..start].trim_end_matches(space);
    let heading = above.rfind('\n').map_or(0, |at| at + 1).max(from);
    if trim(above.get(heading..).unwrap_or_default()).eq_ignore_ascii_case("## facts") {
        start = heading;
    }
    // Or the next line would become a part of what is before the table.
    if start <= from || file[..start].ends_with('\n') {
        let is_empty = |line: &&str| trim(line).is_empty();
        let below = file[end..].split_inclusive('\n').take_while(is_empty);
        end += below.map(str::len).sum::<usize>();
    }
    Some(start..end)
}
/// The file as everybody may read it, with its rows counted anew: a number that is missing would say that something is there.
pub fn shown_to_others(file: &str) -> String {
    as_shown(file, true)
}
/// `anew: false` leaves the numbers of the rows, and has the same lines.
pub(crate) fn as_shown(file: &str, anew: bool) -> String {
    let file = &*as_the_store(file);
    if let Some(at) = closed(file) {
        let mut out = file.to_owned();
        out.replace_range(at, "");
        return out;
    }
    let Ok(Some(table)) = table(file) else {
        return file.to_owned();
    };
    let open = table.rows.iter().filter(|r| !is_private(r)).map(number);
    let open: BTreeMap<u64, u64> = open.zip(1..).collect();
    let anew_of = |n: u64| open.get(&n).copied();
    let (mut out, mut from) = (String::with_capacity(file.len()), 0);
    for row in &table.rows {
        let new = match anew_of(number(row)) {
            None => String::new(),
            Some(_) if !anew => continue,
            Some(n) => counted(&file[row.line.clone()], row, n, &anew_of),
        };
        out.push_str(&file[from..row.line.start]);
        out.push_str(&new);
        from = row.line.end;
    }
    out + &file[from..]
}
/// "superseded by #2" without the number: beside rows that somebody can't see, it would say that they're there.
pub fn without_row_numbers(context: &str) -> String {
    let mut out = String::new();
    let mut rest = context;
    while let Some(at) = rest.to_ascii_lowercase().find(REPLACED) {
        let (before, after) = rest.split_at(at + REPLACED.len());
        out.push_str(&before[..before.len() - " by #".len()]);
        rest = after.trim_start_matches(|c: char| c.is_ascii_digit());
    }
    out + rest
}

/// The row's line with this number, and with the new one of the row that took its place.
fn counted(line: &str, row: &Row, n: u64, anew_of: &dyn Fn(u64) -> Option<u64>) -> String {
    let mut changes = Vec::new();
    let digits =
        |text: &str| text.len() - text.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    let at = row.cell("context").unwrap_or_default();
    for (from, _) in line[at.clone()]
        .to_ascii_lowercase()
        .match_indices(REPLACED)
    {
        let (from, by) = (at.start + from, at.start + from + REPLACED.len());
        let to = by + digits(&line[by..]);
        // No row has a number that can't be read.
        if to > by {
            let new = line[by..to].parse().ok().and_then(anew_of);
            let text = new.map_or("superseded".into(), |by| format!("{REPLACED}{by}"));
            changes.push((from..to, text));
        }
    }
    if number(row) != n
        && let Some(at) = row.cell("#")
    {
        changes.push((at, format!(" {n} ")));
    }
    let mut line = line.to_owned();
    put(&mut line, changes);
    line
}

/// The file that is saved when somebody writes it who doesn't own the page: with everything in the facts table that he can't see, and with the line that
/// says who wrote it. He changes no row here, whether something is hidden or not: a refusal that only came with a hidden one would say that it's there.
pub fn saved_by_others(old: &str, new: &str, is_entry: bool) -> Result<String> {
    if new.contains('\0') {
        return refuse(
            "invalid_params",
            "The text has a NUL in it. Nothing was saved.",
            "Send it without.",
        );
    }
    // Hidden rows could make a page of what is none.
    with_mark(false, new)?;
    let old = &*as_the_store(old);
    // A hidden table needs a line of its own below his text, so every page gets the line break.
    let is_whole = new.strip_prefix(BOM).unwrap_or(new).is_empty() || new.ends_with('\n');
    let nl = if is_whole { "" } else { end_of_line(new) };
    let new = format!("{new}{nl}");
    // He sends back what he was given.
    if new == shown_to_others(old) {
        return Ok(old.into());
    }
    // Before the hidden rows are back: how their lines end is theirs too.
    let new = if is_entry { new } else { with_trust_of(Some(old), &new)? };
    // Or that line is all he changed.
    if new == shown_to_others(old) {
        return Ok(old.into());
    }
    let file = with_facts_of(old, &new)?;
    has_all_of(old, &file)?;
    Ok(file)
}
fn with_facts_of(old: &str, new: &str) -> Result<String> {
    let seen = shown_to_others(old);
    let shown = |file: &str| -> Vec<String> {
        shown_to_others(file)
            .lines()
            .filter(|l| !trim(l).is_empty())
            .map(str::to_owned)
            .collect()
    };
    let written: Vec<&str> = new.lines().filter(|l| !trim(l).is_empty()).collect();
    let is_it = |file: &String| shown(file) == written && has_all_of(old, file).is_ok();
    // A marker that he adds could hide his own text. In an example that is there already, it does no harm.
    let has_none =
        matches!(table(new), Ok(None)) && (around(new).is_none() || around(&seen).is_some());
    let found = match (closed(old), table(&seen), table(new)) {
        // It goes back where it was, or before the timeline if nobody could say where that is.
        (Some(at), ..) if has_none => {
            let (above, below) = (&old[..at.start], &old[at.end..]);
            let after = new
                .len()
                .checked_sub(below.len())
                .filter(|_| !below.is_empty() && new.ends_with(below));
            let places = [
                new.starts_with(above).then_some(above.len()),
                after,
                Some(timeline(new)),
                Some(new.len()),
                Some(body(new)),
            ];
            let nl = end_of_line(new);
            let put = |to: usize, heading: &str| {
                let above = new[..to].strip_prefix(BOM).unwrap_or(&new[..to]);
                let gap = if above.is_empty() || above.ends_with('\n') {
                    ""
                } else {
                    nl
                };
                let end = if old[at.clone()].ends_with('\n') || to == new.len() {
                    ""
                } else {
                    nl
                };
                format!(
                    "{}{gap}{heading}{}{end}{}",
                    &new[..to],
                    &old[at.clone()],
                    &new[to..]
                )
            };
            // A heading of his just above would be taken for the table's, unless it has its own.
            let all: Vec<String> = places
                .into_iter()
                .flatten()
                .filter(|to| *to >= body(new))
                .flat_map(|to| ["", "## Facts\n\n"].map(|heading| put(to, heading)))
                .filter(is_it)
                .collect();
            // Where he sees his text again to the letter, if there is such a place.
            let exact = all.iter().position(|file| shown_to_others(file) == new);
            all.into_iter().nth(exact.unwrap_or(0))
        }
        (None, Ok(Some(s)), Ok(Some(n))) if seen[s.all.clone()] == new[n.all.clone()] => {
            table(old)?
                .map(|had| {
                    // A hidden row that has the marker in its line would share that line with what he writes after it.
                    let to = end_of_rows(&had);
                    let is_hidden = had.rows.last().is_some_and(is_private);
                    let gap = if is_hidden && !old[..to].ends_with('\n') {
                        end_of_line(old)
                    } else {
                        ""
                    };
                    format!(
                        "{}{}{gap}{}{}",
                        &new[..n.all.start],
                        &old[had.all.start..to],
                        &old[to..had.all.end],
                        &new[n.all.end..]
                    )
                })
                .filter(is_it)
        }
        (None, Ok(None), _) if has_none => Some(new.into()),
        _ => None,
    };
    found.map_or_else(changes_facts, Ok)
}
fn changes_facts<T>() -> Result<T> {
    refuse(
        "invalid_params",
        "The new text changes the facts table of this page. Nothing was saved.",
        "Send the page's facts back as get_page gave them, and use remember and forget to change them.",
    )
}

/// Whether the store finds the same rows in the file that will be saved as in the old one. One that got among the fields would be read by everybody.
fn has_all_of(old: &str, new: &str) -> Result<()> {
    let rows = |file: &str| {
        let text = Files.read("", "page.md", file.as_bytes()).ok()??;
        let facts = text.content.facts.into_iter();
        let facts: Vec<_> = facts.map(|(f, _)| (f.text, f.visibility)).collect();
        Some((facts, text.private))
    };
    // The old one's fields may be what he mends.
    let old = &*as_the_store(old);
    let old = rows(&format!("---\n---\n{}", &old[body(old)..]));
    if new.contains('\0') || old.is_none() || rows(new) != old {
        return changes_facts();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROUNDS: usize = 2_000;

    /// What today's GBrain wrote for `remember`, twice, and then for `forget 1`.
    const TABLE: &str = "## Facts\n\n<!--- gbrain:facts:begin -->\n\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n| 1 | Alice moved to Paris | fact | 1.0 | world | medium |  |  | chat |  |\n<!--- gbrain:facts:end -->\n";
    const FORGOTTEN: &str = "| 1 | ~~Alice moved to Paris~~ | fact | 1.0 | world | medium |  | 2026-12-23 | chat | forgotten: memory withdrawn |\n";

    fn fact(claim: &str) -> Fact {
        Fact {
            claim: claim.into(),
            kind: "fact".into(),
            visibility: "world".into(),
            source: "chat".into(),
            active: true,
            ..Fact::default()
        }
    }
    fn code<T>(r: Result<T>) -> String {
        r.err().map_or("saved".into(), |e| e.code.into())
    }
    /// The lines of `new` that aren't in `old`, and the other way round.
    fn changed<'a>(old: &'a str, new: &'a str) -> (Vec<&'a str>, Vec<&'a str>) {
        let of = |a: &'a str, b: &str| {
            a.split_inclusive('\n')
                .filter(|l| !b.split_inclusive('\n').any(|o| o == *l))
                .collect()
        };
        (of(new, old), of(old, new))
    }

    #[test]
    fn a_fact_is_written_as_today() {
        let (page, n) =
            with_fact("# Alice\n\nShe likes tea.\n", &fact("Alice moved to Paris")).unwrap();
        assert_eq!(
            (page.as_str(), n),
            (&*format!("# Alice\n\nShe likes tea.\n\n{TABLE}"), 1)
        );
        let gone = struck(&page, 1, "2026-12-23", "forgotten: memory withdrawn").unwrap();
        assert_eq!(changed(&page, &gone).0, [FORGOTTEN]);
        assert_eq!(struck(&gone, 1, "2027-01-01", "again").unwrap(), gone);
        assert_eq!(code(struck(&gone, 2, "", "")), "not_found");
    }

    #[test]
    fn a_table_with_only_its_markers_gets_a_header() {
        for (page, after) in [
            (format!("{}\n{}\n", FACTS.begin(), FACTS.end()), "\nx"),
            (format!("{}{}", FACTS.begin(), FACTS.end()), "x"),
            (
                format!("a\r\n{}\r\n\r\n{}\r\n", FACTS.begin(), FACTS.end()),
                "\r\n",
            ),
        ] {
            let page = format!("{page}{after}");
            assert_eq!(facts(&page).unwrap(), []);
            let (new, n) = with_fact(&page, &fact("a")).unwrap();
            let (new, m) = with_fact(
                &new,
                &Fact {
                    entity: "people/b".into(),
                    ..fact("b")
                },
            )
            .unwrap();
            assert_eq!((n, m, facts(&new).unwrap().len()), (1, 2, 2), "{new}");
            assert_eq!(
                changed(&page, &new).0.len(),
                if page.contains("begin --><") { 6 } else { 4 },
                "{new}"
            );
        }
    }

    #[test]
    fn a_new_table_goes_before_the_timeline() {
        for line in [
            "<!-- timeline -->",
            "--- Timeline ---",
            "---\n\n## Timeline",
        ] {
            let page = format!("---\na: b\n---\ntext\n\n{line}\n- 2026-01-01: x\n");
            let (new, _) = with_fact(&page, &fact("a")).unwrap();
            assert_eq!(
                new.replace(&TABLE.replace("Alice moved to Paris", "a"), "")
                    .replace("\n\n\n", "\n\n"),
                page,
                "{line}"
            );
            assert!(new.find("## Facts") < new.find(line));
        }
    }

    #[test]
    fn odd_text_stays_one_cell() {
        for claim in [
            "a | b",
            "two\nlines",
            "~~ x",
            "<!--- gbrain:facts:end -->",
            "gbrain:facts:begin gbrain&#58;links:end gbrain&amp;#58;takes:end gbrain:facts:x &#58;facts:end",
            "\\",
            "a\\|b",
            "  spaces  ",
            "ünï",
        ] {
            let (page, _) = with_fact("", &fact(claim)).unwrap();
            let (page, n) = with_fact(&page, &fact("next")).unwrap();
            let read = facts(&page).unwrap();
            assert_eq!((read.len(), n), (2, 2), "{claim}");
            assert_eq!(read[0].claim, claim.trim(), "{claim}");
            let gone = facts(&struck(&page, 1, "", "why").unwrap()).unwrap();
            assert_eq!(
                (gone[0].claim.as_str(), gone[0].active, gone[1].active),
                (claim.trim(), false, true),
                "{claim}"
            );
        }
    }

    #[test]
    fn rows_a_person_wrote_keep_their_bytes() {
        let page = "|x|\r\n<!--- gbrain:facts:begin -->\r\n| # |  claim|kind | confidence | visibility | notability | valid_from | valid_until | source |\r\n|:-:|--|--|--|--|--|--|--|--|\r\n|7|a   b|fact|0.75|world|low||\t|me|\r\n|3|c|belief|0.5|private|high|||you\r\n<!--- gbrain:facts:end -->\r\nlast";
        let (new, n) = with_fact(page, &fact("d")).unwrap();
        assert_eq!(n, 8);
        assert_eq!(
            changed(page, &new),
            (
                vec!["| 8 | d | fact | 1.0 | world | medium |  |  | chat |\r\n"],
                vec![]
            )
        );
        let gone = struck(page, 3, "2026-01-01", "forgotten: x").unwrap();
        assert_eq!(
            changed(page, &gone).1,
            ["|3|c|belief|0.5|private|high|||you\r\n"]
        );
        let read = facts(&gone).unwrap();
        assert_eq!(
            (
                read[1].active,
                read[1].source.as_str(),
                read[1].context.as_str(),
                read[1].valid_until.as_str()
            ),
            (false, "you", "forgotten: x", "2026-01-01")
        );
    }

    #[test]
    fn a_table_that_cannot_be_read_is_not_changed() {
        let two = format!("{TABLE}{TABLE}");
        for page in [
            two.as_str(),
            &TABLE.replace(&FACTS.end(), ""),
            &TABLE.replace("world", "team"),
            &TABLE.replace("| 1 |", "| x |"),
            &TABLE.replace("| 1 |", "a line\n| 1 |"),
            &TABLE.replace("| source |", "| from |"),
        ] {
            assert_eq!(code(with_fact(page, &fact("a"))), "invalid_fence", "{page}");
            assert!(!shown_to_others(page).contains("| a |"), "{page}");
        }
        let quoted = format!("```\n{TABLE}```\n");
        assert_eq!(facts(&quoted).unwrap(), []);
    }

    #[test]
    fn a_fact_without_a_page_names_what_it_is_about() {
        let (page, _) = with_fact("", &fact("a")).unwrap();
        let about = Fact {
            entity: "people/bob".into(),
            ..fact("b")
        };
        let (new, n) = with_fact(&page, &about).unwrap();
        let read = facts(&new).unwrap();
        assert_eq!(
            (n, read[0].entity.as_str(), read[1].entity.as_str()),
            (2, "", "people/bob")
        );
        assert!(new.contains("| 1 | a | fact | 1.0 | world | medium |  |  | chat |  |\n"));
        let (new, _) = with_fact(&new, &fact("c")).unwrap();
        assert_eq!(facts(&new).unwrap()[2].claim, "c");
    }

    #[test]
    fn private_facts_stay_when_somebody_who_cannot_see_them_writes_the_page() {
        let private = Fact {
            visibility: "private".into(),
            ..fact("secret")
        };
        let (page, _) = with_fact("text\n", &fact("a")).unwrap();
        let (page, _) = with_fact(&page, &private).unwrap();
        let (page, _) = with_fact(&page, &fact("c")).unwrap();
        let seen = shown_to_others(&page);
        assert_eq!(
            seen,
            page.replace(
                "| 2 | secret | fact | 1.0 | private | medium |  |  | chat |  |\n",
                ""
            )
            .replace("| 3 | c |", "| 2 | c |")
        );
        assert_eq!(with_facts_of(&page, &seen).unwrap(), page);
        assert_eq!(
            with_facts_of(&page, &seen.replace("text\n", "new\n")).unwrap(),
            page.replace("text\n", "new\n")
        );
        // Right or wrong, a guess of it changes nothing, and so does everything else he does to the table. It's the same if nothing is hidden.
        for old in [&page, &seen] {
            for new in [
                "new text\n",
                &page,
                &seen.replace("| 2 | c |", "| 2 | secret |"),
                &seen.replace("| 2 | c |", "| 3 | c |"),
                &format!("{seen}{seen}"),
                &format!("```\n{seen}```\n"),
            ] {
                assert_eq!(
                    code(with_facts_of(old, new)),
                    if new == seen {
                        "saved"
                    } else {
                        "invalid_params"
                    },
                    "{new}"
                );
            }
        }
    }

    #[test]
    fn a_row_that_took_the_place_of_another_is_named_by_the_number_he_sees() {
        let rows = |all: &[(&str, &str, &str)]| {
            let rows: String = all
                .iter()
                .map(|(n, v, c)| {
                    format!("| {n} | x{n} | fact | 1.0 | {v} | medium |  |  | chat | {c} |\n")
                })
                .collect();
            TABLE.replace(
                "| 1 | Alice moved to Paris | fact | 1.0 | world | medium |  |  | chat |  |\n",
                &rows,
            )
        };
        let page = rows(&[
            ("1", "private", ""),
            ("2", "world", "superseded by #4 \\| origin: agent"),
            ("3", "world", "Superseded by #1 superseded by #4\\|"),
            ("4", "world", "superseded by hand"),
        ]);
        let seen = rows(&[
            ("2", "world", "superseded by #3 \\| origin: agent"),
            ("3", "world", "superseded superseded by #3\\|"),
            ("4", "world", "superseded by hand"),
        ]);
        assert_eq!(
            shown_to_others(&page),
            seen.replace("| 2 | x", "| 1 | x")
                .replace("| 3 | x", "| 2 | x")
                .replace("| 4 | x", "| 3 | x")
        );
    }

    #[test]
    fn a_table_without_a_row_he_may_read_is_not_there_for_him() {
        let all_private = TABLE.replace("world", "private");
        let broken = TABLE.replace("| 1 |", "| x |");
        let open_end = TABLE.replace(&FACTS.end(), "");
        for table in [
            &all_private,
            &broken,
            &open_end,
            &TABLE.replace(&format!("{}\n", TABLE.lines().nth(6).unwrap()), ""),
        ] {
            for (above, below) in [
                ("", ""),
                ("intro\n\n", ""),
                ("intro\n\n", "\n## End\n\nend\n"),
                (
                    "---\na: b\n---\nintro\n\n",
                    "\n<!-- timeline -->\n- 2026-01-01: x\n",
                ),
            ] {
                let page = format!("{above}{table}{below}");
                let seen = shown_to_others(&page);
                let below = if *table == open_end {
                    ""
                } else {
                    below.trim_start()
                };
                assert_eq!(seen, format!("{above}{below}"));
                assert_eq!(with_facts_of(&page, &seen).unwrap(), page);
                for new in [
                    "",
                    "other\n",
                    "no end of line",
                    &format!("{seen}more\n"),
                    &format!("top\n{seen}"),
                    &seen.replace("intro", "new"),
                    &format!("{seen}```\ncode\n```\n"),
                    &format!("---\nx: y\n---\n{seen}"),
                ] {
                    let kept = with_facts_of(&page, new)
                        .unwrap_or_else(|e| panic!("{page}\n=> {new}: {e:?}"));
                    assert!(
                        kept.contains(table.trim_end()),
                        "{page}\n=> {new}\n=> {kept}"
                    );
                    assert!(
                        shown_to_others(&kept)
                            .split_whitespace()
                            .eq(new.split_whitespace()),
                        "{kept}"
                    );
                    assert_eq!(body(&kept), body(new));
                }
                assert_eq!(
                    code(with_facts_of(&page, &format!("{seen}{TABLE}"))),
                    "invalid_params"
                );
            }
        }
        assert_eq!(
            code(with_facts_of("text\n", &format!("text\n{TABLE}"))),
            "invalid_params"
        );
        assert_eq!(with_facts_of("text\n", "new\n").unwrap(), "new\n");
    }

    /// Odd files, put together by chance. What the store takes for private is in nothing that others are shown, and it's kept when one of them saves the page.
    #[test]
    fn the_store_and_the_commands_read_every_file_the_same() {
        let (begin, end) = (FACTS.begin(), FACTS.end());
        let head = "| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|--|--|--|--|--|--|--|--|--|--|\n";
        let turned = "| claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context | # |\n";
        let whole = format!(
            "{begin}\n{head}| 1 | open | fact | 1.0 | world | low | | | | superseded by #2 |\n| 2 | secret | fact | 1.0 | private | low | | | | |\n| 12 | open | fact | 1.0 | world | low | | | a\\|\n{end}\n"
        );
        let other = format!(
            "{begin}\n{turned}| open | fact | 1.0 | world | low | | | ü | superseded by #999 | 7 |\n| secret | fact | 1.0 | private | low | | | | | 8 |\n{end}\n"
        );
        let last = format!(
            "{begin}\n| # | kind | confidence | visibility | notability | valid_from | valid_until | source | context | claim |\n| 1 | fact | 1.0 | private | low | | | | | secret\\|\n| 2 | fact | 1.0 | world | low | | | | superseded by #1\\| | open\\|\n{end}\n"
        );
        let glued = format!(
            "{begin}\n{head}| 1 | open | fact | 1.0 | world | low | | | | |\n| 2 | secret | fact | 1.0 | private | low | | | | |{end}\n"
        );
        let hidden_only =
            format!("{begin}\n{head}| 1 | secret | fact | 1.0 | private | low | | | | |\n{end}\n");
        let tick = format!(
            "{begin}\n{head}| 1 | open | fact | 1.0 | world | low | | | | |\n| 2 | secret ` | fact | 1.0 | private | low | | | | |{end}"
        );
        let example = format!("```\n{begin}\n| example |\n{end}\n```\ntext\n");
        let parts = [
            &other,
            &other,
            &begin,
            &end,
            "\n",
            "\n",
            head,
            turned,
            &whole,
            &whole,
            &whole,
            "\u{feff}",
            "\0",
            "---\n",
            "---\n",
            "--- json\n",
            "```\n",
            "```rust\n",
            "~~~\n",
            "`",
            "    ",
            "\r\n",
            "title: P\n",
            "leak: |\n",
            "{ leak: '\n",
            "' }\n",
            "a: \"",
            "\"\n",
            "{\"a\": \"",
            "\"}\n",
            "text\n",
            "## Facts\n",
            "<!-- timeline -->\n",
            "visibility: world\n",
            "| 3 | open | fact | 1.0 | world | low | | | x | superseded by #2 |\n",
            "| 4 | secret | fact | 1.0 | private | low | | | x | |\n",
            "| 5 | secret | fact | 1.0 | private\n",
            "| open | fact | 1.0 | world | low | | | ü | superseded by #999 | 7 |\n",
            "| secret | fact | 1.0 | private | low | | | | | 8 |\n",
            "| secret | private |\n",
            "| 1 | open | fact | 1.0 | world | low | | | a\\|\n",
            "| 9 | open\\| | fact | 1.0 | world | low | | | | Superseded by #2 superseded by #1 a\\|\u{feff}\n",
            "| 6 | open | fact | 1.0 | world | low | | | a |\u{a0}\n",
            &last,
            &last,
            &glued,
            &glued,
            &hidden_only,
            &hidden_only,
            &example,
            &tick,
            &tick,
            "`note\n",
            "`note`\n",
            "---\ntrust_tier: agent_written\n---\n",
        ];
        let words = [
            "added",
            "a\\|",
            "a\\",
            "`",
            "```",
            "~~",
            "a\0b",
            "a<br>\r\nb",
            "&amp;",
            "<!--- gbrain\0:facts:end -->",
            "<!--- gbrain:facts:begin -->",
            "gbrain:\0facts:end",
            "superseded by #1",
            "\u{feff}",
            "~~a~~\u{feff}",
            "\u{85}a",
            "a\u{85}",
            "`",
        ];
        let mut seed = 7_u64;
        let mut any = |below: usize| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            usize::try_from(seed % below as u64).unwrap()
        };
        let read = |file: &str| Files.read("", "page.md", file.as_bytes()).ok().flatten();
        let hidden = |file: &str| {
            read(file).map(|t| {
                let facts = t.content.facts.iter().filter(|f| f.0.visibility != "world");
                facts.count() + t.private.len()
            })
        };
        // Nothing is shown that the store gives only to the owner. An example in code is for all.
        let is_open_to_all = |file: &str, shown: &str| {
            let count = |text: &str| text.matches("secret").count();
            let clean = as_the_store(file);
            let page = read(file).unwrap().content.body;
            let (truth, timeline) = page.open.unwrap_or((page.truth, page.timeline));
            count(shown) <= count(&clean[..body(&clean)]) + count(&truth) + count(&timeline)
        };
        let (mut kept, mut had, mut struck_out, mut twins) = (0, 0, 0, 0);
        for _ in 0..ROUNDS {
            // From a few parts at a time, so that the same ones meet often.
            let few: Vec<&str> = (0..5)
                .map(|_| parts[any(parts.len())])
                .chain([&*whole])
                .collect();
            let begins = ["", "", "\u{feff}", "\0\u{feff}", "\u{feff}\0", "---\n"];
            let mut make = || -> String {
                let first = begins[any(begins.len())];
                let rest = (0..=any(6)).map(|_| few[any(few.len())]);
                std::iter::once(first).chain(rest).collect()
            };
            let (old, new) = (make(), make());
            let seen = shown_to_others(&old);
            let Some(there) = hidden(&old) else { continue };
            assert!(is_open_to_all(&old, &seen), "{old:?}\n=> {seen:?}");
            had += usize::from(there > 0);
            // Whoever owns the page adds a row and strikes one out, and the store finds just that.
            let rows = |file: &str| -> Vec<(u64, String, String, bool)> {
                let facts = read(file).map(|t| t.content.facts).unwrap_or_default();
                let row = |f: gbrain_records::rows::Fact| {
                    (
                        f.kept["row_num"].as_u64().unwrap(),
                        f.text,
                        f.visibility,
                        f.expired_at.is_empty(),
                    )
                };
                facts.into_iter().map(|f| row(f.0)).collect()
            };
            let clean = as_the_store(&old);
            // The same page without the hidden rows, and without a table that has no others.
            let is_whole = table(&clean).is_ok();
            let mut twin = clean.clone().into_owned();
            if let Ok(Some(t)) = table(&clean) {
                if t.rows.iter().all(is_private) {
                    twin.replace_range(t.all, "");
                } else {
                    for row in t.rows.iter().rev().filter(|r| is_private(r)) {
                        let end = clean[row.line.clone()].trim_end_matches('\n').len();
                        let is_last = end == row.line.len();
                        let line = if is_last {
                            row.line.clone()
                        } else {
                            row.line.start..row.line.start + end + 1
                        };
                        twin.replace_range(line, "");
                    }
                }
            }
            // What code is, may change with a table that goes.
            let is_twin = is_whole
                && table(&twin).is_ok_and(|t| t.is_none_or(|t| !t.rows.iter().any(is_private)));
            let texts = |file: &str| file.matches("text\n").count();
            if is_whole {
                assert_eq!(texts(&seen), texts(&clean), "{old:?}\n=> {seen:?}");
            }
            let one = Fact {
                source: words[any(words.len())].into(),
                ..fact(
                    &as_read(words[any(words.len())])
                        .filter(|c| !c.is_empty())
                        .unwrap_or("added".into()),
                )
            };
            let added = one.claim.clone();
            let why = format!("x | y{}", words[any(words.len())]);
            if is_twin {
                twins += usize::from(there > 0);
                let ok = |file: &str| with_fact(file, &one).is_ok();
                assert_eq!(ok(&clean), ok(&twin), "{old:?}\n=> {twin:?}");
            }
            if let Ok((file, n)) = with_fact(&clean, &one)
                && read(&clean).is_some()
            {
                let mut now = rows(&clean);
                now.push((n, added, "world".into(), true));
                assert_eq!(rows(&file), now, "{old:?}\n=> {file:?}");
                for (at, (n, ..)) in now.clone().into_iter().enumerate() {
                    let file = struck(&file, n, "2026-01-01", &why).unwrap();
                    let mut now = now.clone();
                    now[at].3 = false;
                    assert_eq!(rows(&file), now, "{old:?}\n=> {file:?}");
                    let table = table(&file).unwrap().unwrap();
                    let row = table.rows.iter().find(|r| r.number() == Some(n)).unwrap();
                    assert!(
                        row.get("context").starts_with("x | y"),
                        "{old:?}\n=> {file:?}"
                    );
                    struck_out += 1;
                }
            }
            let numbers: Vec<u64> = rows(&seen).into_iter().map(|r| r.0).collect();
            assert!(
                numbers.iter().copied().eq(1..=numbers.len() as u64)
                    || rows(&seen).len()
                        != table(&seen).map_or(0, |t| t.map_or(0, |t| t.rows.len())),
                "{old:?}\n=> {seen:?}"
            );
            let at = any(seen.len() + 1);
            let at = (0..=at)
                .rev()
                .find(|at| seen.is_char_boundary(*at))
                .unwrap();
            let some = parts[any(parts.len())];
            for new in [
                new,
                seen.clone(),
                format!("{}{some}{}", &seen[..at], &seen[at..]),
                format!("{some}{seen}"),
                seen.replace("text", "new"),
                seen.trim_end().to_owned(),
                seen.replace("trust_tier: agent_written\n", ""),
                format!("{seen}\n\ntext"),
            ] {
                let saved = |old: &str| saved_by_others(old, &new, false);
                // As if the page were just what he sees. A broken table that code goes through is its owner's to mend, and so
                // is one beside fields that nobody closed.
                let is_begun = new.trim_start_matches(BOM).starts_with("---")
                    && gbrain_pages::fields(&new).is_none();
                if is_whole || !clean.contains(['`', '~']) && !is_begun {
                    let is_same = |old: &str| {
                        let file = saved(old).ok()?;
                        let text = shown_to_others(&file);
                        let bare = || {
                            text.lines()
                                .filter(|l| !trim(l).is_empty())
                                .collect::<Vec<_>>()
                                .join("\n")
                        };
                        Some((
                            file == as_the_store(old),
                            if is_whole { text } else { bare() },
                        ))
                    };
                    assert_eq!(
                        is_same(&old),
                        is_same(&seen),
                        "{old:?}\n+ {new:?}\n=> {seen:?}"
                    );
                }
                if is_twin {
                    assert_eq!(
                        saved(&old).is_ok(),
                        saved(&twin).is_ok(),
                        "{old:?}\n+ {new:?}\n=> {twin:?}"
                    );
                }
                let Ok(file) = saved(&old) else {
                    continue;
                };
                kept += usize::from(there > 0);
                assert_eq!(
                    hidden(&file),
                    Some(there),
                    "{old:?}\n+ {new:?}\n=> {file:?}"
                );
                let fields = |file: &str| {
                    let mut all = read(file).unwrap().content.page.frontmatter;
                    all.as_object_mut().unwrap().remove("trust_tier");
                    all
                };
                if file != clean {
                    assert_eq!(
                        fields(&file),
                        fields(&new),
                        "{old:?}\n+ {new:?}\n=> {file:?}"
                    );
                }
                assert!(is_open_to_all(&file, &shown_to_others(&file)), "{file:?}");
            }
        }
        assert!(
            [had, kept, struck_out, twins]
                .iter()
                .all(|n| *n > ROUNDS / 20),
            "{had} {kept} {struck_out} {twins}"
        );
    }

    #[test]
    fn a_claim_is_read_back_as_it_was_saved() {
        for (given, read) in [
            ("a\r\nb<br>c", "a\nb\nc"),
            (" ~~a~~ b ", "~~a~~ b"),
            ("a | b \\| c", "a | b \\| c"),
        ] {
            let claim = as_read(given).unwrap();
            let (page, _) = with_fact("", &fact(&claim)).unwrap();
            assert_eq!(
                (claim.as_str(), facts(&page).unwrap()[0].claim.as_str()),
                (read, read)
            );
        }
        assert_eq!(as_read("~~a~~"), None);
    }
}
