//! The meetings connector's page lookup: the statement of `readMeetingPage` in
//! `src/core/engine-sql/meeting-pages.ts`.
//!
//! `readMeetingPage(sourceId, meetingId)`: the live page of the source whose frontmatter `meeting_id`
//! text is `meetingId`, the lowest id first, as `{ slug, source_path }`; null when none. Like the
//! statement, it applies no read policy: the connector reads its own source.
//!
//! `listAttendanceMatches(sourceId, slugs, query)`: the statement of `src/core/engine-sql/attendance-pages.ts`
//! (GST-5469), the attendance lookup of frontmatter link extraction. The live `person` pages of the source one
//! attendee entry can mean — by slug, by folded or `lower()` title/alias, by a `page_aliases` alias_norm, by a
//! frontmatter `email`/`emails` address, or, for a single-word name, by a folded-title prefix. Each row
//! `{ slug, by_email, exact, has_email }`, best matches first (by email, then exact, then slug), at most four.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use unicode_normalization::UnicodeNormalization;

use crate::Store;
use crate::aliases::page_alias_rows;
use crate::cli_reads::pg_text::{fm_text, is_pg_space, jsonb_text, pg_lower};
use crate::error::Result;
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
        slugs: &[String],
        q: &AttendanceMatchQuery,
    ) -> Result<Vec<AttendanceMatchRow>> {
        let op = "listAttendanceMatches";
        no_nul(
            op,
            &[
                ("sourceId", source_id),
                ("name", &q.name),
                ("email", &q.email),
                ("foldedName", &q.folded_name),
                ("firstPrefix", &q.first_prefix),
            ],
        )?;
        for slug in slugs {
            no_nul(op, &[("slugs", slug)])?;
        }
        let read = self.read()?;
        let lowered_name = pg_lower(&q.name);
        let name_nonempty = !q.name.is_empty();
        let email_nonempty = !q.email.is_empty();
        let folded_nonempty = !q.folded_name.is_empty();
        let prefix = like_prefix(&q.first_prefix);
        let mut found: Vec<AttendanceMatchRow> = Vec::new();
        for p in all_pages(&*read)? {
            if p.source_id != source_id || p.deleted_at_us.is_some() || p.page_type != "person" {
                continue;
            }
            let email_field = jb_array(&p.frontmatter, "email");
            let emails_field = jb_array(&p.frontmatter, "emails");
            let by_email = email_nonempty
                && email_field.iter().chain(&emails_field).any(|em| {
                    element_text(em).is_some_and(|t| pg_lower(&mailto_strip(&t)) == q.email)
                });
            let has_email = email_field
                .iter()
                .chain(&emails_field)
                .any(|em| element_text(em).is_some_and(|t| t.trim_matches(' ').contains('@')));
            let aliases_field = jb_array(&p.frontmatter, "aliases");
            let exact = slugs.contains(&p.slug)
                || (name_nonempty
                    && (fold_sql(&p.title) == q.folded_name
                        || pg_lower(&p.title) == lowered_name
                        || aliases_field.iter().any(|al| {
                            element_text(al).is_some_and(|t| {
                                pg_lower(&t) == lowered_name || fold_sql(&t) == q.folded_name
                            })
                        })
                        || (folded_nonempty
                            && page_alias_rows(&*read, &p.source_id, &p.slug)?
                                .iter()
                                .any(|(norm, _)| norm == &q.folded_name))));
            let prefix_hit = prefix
                .as_deref()
                .is_some_and(|literal| fold_sql(&p.title).starts_with(&format!("{literal} ")));
            if exact || by_email || prefix_hit {
                found.push(AttendanceMatchRow {
                    slug: p.slug,
                    by_email,
                    exact,
                    has_email,
                });
            }
        }
        found.sort_by(|a, b| {
            b.by_email
                .cmp(&a.by_email)
                .then_with(|| b.exact.cmp(&a.exact))
                .then_with(|| a.slug.as_bytes().cmp(b.slug.as_bytes()))
        });
        found.truncate(4);
        Ok(found)
    }
}

/// One candidate page (`AttendanceMatchRow`): its slug and how the attendee entry matched it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AttendanceMatchRow {
    pub slug: String,
    pub by_email: bool,
    pub exact: bool,
    pub has_email: bool,
}

/// What `resolveAttendance` asks about one attendee entry (`AttendanceMatchQuery`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct AttendanceMatchQuery {
    /// The entry's lookup name (an explicit slug or the parsed name); '' when only an email is known.
    pub name: String,
    /// The entry's email address, lowercased with a `mailto:` prefix removed; '' when the entry gave none.
    pub email: String,
    /// The name folded by `attendanceNameKey` when `name` has no `/` (a slug needs no folding), else ''.
    pub folded_name: String,
    /// `escapeSqlLike(foldedName) + ' %'` for a single-word name (a folded-title prefix), else ''.
    pub first_prefix: String,
}

/// `foldSql` (attendance-pages.ts): `lower()` of the NFKD form, the combining marks `U+0300..U+036F`
/// removed, the non-decomposing latin letters translated (`đðøłħŧı` to `ddolhti`, `ß` to `ss`,
/// `æ` to `ae`, `œ` to `oe`, `þ` to `th`), whitespace runs to one space, trimmed.
fn fold_sql(expr: &str) -> String {
    let lowered = pg_lower(&expr.nfkd().collect::<String>());
    let mut out = String::with_capacity(lowered.len());
    for c in lowered.chars() {
        match c {
            '\u{0300}'..='\u{036f}' => {}
            '\u{0111}' | '\u{00f0}' => out.push('d'),
            '\u{00f8}' => out.push('o'),
            '\u{0142}' => out.push('l'),
            '\u{0127}' => out.push('h'),
            '\u{0167}' => out.push('t'),
            '\u{0131}' => out.push('i'),
            '\u{00df}' => out.push_str("ss"),
            '\u{00e6}' => out.push_str("ae"),
            '\u{0153}' => out.push_str("oe"),
            '\u{00fe}' => out.push_str("th"),
            other => out.push(other),
        }
    }
    let mut spaced = String::with_capacity(out.len());
    let mut in_space = false;
    for c in out.chars() {
        if is_pg_space(c) {
            if !in_space {
                spaced.push(' ');
                in_space = true;
            }
        } else {
            spaced.push(c);
            in_space = false;
        }
    }
    spaced.trim_matches(' ').to_string()
}

/// `jbArr(f)`: the frontmatter field as a text-element list — an array's elements, a string as a
/// one-element list, anything else (including a missing key) empty.
fn jb_array(fm: &Map<String, Value>, key: &str) -> Vec<Value> {
    match fm.get(key) {
        Some(Value::Array(list)) => list.clone(),
        Some(Value::String(s)) => vec![Value::String(s.clone())],
        _ => Vec::new(),
    }
}

/// `jsonb_array_elements_text`: a string element as itself, JSON null as SQL NULL (it matches
/// nothing), any other element as its jsonb text.
fn element_text(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        other => Some(jsonb_text(other)),
    }
}

/// `regexp_replace(trim(em), '^mailto:', '', 'i')`: one leading `mailto:` of any case removed.
fn mailto_strip(em: &str) -> &str {
    let t = em.trim_matches(' ');
    match t.get(..7) {
        Some(head) if head.eq_ignore_ascii_case("mailto:") => &t[7..],
        _ => t,
    }
}

/// The literal head of the LIKE pattern `firstPrefix` (a folded title prefix): everything before its
/// trailing ` %` wildcard, backslash escapes removed (`escapeSqlLike` escaped `\`, `%` and `_`).
fn like_prefix(first_prefix: &str) -> Option<String> {
    let pattern = first_prefix.strip_suffix(" %").unwrap_or(first_prefix);
    let mut out = String::with_capacity(pattern.len());
    let mut chars = pattern.chars();
    while let Some(c) = chars.next() {
        out.push(if c == '\\' { chars.next()? } else { c });
    }
    Some(out)
}
