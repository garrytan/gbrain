//! The meetings connector's page lookup and attendance identity lookup.
//!
//! `listAttendanceMatches` is the structured equivalent of
//! `src/core/engine-sql/attendance-pages.ts`: email evidence wins, exact folded identity is
//! retained separately, and a single-token prefix only exposes ambiguity to the caller.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use unicode_normalization::UnicodeNormalization;

use crate::Store;
use crate::aliases::page_alias_rows;
use crate::cli_reads::pg_text::{btrim, fm_text, is_pg_space, jsonb_text, pg_lower};
use crate::error::Result;
use crate::links::no_nul;
use crate::pages::all_pages;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceMatchInput {
    pub email: String,
    pub first_prefix: String,
    pub folded_name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AttendanceMatchRow {
    pub slug: String,
    pub by_email: bool,
    pub exact: bool,
    pub has_email: bool,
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

    pub fn list_attendance_matches(
        &self,
        source_id: &str,
        slugs: &[String],
        name: &str,
        input: &AttendanceMatchInput,
    ) -> Result<Vec<AttendanceMatchRow>> {
        let op = "listAttendanceMatches";
        no_nul(op, &[("sourceId", source_id), ("name", name), ("email", &input.email),
            ("firstPrefix", &input.first_prefix), ("foldedName", &input.folded_name)])?;
        for slug in slugs {
            no_nul(op, &[("slugs", slug)])?;
        }
        let read = self.read()?;
        let mut found = Vec::new();
        for p in all_pages(&*read)? {
            if p.source_id != source_id || p.deleted_at_us.is_some() || p.page_type != "person" {
                continue;
            }
            let by_email = email_values(&p.frontmatter)
                .into_iter()
                .any(|email| email_key(&email) == input.email);
            let exact = slugs.contains(&p.slug)
                || (!name.is_empty() && (attendance_key(&p.title) == input.folded_name
                    || pg_lower(&p.title) == pg_lower(name)
                    || frontmatter_values(&p.frontmatter, "aliases").into_iter().any(|alias| {
                        pg_lower(&alias) == pg_lower(name) || attendance_key(&alias) == input.folded_name
                    })
                    || (!input.folded_name.is_empty() && page_alias_rows(&*read, source_id, &p.slug)?
                        .into_iter().any(|(alias, _)| alias == input.folded_name))));
            let prefix = !input.first_prefix.is_empty() && like_prefix(&attendance_key(&p.title), &input.first_prefix);
            if !(exact || by_email || prefix) {
                continue;
            }
            let has_email = email_values(&p.frontmatter).into_iter().any(|value| btrim(&value).contains('@'));
            found.push(AttendanceMatchRow { slug: p.slug, by_email, exact, has_email });
        }
        // The SQL uses COLLATE "C" for its intended portable byte order.
        found.sort_by(|a, b| b.by_email.cmp(&a.by_email).then_with(|| b.exact.cmp(&a.exact)).then_with(|| a.slug.as_bytes().cmp(b.slug.as_bytes())));
        found.truncate(4);
        Ok(found)
    }
}

/// The frontmatter `email`/`emails` JSONB arrays, accepting scalar strings too.
fn email_values(frontmatter: &serde_json::Map<String, Value>) -> Vec<String> {
    ["email", "emails"].into_iter().flat_map(|key| frontmatter_values(frontmatter, key)).collect()
}

/// `jsonb_array_elements_text(CASE ... array ... string ... ELSE [])`.
fn frontmatter_values(frontmatter: &serde_json::Map<String, Value>, key: &str) -> Vec<String> {
    match frontmatter.get(key) {
        Some(Value::Array(values)) => values.iter().filter_map(json_element_text).collect(),
        Some(Value::String(value)) => vec![value.clone()],
        _ => Vec::new(),
    }
}

fn json_element_text(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(value) => Some(value.clone()),
        value => Some(jsonb_text(value)),
    }
}

fn email_key(value: &str) -> String {
    let lowered = pg_lower(btrim(value));
    lowered.strip_prefix("mailto:").unwrap_or(&lowered).to_owned()
}

/// The exact NFKD/mark-strip/stroke-fold/PG-lower/PG-space form in the SQL member.
fn attendance_key(value: &str) -> String {
    let mut out = String::new();
    let mut spaced = false;
    for c in pg_lower(value).nfkd() {
        if ('\u{0300}'..='\u{036f}').contains(&c) {
            continue;
        }
        let folded = match c {
            'đ' | 'ð' => "d".to_owned(), 'ø' => "o".to_owned(), 'ł' => "l".to_owned(),
            'ħ' => "h".to_owned(), 'ŧ' => "t".to_owned(), 'ı' => "i".to_owned(),
            'ß' => "ss".to_owned(), 'æ' => "ae".to_owned(), 'œ' => "oe".to_owned(), 'þ' => "th".to_owned(),
            _ if is_pg_space(c) => " ".to_owned(),
            _ => c.to_string(),
        };
        if folded == " " {
            if !out.is_empty() { spaced = true; }
        } else {
            if spaced { out.push(' '); spaced = false; }
            out.push_str(&folded);
        }
    }
    out
}

/// `firstPrefix` is an escaped `foldedName + " %"` pattern. Values reaching this member came
/// from `escapeSqlLike`, so undo only the three SQL escapes before matching the literal prefix.
fn like_prefix(value: &str, escaped_pattern: &str) -> bool {
    let Some(prefix) = escaped_pattern.strip_suffix(" %") else { return false; };
    let mut literal = String::new();
    let mut escaped = false;
    for c in prefix.chars() {
        if escaped { literal.push(c); escaped = false; } else if c == '\\' { escaped = true; } else { literal.push(c); }
    }
    !literal.is_empty() && value.strip_prefix(&literal).is_some_and(|rest| rest.starts_with(' '))
}
