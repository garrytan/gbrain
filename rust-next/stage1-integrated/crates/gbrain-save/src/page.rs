//! A page's file as text. Every change here leaves the bytes it isn't about as they are.

use crate::facts::timeline;
use crate::{Result, refuse};
use gbrain_pages::text::{lines, timeline_heading, without_code};
use gbrain_records::files::Pages;
use gbrain_records::trust::lower;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::ops::Range;

pub const EDITS_MOST: usize = 50;
pub const MATCHES_MOST: usize = 100;
/// Facts and takes have commands of their own.
const MARKERS: [&str; 4] = [
    "<!--- gbrain:facts:begin -->",
    "<!--- gbrain:facts:end -->",
    "<!--- gbrain:takes:begin -->",
    "<!--- gbrain:takes:end -->",
];

/// What a command writes is an agent's, also on the command line.
const AGENT: &str = "agent_written";

/// Names the version of a file that a change is based on. The same bytes always have the same one, also after a rebuild.
pub fn revision(file: &str) -> String {
    Sha256::digest(file)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Some editors begin a file with it. It belongs to no line.
pub(crate) const BOM: char = '\u{feff}';

/// Where the text below the page's fields begins.
pub(crate) fn body(file: &str) -> usize {
    let mark = if file.starts_with(BOM) {
        BOM.len_utf8()
    } else {
        0
    };
    gbrain_pages::fields(file).map_or(mark, |f| f.body)
}

/// What a file says about who may read it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Mark {
    None,
    World,
    Private,
    /// Its fields can't be read, or say something else. Taking it for "not private" would open the page.
    Unclear(String),
}

/// As the store reads it.
pub fn mark(file: &str) -> Mark {
    match gbrain_pages::Files.read("", "page.md", file.as_bytes()) {
        Err(why) => Mark::Unclear(why),
        Ok(text) => match text
            .as_ref()
            .and_then(|t| t.content.page.frontmatter["visibility"].as_str())
        {
            Some("private") => Mark::Private,
            Some(_) => Mark::World,
            None => Mark::None,
        },
    }
}

/// Whether it has a list of readers, and doesn't say itself that this makes it private here.
pub fn names_its_readers(file: &str) -> bool {
    let fields = gbrain_pages::fields(file).map(|f| &file[f.at]);
    fields.is_some_and(|f| {
        let has = |key: &str| {
            f.lines().any(|l| {
                l.split_once(':')
                    .is_some_and(|(k, _)| k.trim().trim_matches(['"', '\'']) == key)
            })
        };
        has("readable_by") && !f.lines().any(|l| l.trim() == "visibility: private")
    })
}

/// Everybody who reads the source may read it. A slip in the mark, such as `visibility: Private`, opens nothing.
pub fn is_open(file: &str) -> bool {
    match mark(file) {
        Mark::Private => false,
        Mark::None | Mark::World => true,
        Mark::Unclear(_) => !["visibility", "readable_by"]
            .iter()
            .any(|k| file.to_lowercase().contains(k)),
    }
}

/// The new file of a page, still marked private if the new text says nothing about it. Only a text that says `visibility: world` lifts the mark.
pub fn with_mark(is_private: bool, new: &str) -> Result<String> {
    let unclear = |why: &str| {
        refuse(
            "invalid_frontmatter",
            format!("The page's fields can't be read: {why}. Nothing was saved."),
            "Correct the lines between the two --- lines. Who may read the page is one line there: `visibility: private` or `visibility: world`.",
        )
    };
    match mark(new) {
        Mark::Unclear(why) => return unclear(&why),
        Mark::None if is_private => {}
        _ => return Ok(new.into()),
    }
    let kept = with_field(new, "visibility", "private");
    if mark(&kept) == Mark::Private {
        Ok(kept)
    } else {
        unclear("the page is private, and that can't be added to them")
    }
}

/// Sets one line of the page's fields. Fields in JSON have no lines, and stay.
fn with_field(file: &str, name: &str, value: &str) -> String {
    let nl = if file.contains("\r\n") { "\r\n" } else { "\n" };
    let Some(gbrain_pages::Fields { json, at, .. }) = gbrain_pages::fields(file) else {
        let (mark, text) = file.split_at(body(file));
        return format!("{mark}---{nl}{name}: {value}{nl}---{nl}{nl}{text}");
    };
    if json {
        return file.into();
    }
    let is_it = |line: &str| {
        line.split_once(':')
            .is_some_and(|(n, _)| n.trim_end().trim_matches(['"', '\'']) == name)
    };
    let mut is_in_it = false;
    let others = file[at.clone()].split_inclusive('\n').filter(|line| {
        is_in_it = is_it(line) || is_in_it && line.starts_with([' ', '\t']);
        !is_in_it
    });
    let others: String = others.collect();
    format!(
        "{}{others}{name}: {value}{nl}{}",
        &file[..at.start],
        &file[at.end..]
    )
}

/// How far the store trusts a page.
fn trust(file: &str) -> String {
    let read = gbrain_pages::Files
        .read("", "page.md", file.as_bytes())
        .ok()
        .flatten();
    read.map_or_else(|| AGENT.into(), |t| t.content.page.trust)
}

/// The new file of a page, with a line that says that an agent wrote it, as in today's GBrain. Without that it would count as the owner's own note
/// once the brain is made again from its files. It never raises what the page said before.
pub fn with_trust_of(old: Option<&str>, new: &str) -> Result<String> {
    let (was, says) = (old.map_or_else(|| AGENT.into(), trust), trust(new));
    let is = lower(lower(AGENT, &was), &says);
    let read = gbrain_pages::Files
        .read("", "page.md", new.as_bytes())
        .ok()
        .flatten();
    let is_too_high = |line: &str| line != is && lower(line, is) == is;
    if is == says
        && !read.is_some_and(|t| {
            t.content.page.frontmatter["trust_tier"]
                .as_str()
                .is_some_and(is_too_high)
        })
    {
        return Ok(new.into());
    }
    let marked = with_field(new, "trust_tier", is);
    if trust(&marked) == is && mark(&marked) == mark(new) {
        return Ok(marked);
    }
    refuse(
        "invalid_frontmatter",
        "The page's fields can't take the line that says who wrote it. Nothing was saved.",
        format!(
            "Write them as one line each between the two --- lines, and add `trust_tier: {is}`."
        ),
    )
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Edit {
    pub old_text: String,
    pub new_text: String,
    pub expect_matches: Option<usize>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Replace,
    Append,
    Prepend,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Section {
    pub heading: String,
    pub mode: Mode,
    pub content: String,
    pub occurrence: Option<usize>,
    #[serde(default)]
    pub create_if_missing: bool,
}

/// Where facts and takes are, markers included. One without an end reaches to the end of the file.
fn guarded(file: &str) -> Vec<Range<usize>> {
    let (mut out, file) = (Vec::new(), without_code(file, true));
    for pair in MARKERS.chunks(2) {
        let mut from = 0;
        while let Some(at) = file[from..].find(pair[0]).map(|n| n + from) {
            let end = file[at..]
                .find(pair[1])
                .map_or(file.len(), |n| at + n + pair[1].len());
            out.push(at..end);
            from = end;
        }
    }
    out
}

pub(crate) fn no_markers(text: &str) -> Result<()> {
    if MARKERS.iter().any(|m| text.contains(m)) {
        return refuse(
            "edit_protected_span",
            "The new text has the marker of a facts or takes table. Nothing was saved.",
            "Use remember and forget for facts.",
        );
    }
    Ok(())
}

/// All of them in order, or none.
pub fn edited(file: &str, edits: &[Edit]) -> Result<String> {
    if edits.is_empty() || edits.len() > EDITS_MOST {
        return refuse(
            "edit_invalid",
            format!("edits must be an array of 1 to {EDITS_MOST} replacements."),
            "Pass edits: [{ \"old_text\": \"…\", \"new_text\": \"…\" }] in the order to apply them.",
        );
    }
    let mut text = file.to_owned();
    for (n, edit) in edits.iter().enumerate() {
        let wanted = edit.expect_matches.unwrap_or(1);
        if edit.old_text.is_empty() || wanted == 0 || wanted > MATCHES_MOST {
            return refuse(
                "edit_invalid",
                format!(
                    "Edit {n} has an empty old_text, or an expect_matches outside 1 to {MATCHES_MOST}."
                ),
                "Quote enough of the page to match exactly once.",
            );
        }
        no_markers(&edit.new_text)?;
        let guarded = guarded(&text);
        let found: Vec<usize> = text.match_indices(&edit.old_text).map(|m| m.0).collect();
        // Two that overlap are two places as well.
        let overlaps = found.len() == 1 && {
            let next = found[0] + edit.old_text.chars().next().map_or(1, char::len_utf8);
            text[next..].contains(&edit.old_text)
        };
        if found.is_empty() {
            return refuse(
                "edit_no_match",
                format!("Edit {n}'s old_text was not found in the page. Nothing was saved."),
                "Copy old_text exactly, spaces included. Earlier edits of the same call are already in the text it is compared with.",
            );
        }
        if found.len() != wanted || edit.expect_matches.is_none() && overlaps {
            return refuse(
                "edit_ambiguous_match",
                format!(
                    "Edit {n}'s old_text matches {} places, not {wanted}. Nothing was saved.",
                    found.len().max(1 + usize::from(overlaps))
                ),
                "Quote more of the text around it, or pass expect_matches if every place is meant.",
            );
        }
        if found.iter().any(|at| {
            guarded
                .iter()
                .any(|g| *at < g.end && g.start < at + edit.old_text.len())
        }) {
            return refuse(
                "edit_protected_span",
                format!("Edit {n}'s old_text touches a facts or takes table. Nothing was saved."),
                "Use remember and forget for facts.",
            );
        }
        text = text.replace(&edit.old_text, &edit.new_text);
    }
    Ok(text)
}

pub(crate) struct Heading<'a> {
    level: usize,
    name: &'a str,
    start: usize,
    /// Where its text starts.
    body: usize,
}

/// `# …` lines, without those in a code block or in the page's fields.
pub(crate) fn headings(file: &str) -> Vec<Heading<'_>> {
    let from = body(file);
    let seen = without_code(&file[from..], true);
    let mut out = Vec::new();
    for (at, line) in lines(&seen) {
        let bare = line.trim_start_matches(' ');
        let level = bare.chars().take_while(|c| *c == '#').count();
        let is_alone = bare.len() == level || bare[level..].starts_with(char::is_whitespace);
        if line.len() - bare.len() <= 3 && (1..=6).contains(&level) && is_alone {
            let (start, body) = (from + at, from + at + line.len());
            out.push(Heading {
                level,
                name: plain(&file[start..body]),
                start,
                body,
            });
        }
    }
    out
}

/// A heading's words, without its marks.
fn plain(heading: &str) -> &str {
    let name = heading.trim().trim_start_matches('#').trim();
    let open = name.trim_end_matches('#');
    if open.is_empty() || open.ends_with(char::is_whitespace) {
        open.trim_end()
    } else {
        name
    }
}

/// The heading that it names, as `left_out` compares it.
pub fn heading_of(asked: &Section) -> String {
    plain(&asked.heading).split_whitespace().map(str::to_lowercase).collect::<Vec<_>>().join(" ")
}

pub fn with_section(file: &str, asked: &Section) -> Result<String> {
    let wanted = plain(&asked.heading);
    if wanted.is_empty()
        || asked.heading.contains(['\n', '\r', '\0'])
        || asked.occurrence == Some(0)
    {
        return refuse(
            "edit_invalid",
            "section.heading must be one line of text, and section.occurrence at least 1.",
            "Pass the heading's text, for example \"Goals\".",
        );
    }
    no_markers(&asked.content)?;
    let nl = if file.contains("\r\n") { "\r\n" } else { "\n" };
    let content = asked.content.trim_matches(['\n', '\r']);
    let all = headings(file);
    let same = |a: &str| {
        a.split_whitespace()
            .map(str::to_lowercase)
            .eq(wanted.split_whitespace().map(str::to_lowercase))
    };
    let found: Vec<usize> = (0..all.len()).filter(|i| same(all[*i].name)).collect();
    if found.is_empty() {
        if !asked.create_if_missing {
            return refuse(
                "edit_no_match",
                format!("The page has no heading \"{wanted}\". Nothing was saved."),
                "Read the page for its headings, or pass create_if_missing: true.",
            );
        }
        let made = format!("## {wanted}");
        let (file, below) = match timeline_heading(&made) {
            Some(_) => (file, ""),
            None => file.split_at(timeline(file)),
        };
        let gap = if file.is_empty() || file.ends_with("\n\n") || file.ends_with("\r\n\r\n") {
            String::new()
        } else if file.ends_with('\n') {
            nl.into()
        } else {
            nl.repeat(2)
        };
        let end = if below.is_empty() { "" } else { nl };
        return Ok(format!("{file}{gap}{made}{nl}{nl}{content}{nl}{end}{below}"));
    }
    let at = match asked.occurrence {
        None if found.len() > 1 => {
            return refuse(
                "edit_ambiguous_match",
                format!(
                    "The page has {} headings \"{wanted}\". Nothing was saved.",
                    found.len()
                ),
                "Pass section.occurrence, counted from 1.",
            );
        }
        n => match found.get(n.unwrap_or(1) - 1) {
            Some(at) => *at,
            None => {
                return refuse(
                    "edit_no_match",
                    format!(
                        "The page has only {} headings \"{wanted}\". Nothing was saved.",
                        found.len()
                    ),
                    "Pass a smaller section.occurrence.",
                );
            }
        },
    };
    // Replacing takes the headings below it too. Adding to its end stays before them.
    let below = all[at + 1..]
        .iter()
        .find(|h| asked.mode != Mode::Replace || h.level <= all[at].level);
    // The timeline is below the last section, and no part of it.
    let dated = timeline(file);
    let end = if all[at].start < dated { dated } else { file.len() };
    let range = all[at].body..below.map_or(end, |h| h.start.min(end));
    if asked.mode == Mode::Replace
        && guarded(file)
            .iter()
            .any(|g| range.start < g.end && g.start < range.end)
    {
        return refuse(
            "protected_fence_in_section",
            format!(
                "The section \"{wanted}\" holds a facts or takes table, which replacing it would drop. Nothing was saved."
            ),
            "Use edits for the text around the table.",
        );
    }
    let (before, was, after) = (
        &file[..range.start],
        &file[range.clone()],
        &file[range.end..],
    );
    let open = if before.ends_with('\n') { "" } else { nl };
    if asked.mode == Mode::Replace {
        let gap = if after.is_empty() { "" } else { nl };
        let text = if content.is_empty() {
            String::new()
        } else {
            format!("{nl}{content}{nl}")
        };
        return Ok(format!("{before}{open}{text}{gap}{after}"));
    }
    if content.is_empty() {
        return Ok(file.into());
    }
    let text_end = was.trim_end().len();
    if asked.mode == Mode::Prepend {
        let text = was.len() - was.trim_start().len();
        // The first line keeps the spaces before it.
        let text_start = was[..text].rfind('\n').map_or(0, |n| n + 1);
        let gap = if text_end == 0 { "" } else { nl };
        let lead = if text_end == 0 {
            nl
        } else {
            &was[..text_start]
        };
        let rest = &was[if text_end == 0 { 0 } else { text_start }..];
        return Ok(format!(
            "{before}{open}{lead}{content}{nl}{gap}{rest}{after}"
        ));
    }
    let (kept, rest) = was.split_at(text_end);
    let lead = if text_end == 0 {
        nl.into()
    } else {
        nl.repeat(2)
    };
    let rest = if rest.is_empty() { nl } else { rest };
    Ok(format!("{before}{open}{kept}{lead}{content}{rest}{after}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const PAGE: &str = "---\r\ntitle: \"Alice\"   # odd  spacing\r\ntags: [a,   b]\r\n---\r\n# Alice\r\n\r\nShe likes tea.\t\r\n\r\n## Work\r\nAcme\r\n\r\n### Since\r\n2020\r\n\r\n## Notes\r\nlast, no line break";

    fn edit(old: &str, new: &str) -> Edit {
        Edit {
            old_text: old.into(),
            new_text: new.into(),
            expect_matches: None,
        }
    }
    fn section(heading: &str, mode: Mode, content: &str) -> Section {
        Section {
            heading: heading.into(),
            mode,
            content: content.into(),
            occurrence: None,
            create_if_missing: false,
        }
    }
    fn code<T>(r: Result<T>) -> String {
        r.err().map_or("saved".into(), |e| e.code.into())
    }

    #[test]
    fn what_is_put_at_the_start_of_a_section_takes_no_spaces_from_its_first_line() {
        let page = "## Steps\n\n    make\n    test\n";
        let new = with_section(page, &section("Steps", Mode::Prepend, "First:")).unwrap();
        assert_eq!(new, "## Steps\n\nFirst:\n\n    make\n    test\n");
    }

    #[test]
    fn an_edit_leaves_every_other_byte() {
        let new = edited(PAGE, &[edit("tea", "coffee"), edit("[a,   b]", "[a]")]).unwrap();
        assert_eq!(
            new,
            PAGE.replace("tea", "coffee").replace("[a,   b]", "[a]")
        );
    }

    #[test]
    fn an_edit_that_is_not_exact_changes_nothing() {
        assert_eq!(
            code(edited(PAGE, &[edit("tea", "x"), edit("tea", "y")])),
            "edit_no_match"
        );
        assert_eq!(
            code(edited("aXbXc", &[edit("X", "y")])),
            "edit_ambiguous_match"
        );
        assert_eq!(
            code(edited("aaa", &[edit("aa", "b")])),
            "edit_ambiguous_match"
        );
        assert_eq!(
            code(edited("ééé", &[edit("éé", "b")])),
            "edit_ambiguous_match"
        );
        assert_eq!(code(edited("a", &[edit("", "b")])), "edit_invalid");
        let all = Edit {
            expect_matches: Some(2),
            ..edit("X", "y")
        };
        assert_eq!(edited("aXbXc", &[all]).unwrap(), "aybyc");
        let table = format!("text\n{}\n| 1 | secret |\n{}\n", MARKERS[0], MARKERS[1]);
        assert_eq!(
            code(edited(&table, &[edit("secret", "x")])),
            "edit_protected_span"
        );
        assert_eq!(
            code(edited(&table, &[edit("text", MARKERS[1])])),
            "edit_protected_span"
        );
        assert_eq!(
            edited(&table, &[edit("text", "x")]).unwrap(),
            table.replacen("text", "x", 1)
        );
    }

    #[test]
    fn a_section_changes_alone() {
        let new = with_section(PAGE, &section("## work", Mode::Append, "Now at Beta")).unwrap();
        assert_eq!(new, PAGE.replace("Acme\r\n", "Acme\r\n\r\nNow at Beta\r\n"));
        let new = with_section(PAGE, &section("Work", Mode::Prepend, "First")).unwrap();
        assert_eq!(new, PAGE.replace("Acme\r\n", "First\r\n\r\nAcme\r\n"));
        let new = with_section(PAGE, &section("Work", Mode::Replace, "Beta")).unwrap();
        assert_eq!(
            new,
            PAGE.replace("Acme\r\n\r\n### Since\r\n2020\r\n", "\r\nBeta\r\n")
        );
        let new = with_section(PAGE, &section("Notes", Mode::Append, "more")).unwrap();
        assert_eq!(new, format!("{PAGE}\r\n\r\nmore\r\n"));
        assert_eq!(
            code(with_section(PAGE, &section("Goals", Mode::Append, "x"))),
            "edit_no_match"
        );
        let made = Section {
            create_if_missing: true,
            ..section("Goals", Mode::Append, "x")
        };
        assert_eq!(
            with_section(PAGE, &made).unwrap(),
            format!("{PAGE}\r\n\r\n## Goals\r\n\r\nx\r\n")
        );
    }

    #[test]
    fn a_heading_in_code_or_in_the_fields_is_none() {
        let file = "---\n# title\nkind: a\n---\n```\n# title\n```\n~~~~\n~~~\n# title\n~~~~\n# title\nx\n# title\ny\n";
        assert_eq!(headings(file).len(), 2);
        assert_eq!(
            code(with_section(file, &section("title", Mode::Append, "z"))),
            "edit_ambiguous_match"
        );
        let second = Section {
            occurrence: Some(2),
            ..section("title", Mode::Append, "z")
        };
        assert_eq!(
            with_section(file, &second).unwrap(),
            file.replace("y\n", "y\n\nz\n")
        );
    }

    #[test]
    fn a_section_ends_where_the_timeline_begins() {
        let days = "- **2025-01-10** | chat — Met\n";
        for below in [
            format!("<!-- timeline -->\n\n{days}"),
            format!("<!-- timeline -->\n\n{days}\n## Later\n\nx\n"),
            format!("<!-- timeline -->\n\n## Timeline\n\n{days}"),
            format!("---\n\n## Timeline\n\n{days}"),
        ] {
            let page = format!("# A\n\n## Work\n\nAcme\n\n{below}");
            for (mode, says) in [
                (Mode::Replace, "Beta"),
                (Mode::Append, "Acme\n\nBeta"),
                (Mode::Prepend, "Beta\n\nAcme"),
            ] {
                for nl in ["\n", "\r\n"] {
                    let new = with_section(&page.replace('\n', nl), &section("Work", mode, "Beta"));
                    let after = page.replace("Acme", says).replace('\n', nl);
                    assert_eq!(new.unwrap(), after);
                }
            }
            let mut new = section("Home", Mode::Append, "Porto");
            new.create_if_missing = true;
            let after = page.replace(&below, &format!("## Home\n\nPorto\n\n{below}"));
            assert_eq!(with_section(&page, &new).unwrap(), after);
        }
        // The timeline itself, and what is below it.
        let page = format!("# A\n\n<!-- timeline -->\n\n## Timeline\n\n{days}\n## Later\n\nx\n");
        let new = with_section(&page, &section("Later", Mode::Replace, "y")).unwrap();
        assert_eq!(new, page.replace("x\n", "y\n"));
        let new = with_section(&page, &section("Timeline", Mode::Replace, "")).unwrap();
        assert_eq!(new, page.replace(&format!("\n{days}"), ""));
    }

    #[test]
    fn a_save_keeps_the_mark_unless_it_says_otherwise() {
        assert!(
            !is_open("---\ntitle: A\nvisibility: 'private' # mine\n---\ntext\n")
                && is_open("---\ntitle: [\n---\ntext\n")
        );
        let kept = with_mark(true, "---\ntitle: B\n---\nnew\n").unwrap();
        assert_eq!(kept, "---\ntitle: B\nvisibility: private\n---\nnew\n");
        assert_eq!(
            with_mark(true, "no fields\n").unwrap(),
            "---\nvisibility: private\n---\n\nno fields\n"
        );
        for new in [
            "---\nvisibility: world\n---\n",
            "---\nvisibility: private\n---\n",
        ] {
            assert_eq!(with_mark(true, new).unwrap(), new);
        }
        for new in ["no fields", "---\ntitle: x\n---\n"] {
            assert_eq!(with_mark(false, new).unwrap(), new);
        }
        for odd in [
            "Visibility: private",
            "visibility: Private",
            "visibility: private\nvisibility: world",
            "visibility: [private]",
        ] {
            let file = format!("---\n{odd}\n---\n");
            assert_eq!(
                code(with_mark(false, &file)),
                "invalid_frontmatter",
                "{odd}"
            );
            let kept = with_mark(!is_open(&file), "x").unwrap();
            assert_eq!(kept, "---\nvisibility: private\n---\n\nx", "{odd}");
        }
    }
}
