//! The two GST-5166 arms of `listFactsForRelevance` (src/core/engine-sql/facts-trust.ts):
//!
//! - `mentioned_dated` (`listMentionedDatedRows`): dated facts of one source filed under another entity key (or none)
//!   whose text mentions one of the phrases, read in the two branches of `entity_dated` (facts/relevance_history.rs).
//!   The active branch needs the phrase's full-text match when it has lexemes, and both branches its words in order
//!   (`ILIKE '%w1%w2%'`).
//! - `unslotted_transition` (`listUnslottedTransitionRows`): active, unslotted, dated conversation facts of the named
//!   entity keys whose text holds a transition cue at a word start, the newest `limit` per key, ordered by
//!   `valid_from`, `id`.

use super::relevance_history::{DatedArg, dated_branches, dated_scope, dated_windows};
use super::trust::{EntityRef, Pool, PoolArgs};
use super::{FactRecord, OwnerOnlyCache, entity_rows, invalid, like, pg_lower_char, source_rows};
use crate::error::Result;
use crate::env::iso;
use crate::keyword::{FtsConfig, or_of_lexemes, plainto_tsquery_in, to_tsvector_in, ts_matches};
use crate::kv::KvRead;
use crate::links::no_nul;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeSet;

const OP: &str = "listFactsForRelevance";

/// `UNSLOTTED_TRANSITION_STEMS` (engine-sql/facts-trust.ts): the Postgres prefilter `fact ~* '\m(stem|...)'`.
const UNSLOTTED_TRANSITION_STEMS: &[&str] = &[
    "moved",
    "relocat",
    "joined",
    "hired",
    "employ",
    "work",
    "switched",
    "left",
    "started",
    "took",
    "stepped",
    "promoted",
    "named",
    "appointed",
    "became",
    "lead",
    "head",
    "run",
    "oversee",
    "use",
    "buy",
    "contract",
    "replaced",
    "migrated",
    "report",
    "manager",
    "transferred",
    "reassigned",
    "upgraded",
    "downgraded",
    "entered",
    "shifted",
    "transitioned",
    "changed",
    "updated",
    "salary",
    "pay",
    "compensation",
    "wage",
    "stipend",
    "budget",
    "spending",
    "spend",
    "valuation",
    "market",
    "based",
    "living",
    "located",
    "headquartered",
    "lives",
    "resides",
];

/// The `mentioned_dated` arm's excluded keys and phrases (`FactRelevanceQuery.mentioned`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct MentionedArg {
    pub exclude_slugs: Vec<String>,
    pub phrases: Vec<String>,
}

/// The `unslotted_transition` arm's entity keys and date floor (`FactRelevanceQuery.unslotted`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct UnslottedArg {
    pub entities: Vec<EntityRef>,
    /// An ISO time: `valid_from > minValidFrom`.
    pub min_valid_from: Option<String>,
}

/// A Postgres regular-expression word character (`\w`): alphanumeric or `_`.
fn word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// `fact ~* '\m(stem|...)'`: some stem starts at a word start, case folded.
fn has_transition_cue(fact: &str) -> bool {
    let chars: Vec<char> = fact.chars().map(pg_lower_char).collect();
    (0..chars.len()).any(|i| {
        word_char(chars[i])
            && (i == 0 || !word_char(chars[i - 1]))
            && UNSLOTTED_TRANSITION_STEMS.iter().any(|stem| {
                let mut at = i;
                stem.chars().all(|s| {
                    let hit = chars.get(at) == Some(&s);
                    at += 1;
                    hit
                })
            })
    })
}

/// `escapeLikePattern` (src/core/cjk.ts): `\`, `%` and `_` escaped with `\`.
fn escape_like(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if matches!(c, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// The `mentioned_dated` arm: see the module doc. Both branches come back, at most `limit` each.
#[allow(clippy::too_many_arguments)]
pub(super) fn mentioned_dated_rows(
    read: &dyn KvRead,
    pool: &PoolArgs,
    entity: &EntityRef,
    dated: Option<&DatedArg>,
    mentioned: &MentionedArg,
    config: FtsConfig,
    limit: usize,
    now: i64,
) -> Result<Vec<Value>> {
    let mut texts: Vec<(&str, &str)> = mentioned
        .exclude_slugs
        .iter()
        .map(|s| ("excludeSlugs", s.as_str()))
        .collect();
    texts.extend(mentioned.phrases.iter().map(|s| ("phrases", s.as_str())));
    no_nul(OP, &texts)?;
    if mentioned.phrases.is_empty() {
        return Ok(Vec::new());
    }
    let windows = dated_windows(dated)?;
    let excluded: BTreeSet<&str> = mentioned.exclude_slugs.iter().map(String::as_str).collect();
    // Per phrase: its `ILIKE` pattern, and its full-text query when that has lexemes (an empty one admits every row).
    let mut phrases = Vec::new();
    for phrase in &mentioned.phrases {
        let words: Vec<String> = phrase
            .split(|c: char| c.is_whitespace() || c == '_' || c == '-')
            .filter(|w| !w.is_empty())
            .map(escape_like)
            .collect();
        let pattern = format!("%{}%", words.join("%"));
        let query = plainto_tsquery_in(config, phrase)?;
        let query = or_of_lexemes(&query).is_some().then_some(query);
        phrases.push((pattern, query));
    }
    let candidates: Vec<FactRecord> = source_rows(read, &entity.source_id)?
        .into_iter()
        .filter(|row| {
            row.entity_slug
                .as_deref()
                .is_none_or(|slug| !excluded.contains(slug))
                && row.valid_from().is_some()
                && row.dim_status.as_deref().unwrap_or("active") == "active"
        })
        .collect();
    let eligible = |row: &FactRecord, ended: bool| -> Result<bool> {
        let mut vector = None;
        for (pattern, query) in &phrases {
            if !like(&row.fact, pattern, true)? {
                continue;
            }
            let Some(query) = query.as_ref().filter(|_| !ended) else {
                return Ok(true);
            };
            if vector.is_none() {
                let document = format!(
                    "{} {}",
                    row.fact,
                    row.entity_slug.as_deref().unwrap_or("").replace('-', " ")
                );
                vector = Some(to_tsvector_in(config, &document)?);
            }
            if vector.as_ref().is_some_and(|v| ts_matches(v, query)) {
                return Ok(true);
            }
        }
        Ok(false)
    };
    dated_branches(
        read,
        &dated_scope(pool),
        &candidates,
        &windows,
        limit,
        now,
        &eligible,
    )
}

/// The `unslotted_transition` arm: see the module doc. The pool admits expired rows (`includeExpired`), which the arm
/// then drops with every superseded, closed or slotted row.
pub(super) fn unslotted_transition_rows(
    read: &dyn KvRead,
    pool: &PoolArgs,
    unslotted: &UnslottedArg,
    limit: usize,
    now: i64,
) -> Result<Vec<Value>> {
    let mut texts: Vec<(&str, &str)> = Vec::new();
    for e in &unslotted.entities {
        texts.push(("entities", e.source_id.as_str()));
        texts.push(("entities", e.slug.as_str()));
    }
    no_nul(OP, &texts)?;
    let floor = match &unslotted.min_valid_from {
        Some(text) => Some(
            crate::env::parse_iso(text)
                .ok_or_else(|| invalid(format!("{OP}: minValidFrom is not a time: \"{text}\"")))?,
        ),
        None => None,
    };
    let args = PoolArgs {
        include_expired: true,
        ..pool.clone()
    };
    let pool = Pool::new(OP, &args, now)?;
    let mut owner_only = OwnerOnlyCache::default();
    let keys: BTreeSet<(&str, &str)> = unslotted
        .entities
        .iter()
        .map(|e| (e.source_id.as_str(), e.slug.as_str()))
        .collect();
    let mut kept: Vec<FactRecord> = Vec::new();
    for (source_id, slug) in keys {
        let mut rows = Vec::new();
        for row in entity_rows(read, source_id, slug)? {
            let Some(from) = row.valid_from() else {
                continue;
            };
            let eligible = row.expired_at_us.is_none()
                && row.superseded_by.is_none()
                && row.valid_until_us.is_none()
                && row.dimension.is_none()
                && row.dim_status.as_deref().unwrap_or("active") == "active"
                && row.conversation_slot()
                && row.attributed_to.as_deref() != Some("assistant")
                && (row.kind.is_empty() || row.kind == "fact" || row.kind == "event")
                && floor.is_none_or(|floor| from > floor)
                && has_transition_cue(&row.fact);
            if eligible && pool.admits(read, &row, &mut owner_only)? {
                rows.push(row);
            }
        }
        rows.sort_by(|a, b| b.valid_from_us.cmp(&a.valid_from_us).then(b.id.cmp(&a.id)));
        rows.truncate(limit);
        kept.extend(rows);
    }
    kept.sort_by(|a, b| a.valid_from_us.cmp(&b.valid_from_us).then(a.id.cmp(&b.id)));
    Ok(kept
        .iter()
        .map(|row| {
            // The restructured member (master's #11308 port) projects the ranked CTE's eight columns,
            // not the full pool row: id, source_id, entity_slug, valid_from, source_markdown_slug,
            // fact, attributed_to, kind.
            json!({
                "id": row.id,
                "source_id": row.source_id,
                "entity_slug": row.entity_slug,
                "valid_from": row.valid_from().map(iso),
                "source_markdown_slug": row.source_markdown_slug,
                "fact": row.fact,
                "attributed_to": row.attributed_to,
                "kind": row.kind,
            })
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_transition_cue_matches_only_at_a_word_start() {
        assert!(has_transition_cue("Alice Moved to Berlin"));
        assert!(has_transition_cue("she now leads the team"));
        assert!(has_transition_cue("relocating soon"));
        assert!(!has_transition_cue("the platform is fine"));
        assert!(!has_transition_cue("overrun"));
        assert!(has_transition_cue("re-run"));
    }

    #[test]
    fn like_escapes_its_wildcards() {
        assert_eq!(escape_like(r"a_b%c\d"), r"a\_b\%c\\d");
    }
}
