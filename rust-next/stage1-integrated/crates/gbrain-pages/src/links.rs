//! The links a page has: those in its table, those its fields name, and those in its text.
//!
//! What kind a link is comes only from the table or the field. In the text all are `mentions`.

use crate::slug::slug as name_of;
use crate::tables::{self, LINKS, is_day};
use crate::text::{lines, space, trim};
use gbrain_records::rows::Link;
use serde_json::{Map, Value, json};

/// Fields that name other pages: on pages of which kind (empty: all), the field, the kind of the link, and the folders a bare
/// name can be in. It links to each, because only the store knows which of them there is.
const FIELDS: [(&str, &str, &str, &[&str]); 21] = [
    ("person", "company", "works_at", &["companies"]),
    ("person", "companies", "works_at", &["companies"]),
    ("person", "founded", "founded", &["companies"]),
    ("company", "key_people", "key_people", &["people"]),
    ("company", "partner", "partner", &["people"]),
    (
        "company",
        "investors",
        "investors",
        &["companies", "funds", "people"],
    ),
    (
        "deal",
        "investors",
        "investors",
        &["companies", "funds", "people"],
    ),
    ("deal", "lead", "lead", &["companies", "funds", "people"]),
    ("meeting", "attendees", "attendees", &["people"]),
    ("meeting", "participants", "participants", &["people"]),
    ("meeting", "people", "people", &["people"]),
    ("meeting", "speakers", "speakers", &["people"]),
    ("media", "hosted_by", "hosted_by", &["people"]),
    ("media", "authored_by", "authored_by", &["people"]),
    ("media", "features", "features", &["people"]),
    (
        "media",
        "discusses",
        "discusses",
        &["books", "concepts", "companies", "media"],
    ),
    ("", "sources", "sources", &["source", "media"]),
    ("", "source", "source", &[""]),
    ("", "related", "related_to", &[""]),
    ("", "see_also", "related_to", &[""]),
    ("", "supersedes", "supersedes", &[""]),
];
/// Where today's GBrain puts links that it finds by itself. A row of the table can't say that it's one of them.
const FOUND: [&str; 5] = [
    "markdown",
    "frontmatter",
    "mentions",
    "wikilink-resolved",
    "mcp-remote-mention",
];
/// Files that are no page.
const OTHERS: &str = " png jpg jpeg gif webp svg heic bmp ico pdf mp3 m4a wav ogg mp4 mov webm avi zip gz tar csv tsv json yaml yml toml xml html \
                      htm txt doc docx xls xlsx ppt pptx key canvas base js ts py rs sh sql css ";
/// How much of the text around a link is kept with it, in characters.
const AROUND: usize = 240;

/// `open` is the text of the page without what isn't for everybody.
pub fn all(
    slug: &str,
    kind: &str,
    fields: &Map<String, Value>,
    body: &str,
    open: &str,
    skipped: &mut Vec<String>,
) -> Vec<(String, Link)> {
    let mut out = Vec::<(String, Link)>::new();
    let mut add = |to: String, link: Link| {
        let is_new =
            |(t, l): &(String, Link)| *t != to || l.kind != link.kind || l.source != link.source;
        let fits = !to.is_empty() && to != slug && out.iter().all(is_new);
        if fits {
            out.push((to, link));
        }
        fits
    };
    let seen = crate::text::without_code(body, true);
    for t in tables::read(body, &seen, &LINKS).unwrap_or_else(|why| {
        skipped.push(why);
        Vec::new()
    }) {
        for row in &t.rows {
            let (to, link) = of_row(row);
            let wrong = wrong(&to, &link).or_else(|| {
                (!add(to.clone(), link)).then_some("is there twice or links to its own page")
            });
            if let Some(why) = wrong {
                skipped.push(format!("the row for {to:?} in the links table {why}"));
            }
        }
        skipped.extend(t.skipped.into_iter().map(|s| s.1));
    }
    for (_, field, link, folders) in FIELDS.iter().filter(|f| f.0.is_empty() || f.0 == kind) {
        let values = match fields.get(*field) {
            Some(Value::Array(all)) => &all[..],
            Some(v) => std::slice::from_ref(v),
            None => continue,
        };
        for name in values.iter().filter_map(named) {
            for to in targets(name, field, folders) {
                let link = Link {
                    kind: (*link).into(),
                    context: format!("frontmatter.{field}: {name}"),
                    source: "frontmatter".into(),
                    kept: json!({ "origin_field": field }),
                    ..Link::default()
                };
                add(to, link);
            }
        }
    }
    let seen = crate::text::without_code(open, true);
    for (at, line) in lines(&seen) {
        for (n, to) in in_line(slug, line) {
            let link = Link {
                kind: "mentions".into(),
                context: around(&open[at..at + line.len()], n),
                source: "markdown".into(),
                ..Link::default()
            };
            add(to, link);
        }
    }
    out
}

fn of_row(row: &tables::Row) -> (String, Link) {
    let source = Some(row.get("source"))
        .filter(|s| !s.is_empty())
        .unwrap_or("manual");
    let link = Link {
        kind: row.get("type").into(),
        context: row.get("context").into(),
        source: source.into(),
        start: row.get("valid_from").into(),
        end: row.get("valid_until").into(),
        kept: json!({ "origin_field": "links_fence" }),
        ..Link::default()
    };
    (row.get("to").to_lowercase(), link)
}
fn wrong(to: &str, l: &Link) -> Option<&'static str> {
    let word = |w: &str| {
        !w.is_empty()
            && w.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    };
    let is_source = l.source.split('-').all(word)
        && l.source.len() <= 64
        && l.source.starts_with(|c: char| c.is_ascii_lowercase());
    match () {
        () if to.is_empty() || to.contains(space) => Some("names no page"),
        () if l.kind.contains(space) => Some("has a type with spaces"),
        () if !is_source || FOUND.contains(&&*l.source) => {
            Some("has a source that can't be written by hand")
        }
        () if [&l.start, &l.end]
            .iter()
            .any(|d| !d.is_empty() && !is_day(d)) =>
        {
            Some("has a date that isn't a day")
        }
        () if !l.end.is_empty() && l.end < l.start => Some("ends before it begins"),
        () => None,
    }
}

fn named(v: &Value) -> Option<&str> {
    let text = v.as_str().or_else(|| {
        ["slug", "name", "title"]
            .iter()
            .find_map(|k| v.get(k)?.as_str())
    });
    text.map(trim).filter(|t| !t.is_empty())
}
/// The pages that a field's value can name. None for one in another source, an address, or a remark.
fn targets(name: &str, field: &str, folders: &[&str]) -> Vec<String> {
    let linked = name.strip_prefix("[[").and_then(|n| n.split_once("]]"));
    let name = match linked {
        Some((inner, _)) => wiki(inner).unwrap_or_default(),
        // `source: a talk with Alice` is no page.
        None if name.contains("://")
            || field == "source" && (!name.contains('/') || name.contains(space)) =>
        {
            ""
        }
        None if folders.contains(&"people") => name
            .split(" <")
            .next()
            .and_then(|n| n.split(" (").next())
            .unwrap_or(name),
        None => name,
    };
    let to = name_of(name);
    match folders {
        _ if to.is_empty() => Vec::new(),
        [""] => vec![to],
        _ if name.contains('/') => vec![to],
        _ => folders.iter().map(|f| format!("{f}/{to}")).collect(),
    }
}
/// What is between `[[` and `]]`, without what is shown instead and the heading in it.
fn wiki(inner: &str) -> Option<&str> {
    let name = inner.split(['|', '#']).next()?.trim_end_matches('\\');
    let name = trim(name);
    // `source:page` is a page of another source.
    (!name.is_empty() && !name.contains(':') && !is_other(name)).then_some(name)
}
fn is_other(path: &str) -> bool {
    let ending = path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase());
    ending.is_some_and(|e| !e.contains(space) && OTHERS.contains(&format!(" {e} ")))
}

/// Where each link in a line is, and what it links to.
fn in_line(slug: &str, line: &str) -> Vec<(usize, String)> {
    let (mut out, mut at) = (Vec::new(), 0);
    while let Some(n) = line[at..].find(['[', ']']).map(|n| at + n) {
        let rest = &line[n..];
        at = n + 1;
        if let Some((inner, _)) = rest.strip_prefix("[[").and_then(|r| r.split_once("]]")) {
            // The last one, if somebody left another open.
            let start = inner.rfind("[[").map_or(0, |i| i + 2);
            if let Some(name) = wiki(&inner[start..]) {
                out.push((n, name_of(name)));
            }
            at = n + 2 + inner.len() + 2;
        } else if let Some(r) = rest.strip_prefix("](") {
            let inner = r
                .strip_prefix('<')
                .map_or_else(|| bare(r), |r| r.split('>').next().unwrap_or(r));
            if !is_picture(&line[..n])
                && let Some(to) = path(slug, inner)
            {
                out.push((n, to));
            }
            at = n + 2 + inner.len();
        }
    }
    out
}
/// Up to the bracket that closes it, or a space, after which a title can follow.
fn bare(text: &str) -> &str {
    let mut deep = 0;
    let end = text.find(|c: char| {
        match c {
            '(' => deep += 1,
            ')' => deep -= 1,
            _ => {}
        }
        deep < 0 || space(c)
    });
    &text[..end.unwrap_or(0)]
}
/// Whether the bracket that is closed next was opened by `![`.
fn is_picture(before: &str) -> bool {
    let mut deep = 1;
    let open = before.rfind(|c: char| {
        match c {
            ']' => deep += 1,
            '[' => deep -= 1,
            _ => {}
        }
        deep == 0
    });
    open.is_some_and(|n| before[..n].ends_with('!'))
}
/// The page that a path in the text of the page `slug` leads to.
fn path(slug: &str, to: &str) -> Option<String> {
    let to = decoded(to.split(['#', '?']).next()?);
    let is_file = to
        .rsplit_once('.')
        .is_some_and(|(_, e)| e.eq_ignore_ascii_case("md") || e.eq_ignore_ascii_case("mdx"));
    let from_here = to.starts_with("./") || to.starts_with("../") || !to.contains('/');
    if to.contains(':') || is_other(&to) || !to.contains('/') && !is_file {
        return None;
    }
    let mut folders: Vec<&str> = if from_here {
        slug.split('/').collect()
    } else {
        Vec::new()
    };
    folders.pop();
    for part in to.split('/') {
        match part {
            "" | "." => {}
            ".." => drop(folders.pop()),
            p => folders.push(p),
        }
    }
    Some(name_of(&folders.join("/")))
}
/// `%20` is a space.
fn decoded(text: &str) -> String {
    let (mut out, mut rest) = (Vec::new(), text.as_bytes());
    while let [first, more @ ..] = rest {
        let code = more
            .get(..2)
            .filter(|_| *first == b'%')
            .and_then(|c| u8::from_str_radix(std::str::from_utf8(c).ok()?, 16).ok());
        out.push(code.unwrap_or(*first));
        rest = if code.is_some() { &more[2..] } else { more };
    }
    String::from_utf8(out).unwrap_or_else(|_| text.into())
}

/// The part of the line around the link.
fn around(line: &str, at: usize) -> String {
    let start = line[..at]
        .char_indices()
        .rev()
        .nth(AROUND / 2 - 1)
        .map_or(0, |(i, _)| i);
    let part = &line[start..];
    let end = part
        .char_indices()
        .nth(AROUND)
        .map_or(part.len(), |(i, _)| i);
    trim(&part[..end]).into()
}
