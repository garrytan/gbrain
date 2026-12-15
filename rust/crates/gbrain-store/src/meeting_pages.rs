//! The meetings connector's page lookup: the statement of `readMeetingPage` in
//! `src/core/engine-sql/meeting-pages.ts`.
//!
//! `readMeetingPage(sourceId, meetingId)`: the live page of the source whose frontmatter `meeting_id`
//! text is `meetingId`, the lowest id first, as `{ slug, source_path }`; null when none. Like the
//! statement, it applies no read policy: the connector reads its own source.
//!
//! `listAttendanceMatches(sourceId, query)`: the expanded identity lookup of
//! `src/core/engine-sql/attendance-pages.ts`. It preserves the link resolver's email, normalized exact identity and
//! first-name evidence rather than collapsing it to the old title/alias-only lookup.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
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
        query: &AttendanceMatchQuery,
    ) -> Result<Vec<AttendanceMatch>> {
        let op = "listAttendanceMatches";
        no_nul(
            op,
            &[
                ("sourceId", source_id),
                ("name", &query.name),
                ("email", &query.email),
                ("firstPrefix", &query.first_prefix),
                ("foldedName", &query.folded_name),
            ],
        )?;
        for slug in &query.slugs {
            no_nul(op, &[("slugs", slug)])?;
        }
        let read = self.read()?;
        let mut found = Vec::new();
        for p in all_pages(&*read)? {
            if p.source_id != source_id || p.deleted_at_us.is_some() || p.page_type != "person" {
                continue;
            }
            let by_email = email_matches(&p.frontmatter, &query.email);
            let exact = query.slugs.contains(&p.slug)
                || (!query.name.is_empty()
                    && (attendance_fold(&p.title) == query.folded_name
                        || pg_lower(&p.title) == pg_lower(&query.name)
                        || frontmatter_aliases(&p.frontmatter).iter().any(|alias| {
                            pg_lower(alias) == pg_lower(&query.name)
                                || attendance_fold(alias) == query.folded_name
                        })
                        || (!query.folded_name.is_empty()
                            && page_alias_rows(&*read, source_id, &p.slug)?
                                .into_iter()
                                .any(|(alias, _)| alias == query.folded_name))));
            let first_name = !query.first_prefix.is_empty()
                && like_matches(&attendance_fold(&p.title), &query.first_prefix);
            if exact || by_email || first_name {
                found.push(AttendanceMatch {
                    slug: p.slug,
                    by_email,
                    exact,
                    has_email: has_email(&p.frontmatter),
                });
            }
        }
        found.sort_by(|a, b| {
            b.by_email
                .cmp(&a.by_email)
                .then_with(|| b.exact.cmp(&a.exact))
                .then_with(|| a.slug.cmp(&b.slug))
        });
        found.truncate(4);
        Ok(found)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceMatchQuery {
    pub slugs: Vec<String>,
    pub name: String,
    pub email: String,
    pub first_prefix: String,
    pub folded_name: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceMatch {
    pub slug: String,
    pub by_email: bool,
    pub exact: bool,
    pub has_email: bool,
}

fn frontmatter_values(frontmatter: &serde_json::Map<String, Value>, field: &str) -> Vec<String> {
    match frontmatter.get(field) {
        Some(Value::Array(values)) => values.iter().filter_map(json_text).collect(),
        Some(Value::String(value)) => vec![value.clone()],
        _ => Vec::new(),
    }
}

fn json_text(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(value) => Some(value.clone()),
        value => Some(jsonb_text(value)),
    }
}

fn frontmatter_aliases(frontmatter: &serde_json::Map<String, Value>) -> Vec<String> {
    frontmatter_values(frontmatter, "aliases")
}

/// Postgres `trim(text)` strips only U+0020, so a tab or a no-break space stays part of the address.
fn normalized_email(value: &str) -> String {
    let lowered = pg_lower(value.trim_matches(' '));
    lowered
        .strip_prefix("mailto:")
        .unwrap_or(&lowered)
        .to_owned()
}

fn email_matches(frontmatter: &serde_json::Map<String, Value>, email: &str) -> bool {
    !email.is_empty()
        && ["email", "emails"]
            .into_iter()
            .flat_map(|field| frontmatter_values(frontmatter, field))
            .any(|candidate| normalized_email(&candidate) == email)
}

fn has_email(frontmatter: &serde_json::Map<String, Value>) -> bool {
    ["email", "emails"]
        .into_iter()
        .flat_map(|field| frontmatter_values(frontmatter, field))
        .any(|value| value.trim_matches(' ').contains('@'))
}

fn attendance_fold(value: &str) -> String {
    let decomposed: String = value
        .nfkd()
        .filter(|c| !matches!(*c as u32, 0x0300..=0x036f))
        .collect();
    let mapped = pg_lower(&decomposed)
        .replace(['đ', 'ð'], "d")
        .replace('ø', "o")
        .replace('ł', "l")
        .replace('ħ', "h")
        .replace('ŧ', "t")
        .replace('ı', "i")
        .replace('ß', "ss")
        .replace('æ', "ae")
        .replace('œ', "oe")
        .replace('þ', "th");
    mapped
        .split(is_pg_space)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/** PostgreSQL `LIKE pattern ESCAPE '\\'` for the first-name prefix query. */
fn like_matches(value: &str, pattern: &str) -> bool {
    fn matches(value: &[char], pattern: &[char]) -> bool {
        match pattern {
            [] => value.is_empty(),
            ['\\', escaped, rest @ ..] => {
                value.first() == Some(escaped) && matches(&value[1..], rest)
            }
            ['\\'] => value.first() == Some(&'\\') && matches(&value[1..], &[]),
            ['%', rest @ ..] => (0..=value.len()).any(|index| matches(&value[index..], rest)),
            ['_', rest @ ..] => !value.is_empty() && matches(&value[1..], rest),
            [literal, rest @ ..] => value.first() == Some(literal) && matches(&value[1..], rest),
        }
    }
    matches(
        &value.chars().collect::<Vec<_>>(),
        &pattern.chars().collect::<Vec<_>>(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_email_trims_only_spaces_as_postgres_trim_does() {
        assert_eq!(
            normalized_email("  Alice-Example@X.com  "),
            "alice-example@x.com"
        );
        assert_eq!(
            normalized_email("\talice-example@x.com"),
            "\talice-example@x.com"
        );
        assert_eq!(
            normalized_email("\u{a0}alice-example@x.com"),
            "\u{a0}alice-example@x.com"
        );
    }
}
