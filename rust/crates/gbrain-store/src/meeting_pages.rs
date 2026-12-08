//! The meetings connector's page lookup: the statement of `readMeetingPage` in
//! `src/core/engine-sql/meeting-pages.ts`.
//!
//! `readMeetingPage(sourceId, meetingId)`: the live page of the source whose frontmatter `meeting_id`
//! text is `meetingId`, the lowest id first, as `{ slug, source_path }`; null when none. Like the
//! statement, it applies no read policy: the connector reads its own source.
//!
//! `listAttendanceMatches(sourceId, slugs, name, email, firstPrefix, foldedName)`: the statement of
//! `src/core/engine-sql/attendance-pages.ts`, the attendance lookup of frontmatter link extraction. Up to four live
//! `person` pages of the source, as `{ slug, by_email, exact, has_email }` ordered by `by_email DESC, exact DESC, slug`
//! (byte order). A page is a candidate when it is `exact` (its slug is one of `slugs`, or `name` is not empty and is its
//! title under `lower()`, its folded title, a frontmatter `aliases` entry under `lower()` or fold, or `foldedName` is a
//! `page_aliases.alias_norm` of the page), carries `email` in frontmatter `email`/`emails` (`by_email`, after `trim`, a
//! leading `mailto:` removed case-insensitively, and `lower()`), or `firstPrefix` is not empty and is a `LIKE ... ESCAPE
//! '\'` pattern its folded title matches. The fold is `lower(normalize(x, NFKD))`, the U+0300..U+036F marks removed,
//! `đðøłħŧı` as `ddolhti`, `ß` `æ` `œ` `þ` as `ss` `ae` `oe` `th`, `[[:space:]]+` as one space, then `trim`.
//! `lower()` is `pg_lower` (PGLite's table); NFKD is the `unicode-normalization` crate's Unicode tables.

use serde_json::{Value, json};
use unicode_normalization::UnicodeNormalization;

use crate::Store;
use crate::aliases::alias_row_slugs;
use crate::cli_reads::pg_text::{btrim, fm_text, is_pg_space, pg_lower, regex_char_matches};
use crate::error::Result;
use crate::links::no_nul;
use crate::pages::all_pages;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceMatchQuery {
    pub name: String,
    pub email: String,
    pub folded_name: String,
    pub first_prefix: String,
}

impl Store {
    pub fn read_meeting_page(&self, source_id: &str, meeting_id: &str) -> Result<Value> {
        no_nul(
            "readMeetingPage",
            &[("sourceId", source_id), ("meetingId", meeting_id)],
        )?;
        let read = self.read()?;
        let found = all_pages(&*read)?
            .into_iter()
            .filter(|p| {
                p.source_id == source_id
                    && p.deleted_at_us.is_none()
                    && fm_text(&p.frontmatter, "meeting_id").as_deref() == Some(meeting_id)
            })
            .min_by_key(|p| p.id);
        Ok(found.map_or(
            Value::Null,
            |p| json!({ "slug": p.slug, "source_path": p.source_path }),
        ))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn list_attendance_matches(
        &self,
        source_id: &str,
        slugs: &[String],
        name: &str,
        email: &str,
        first_prefix: &str,
        folded_name: &str,
    ) -> Result<Vec<Value>> {
        let op = "listAttendanceMatches";
        no_nul(
            op,
            &[
                ("sourceId", source_id),
                ("name", name),
                ("email", email),
                ("firstPrefix", first_prefix),
                ("foldedName", folded_name),
            ],
        )?;
        for slug in slugs {
            no_nul(op, &[("slugs", slug)])?;
        }
        if first_prefix
            .chars()
            .rev()
            .take_while(|c| *c == '\\')
            .count()
            % 2
            == 1
        {
            return Err(crate::error::StoreError::invalid(
                "listAttendanceMatches: LIKE pattern must not end with escape character",
            ));
        }
        let lowered_name = pg_lower(name);
        let read = self.read()?;
        let alias_slugs = if !name.is_empty() && !folded_name.is_empty() {
            alias_row_slugs(&*read, source_id, folded_name)?
        } else {
            Default::default()
        };
        let mut found: Vec<(bool, bool, bool, String)> = Vec::new();
        for p in all_pages(&*read)? {
            if p.source_id != source_id || p.deleted_at_us.is_some() || p.page_type != "person" {
                continue;
            }
            let emails: Vec<Option<String>> = jb_array(&p.frontmatter, "email")
                .into_iter()
                .chain(jb_array(&p.frontmatter, "emails"))
                .collect();
            let by_email = !email.is_empty()
                && emails
                    .iter()
                    .flatten()
                    .any(|em| pg_lower(&strip_mailto(btrim(em))) == email);
            let has_email = emails.iter().flatten().any(|em| btrim(em).contains('@'));
            let exact = slugs.contains(&p.slug)
                || (!name.is_empty()
                    && (fold(&p.title) == folded_name
                        || pg_lower(&p.title) == lowered_name
                        || jb_array(&p.frontmatter, "aliases")
                            .iter()
                            .flatten()
                            .any(|al| pg_lower(al) == lowered_name || fold(al) == folded_name)
                        || (!folded_name.is_empty() && alias_slugs.contains(&p.slug))));
            let by_prefix = !first_prefix.is_empty() && like(&fold(&p.title), first_prefix);
            if exact || by_email || by_prefix {
                found.push((by_email, exact, has_email, p.slug));
            }
        }
        found.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then(b.1.cmp(&a.1))
                .then_with(|| a.3.as_bytes().cmp(b.3.as_bytes()))
        });
        Ok(found
            .into_iter()
            .take(4)
            .map(|(by_email, exact, has_email, slug)| {
                json!({ "slug": slug, "by_email": by_email, "exact": exact, "has_email": has_email })
            })
            .collect())
    }
}

/// `jbArr(field)` of the statement: the frontmatter field's `jsonb_array_elements_text` (a JSON null element is SQL
/// NULL, so `None`): an array's elements, a string as the one element, anything else none.
fn jb_array(
    frontmatter: &crate::jsonb_exact::Exact<serde_json::Map<String, Value>>,
    field: &str,
) -> Vec<Option<String>> {
    match frontmatter.get(field) {
        Some(Value::Array(list)) => list.iter().map(alias_text).collect(),
        Some(Value::String(s)) => vec![Some(s.clone())],
        _ => Vec::new(),
    }
}

/// `regexp_replace(x, '^mailto:', '', 'i')`: the prefix removed, each letter in either case as the regex engine matches it.
fn strip_mailto(text: &str) -> String {
    let mut rest = text.chars();
    for p in "mailto:".chars() {
        match rest.next() {
            Some(t) if regex_char_matches(p, t, false) => {}
            _ => return text.to_owned(),
        }
    }
    rest.collect()
}

/// `foldSql(x)` of `attendance-pages.ts`.
pub(crate) fn fold(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_space = false;
    for c in pg_lower(&text.nfkd().collect::<String>()).chars() {
        if ('\u{300}'..='\u{36f}').contains(&c) {
            continue;
        }
        if is_pg_space(c) {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
            continue;
        }
        in_space = false;
        match c {
            'đ' | 'ð' => out.push('d'),
            'ø' => out.push('o'),
            'ł' => out.push('l'),
            'ħ' => out.push('h'),
            'ŧ' => out.push('t'),
            'ı' => out.push('i'),
            'ß' => out.push_str("ss"),
            'æ' => out.push_str("ae"),
            'œ' => out.push_str("oe"),
            'þ' => out.push_str("th"),
            c => out.push(c),
        }
    }
    btrim(&out).to_owned()
}

/// `text LIKE pattern ESCAPE '\'`: `%` any run, `_` any one character, a backslash takes the next character literally.
fn like(text: &str, pattern: &str) -> bool {
    #[derive(Clone, Copy)]
    enum Tok {
        Any,
        One,
        Lit(char),
    }
    let mut toks = Vec::new();
    let mut chars = pattern.chars();
    while let Some(c) = chars.next() {
        toks.push(match c {
            '%' => Tok::Any,
            '_' => Tok::One,
            '\\' => Tok::Lit(chars.next().unwrap_or('\\')),
            c => Tok::Lit(c),
        });
    }
    let text: Vec<char> = text.chars().collect();
    let (mut t, mut p) = (0, 0);
    let mut back: Option<(usize, usize)> = None;
    while t < text.len() {
        match toks.get(p) {
            Some(Tok::Any) => {
                back = Some((p, t));
                p += 1;
            }
            Some(Tok::One) => {
                t += 1;
                p += 1;
            }
            Some(Tok::Lit(c)) if *c == text[t] => {
                t += 1;
                p += 1;
            }
            _ => match back {
                Some((bp, bt)) => {
                    back = Some((bp, bt + 1));
                    p = bp + 1;
                    t = bt + 1;
                }
                None => return false,
            },
        }
    }
    toks[p..].iter().all(|tok| matches!(tok, Tok::Any))
}

/// `jsonb_array_elements_text`: a string element as itself, JSON null as SQL NULL (it matches nothing), any other
/// element as its jsonb text.
fn alias_text(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        other => Some(crate::cli_reads::pg_text::jsonb_text(other)),
    }
}
