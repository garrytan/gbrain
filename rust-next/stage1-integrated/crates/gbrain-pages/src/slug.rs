//! Which files are pages, and what they are called.

use crate::text::space;
use unicode_normalization::UnicodeNormalization;
use unicode_normalization::char::is_combining_mark;

/// Letters without case or in lower case, marks and numbers.
fn stays(c: char) -> bool {
    // Letters in a circle or a box are signs, although they are written like letters.
    let sign = matches!(c, '\u{24b6}'..='\u{24e9}' | '\u{1f130}'..='\u{1f189}');
    c.is_numeric() || is_combining_mark(c) || c.is_alphabetic() && !c.is_uppercase() && !sign
}
/// One folder's or file's name as part of a page's.
fn part(name: &str) -> String {
    let bare = |c: &char| !matches!(c, '\u{300}'..='\u{36f}' | '\u{591}'..='\u{5c7}');
    let picks = |c: &char| !matches!(c, '\u{fe00}'..='\u{fe0f}' | '\u{e0100}'..='\u{e01ef}');
    let name: String = name.nfd().filter(bare).nfc().filter(picks).collect();
    let mut out = String::new();
    for c in name.to_lowercase().chars() {
        let c = if space(c) { '-' } else { c };
        if c == '-' && out.ends_with('-') || !(stays(c) || matches!(c, '.' | '_' | '-')) {
            continue;
        }
        out.push(c);
    }
    let out = out.strip_prefix('-').unwrap_or(&out);
    out.strip_suffix('-').unwrap_or(out).into()
}
fn without_ending(path: &str) -> Option<&str> {
    let (rest, ending) = path.rsplit_once('.')?;
    (ending.eq_ignore_ascii_case("md") || ending.eq_ignore_ascii_case("mdx")).then_some(rest)
}
/// The name of the page in the file `path`, or of one that somebody names this way.
pub fn slug(path: &str) -> String {
    let path = without_ending(path).unwrap_or(path).replace('\\', "/");
    let path = path
        .strip_prefix('.')
        .filter(|p| p.starts_with('/'))
        .unwrap_or(&path);
    let parts: Vec<String> = path
        .split('/')
        .map(part)
        .filter(|p| !p.is_empty())
        .collect();
    parts.join("/")
}

/// Notes for whoever works on the folder, unless their fields make them a page.
pub fn is_note(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    matches!(
        name,
        "schema.md" | "index.md" | "log.md" | "README.md" | "RESOLVER.md"
    ) || matches!(path, "AGENTS.md" | "CLAUDE.md")
}
pub fn is_page(path: &str) -> bool {
    let odd = |c: char| matches!(c, '[' | ']') || c.is_control();
    let skipped = |part: &str| {
        part.starts_with('.')
            || part.ends_with(".raw")
            || matches!(part, "node_modules" | "vendor" | "dist" | "build" | "venv")
    };
    let mut folders = path.split('/').rev().skip(1);
    (path.ends_with(".md") || path.ends_with(".mdx"))
        && !path.contains(odd)
        && !path.split('/').any(|p| p.starts_with('.'))
        && !folders.any(skipped)
        && !(path.starts_with("atoms/") && path.split('/').any(|p| p.starts_with('_')))
        && !(is_note(path) && !path.contains('/'))
        && !slug(path).is_empty()
}
