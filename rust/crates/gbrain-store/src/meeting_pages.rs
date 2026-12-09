//! The meetings connector's page lookup: the statement of `readMeetingPage` in
//! `src/core/engine-sql/meeting-pages.ts`.
//!
//! `readMeetingPage(sourceId, meetingId)`: the live page of the source whose frontmatter `meeting_id`
//! text is `meetingId`, the lowest id first, as `{ slug, source_path }`; null when none. Like the
//! statement, it applies no read policy: the connector reads its own source.
//!
//! `listAttendanceMatches(sourceId, lookup)`: the statement of `src/core/engine-sql/attendance-pages.ts`, the
//! attendance lookup of frontmatter link extraction. At most four live `person` pages of the source that the attendee
//! names: by email (`by_email`: an `email`/`emails` value, trimmed, `mailto:` dropped and lowered, equals the email),
//! exactly (`exact`: the slug is one of `slugs`, or the title or a frontmatter alias equals the name under `lower()`
//! or under the attendance fold, or a `page_aliases` row of the page holds the folded name), or by the folded title
//! matching the one-word first-name prefix. Each row also says whether the page carries any email (`has_email`).
//! Order: email matches first, then exact ones, then slug byte order (the SQL's `slug ASC` under the C collation).

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use unicode_normalization::UnicodeNormalization;

use crate::Store;
use crate::aliases::alias_row_slugs;
use crate::cli_reads::pg_text::{fm_text, is_pg_space, pg_lower};
use crate::error::{INVALID_ARGUMENT, Result, StoreError};
use crate::links::no_nul;
use crate::pages::all_pages;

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

    pub fn list_attendance_matches(
        &self,
        source_id: &str,
        input: &AttendanceInput,
    ) -> Result<Vec<AttendanceMatch>> {
        let op = "listAttendanceMatches";
        no_nul(
            op,
            &[
                ("sourceId", source_id),
                ("lookupName", &input.lookup_name),
                ("email", &input.email),
                ("firstPrefix", &input.first_prefix),
                ("foldedName", &input.folded_name),
            ],
        )?;
        for slug in &input.slugs {
            no_nul(op, &[("slugs", slug)])?;
        }
        let read = self.read()?;
        let alias_slugs = if input.folded_name.is_empty() {
            Default::default()
        } else {
            alias_row_slugs(&*read, source_id, &input.folded_name)?
        };
        let name = pg_lower(&input.lookup_name);
        let mut found = Vec::new();
        for p in all_pages(&*read)? {
            if p.source_id != source_id || p.deleted_at_us.is_some() || p.page_type != "person" {
                continue;
            }
            let fm = &p.frontmatter;
            let emails: Vec<String> = ["email", "emails"]
                .iter()
                .flat_map(|key| as_list(fm.get(*key)))
                .collect();
            let by_email = !input.email.is_empty()
                && emails
                    .iter()
                    .any(|em| pg_lower(&strip_mailto(em.trim_matches(' '))) == input.email);
            let title = attendance_fold(&p.title);
            let exact = input.slugs.contains(&p.slug)
                || (!input.lookup_name.is_empty()
                    && (title == input.folded_name
                        || pg_lower(&p.title) == name
                        || as_list(fm.get("aliases")).iter().any(|al| {
                            pg_lower(al) == name || attendance_fold(al) == input.folded_name
                        })
                        || alias_slugs.contains(&p.slug)));
            let prefixed =
                !input.first_prefix.is_empty() && like_escaped(&title, &input.first_prefix)?;
            if !(exact || by_email || prefixed) {
                continue;
            }
            let has_email = emails.iter().any(|em| em.trim_matches(' ').contains('@'));
            found.push(AttendanceMatch {
                slug: p.slug,
                by_email,
                exact,
                has_email,
            });
        }
        found.sort_by(|a, b| {
            b.by_email
                .cmp(&a.by_email)
                .then(b.exact.cmp(&a.exact))
                .then_with(|| a.slug.cmp(&b.slug))
        });
        found.truncate(4);
        Ok(found)
    }
}

/// The attendance lookup's bound values (`src/core/engine-sql/attendance-pages.ts` `AttendanceLookup`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AttendanceInput {
    /// The slugs the attendee may name directly (`slug = ANY($2)`).
    pub slugs: Vec<String>,
    /// The attendee name or explicit slug; empty for an email-only entry.
    pub lookup_name: String,
    /// The lowered attendee email; empty when the entry has none.
    pub email: String,
    /// The `LIKE` pattern of a one-word name's folded first-name prefix; empty when not a one-word name.
    pub first_prefix: String,
    /// The folded attendee name (`attendanceNameKey`); empty for a slug or no name.
    pub folded_name: String,
}

/// One candidate person page: `{ slug, by_email, exact, has_email }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AttendanceMatch {
    pub slug: String,
    pub by_email: bool,
    pub exact: bool,
    pub has_email: bool,
}

/// `jbArr(key)` then `jsonb_array_elements_text`: an array's elements, a string as a list of one, any other value
/// as no elements; a JSON null element is SQL NULL and is dropped (it matches nothing).
fn as_list(value: Option<&Value>) -> Vec<String> {
    match value {
        Some(Value::Array(items)) => items.iter().filter_map(alias_text).collect(),
        Some(Value::String(s)) => vec![s.clone()],
        _ => Vec::new(),
    }
}

/// `regexp_replace(text, '^mailto:', '', 'i')`.
fn strip_mailto(text: &str) -> String {
    let lead: String = text.chars().take(7).collect();
    if lead.len() == 7 && lead.eq_ignore_ascii_case("mailto:") {
        text[7..].to_string()
    } else {
        text.to_string()
    }
}

/// `foldSql(expr)`: NFKD, `lower`, combining marks U+0300..U+036F removed, the Latin letters NFKD does not
/// decompose folded (`translate(.., 'đðøłħŧı', 'ddolhti')`, then ß, æ, œ and þ), each `[[:space:]]+` run made one
/// space, and the spaces at each end trimmed.
pub fn attendance_fold(text: &str) -> String {
    let lowered = pg_lower(&text.nfkd().collect::<String>());
    let mut folded = String::with_capacity(lowered.len());
    for c in lowered.chars() {
        match c {
            '\u{0300}'..='\u{036f}' => {}
            'đ' | 'ð' => folded.push('d'),
            'ø' => folded.push('o'),
            'ł' => folded.push('l'),
            'ħ' => folded.push('h'),
            'ŧ' => folded.push('t'),
            'ı' => folded.push('i'),
            'ß' => folded.push_str("ss"),
            'æ' => folded.push_str("ae"),
            'œ' => folded.push_str("oe"),
            'þ' => folded.push_str("th"),
            c => folded.push(c),
        }
    }
    let mut out = String::with_capacity(folded.len());
    let mut in_space = false;
    for c in folded.chars() {
        if is_pg_space(c) {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    out.trim_matches(' ').to_string()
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

/// `text LIKE pattern ESCAPE '\\'`: `%` any run, `_` one character, `\x` the character `x`. A pattern that
/// ends with the escape character refuses, as Postgres does. One backtrack point (the last `%`).
fn like_escaped(text: &str, pattern: &str) -> Result<bool> {
    #[derive(Clone, Copy, PartialEq)]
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
            '\\' => match chars.next() {
                Some(next) => Tok::Lit(next),
                None => {
                    return Err(StoreError::new(
                        INVALID_ARGUMENT,
                        "LIKE pattern must not end with escape character",
                    ));
                }
            },
            other => Tok::Lit(other),
        });
    }
    let text: Vec<char> = text.chars().collect();
    let (mut t, mut p) = (0usize, 0usize);
    let mut star: Option<(usize, usize)> = None;
    while t < text.len() {
        match toks.get(p) {
            Some(Tok::Any) => {
                star = Some((p, t));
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
            _ => match star {
                Some((sp, st)) => {
                    p = sp + 1;
                    t = st + 1;
                    star = Some((sp, st + 1));
                }
                None => return Ok(false),
            },
        }
    }
    Ok(toks[p..].iter().all(|tok| *tok == Tok::Any))
}
