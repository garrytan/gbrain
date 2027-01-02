//! What a page is called.

use unicode_normalization::UnicodeNormalization;
use unicode_normalization::char::is_combining_mark;

/// What JavaScript takes for a space. Today's GBrain reads files with it, and Rust's own idea differs in two characters.
pub fn space(c: char) -> bool {
    c == '\u{feff}' || c.is_whitespace() && c != '\u{85}'
}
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
pub fn without_ending(path: &str) -> Option<&str> {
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
