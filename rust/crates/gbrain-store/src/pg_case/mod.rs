//! `lower()` and `upper()` one character at a time, from PGLite's case map (`table.rs`). Core, so every
//! domain lowers text the way the database does (rust/docs/store/cli-reads-ops.md, "Text semantics").

mod table;

use table::CASE_MAP;

pub(crate) fn case_entry(c: char) -> Option<(char, char)> {
    let cp = c as u32;
    let i = CASE_MAP.binary_search_by_key(&cp, |e| e.0).ok()?;
    let (_, lower, upper) = CASE_MAP[i];
    Some((char::from_u32(lower)?, char::from_u32(upper)?))
}

/// `lower(chr(c))`: one character, from PGLite's table.
pub(crate) fn lower_char(c: char) -> char {
    case_entry(c).map_or(c, |e| e.0)
}

/// `lower(text)`: every character mapped on its own (the libc provider has no multi-character mappings).
pub(crate) fn pg_lower(text: &str) -> String {
    text.chars().map(lower_char).collect()
}
