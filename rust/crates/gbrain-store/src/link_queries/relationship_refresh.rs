//! Native counterpart of link-relationships.ts and link-validity.ts. No persisted types.
use super::link_temporal::*;
use crate::facts::PrivacyPolicy;
use crate::kv::KvWrite;
use crate::{Result, StoreError};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

/// Immutable per-call pack semantics and caller-independent world policy.
#[derive(Debug, Clone, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct RefreshContext {
    pub semantics: BTreeMap<String, String>,
    pub origin_policy: PrivacyPolicy,
}
impl Default for RefreshContext {
    fn default() -> Self {
        Self {
            semantics: BTreeMap::new(),
            origin_policy: PrivacyPolicy {
                honor_aliases: true,
                entity_privacy: true,
                ..Default::default()
            },
        }
    }
}
impl RefreshContext {
    fn semantics<'a>(&'a self, ty: &str) -> Option<&'a str> {
        if ty == "mentions" {
            return None;
        }
        self.semantics.get(ty).map(String::as_str).or(match ty {
            "works_at" | "advises" | "yc_partner" => Some("state"),
            "founded" | "invested_in" | "led_round" | "attended" | "discussed_in" | "cited" => {
                Some("event")
            }
            _ => None,
        })
    }
    pub(super) fn temporal_types(&self) -> Vec<String> {
        let mut types: BTreeSet<String> = [
            "works_at",
            "advises",
            "yc_partner",
            "founded",
            "invested_in",
            "led_round",
            "attended",
            "discussed_in",
            "cited",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect();
        types.extend(
            self.semantics
                .keys()
                .filter(|ty| self.semantics(ty).is_some())
                .cloned(),
        );
        types.into_iter().collect()
    }
    fn validate(&self) -> Result<()> {
        if self
            .semantics
            .iter()
            .any(|(k, v)| k == "mentions" || !matches!(v.as_str(), "state" | "event"))
            || !self.origin_policy.caller_independent_world()
        {
            return Err(StoreError::new(
                crate::error::INVALID_ARGUMENT,
                "relationship refresh requires caller-independent semantics and public policy",
            ));
        }
        Ok(())
    }
}

#[derive(Clone)]
struct Event {
    date: String,
    end: bool,
    inferred: bool,
}
type Stint = (Option<String>, Option<String>);
fn events(rows: &[&TransitionRow], state: bool) -> Vec<Event> {
    // false sorts before true: end precedes start on the same day.
    let mut unique = BTreeMap::<(String, bool), bool>::new();
    for row in rows {
        let end = row.kind == "end";
        let inferred = end && row.producer == "dream";
        unique
            .entry((row.occurred_on[..10].to_owned(), !end))
            .and_modify(|v| *v &= inferred)
            .or_insert(inferred);
    }
    let events: Vec<Event> = unique
        .into_iter()
        .map(|((date, start), inferred)| Event {
            date,
            end: !start,
            inferred,
        })
        .collect();
    if !state {
        return events;
    }
    let mut stint = 0;
    let mut explicit = BTreeSet::new();
    for e in &events {
        if !e.end {
            stint += 1;
        } else if !e.inferred {
            explicit.insert(stint);
        }
    }
    stint = 0;
    events
        .into_iter()
        .filter(|e| {
            if !e.end {
                stint += 1;
            }
            !(e.end && e.inferred && explicit.contains(&stint))
        })
        .collect()
}
fn stints(events: &[Event], present: i64, state: bool) -> Vec<Stint> {
    if !state {
        return vec![(events.first().map(|e| e.date.clone()), None)];
    }
    if events.is_empty() {
        return if present > 0 {
            vec![(None, None)]
        } else {
            vec![]
        };
    }
    let mut out: Vec<Stint> = Vec::new();
    let mut open = None;
    for e in events {
        if !e.end {
            if open.is_none() {
                open = Some(out.len());
                out.push((Some(e.date.clone()), None));
            }
        } else if let Some(i) = open.take() {
            out[i].1 = Some(e.date.clone());
        } else if out.is_empty() {
            out.push((None, Some(e.date.clone())));
        }
    }
    let mut merged: Vec<Stint> = Vec::new();
    for s in out
        .into_iter()
        .filter(|(f, t)| !matches!((f,t),(Some(f),Some(t)) if t <= f))
    {
        if let Some(prev) = merged.last_mut()
            && (prev.1.is_none() || matches!((&s.0,&prev.1),(Some(f),Some(t)) if t >= f))
        {
            if prev.1.is_some() && (s.1.is_none() || s.1 > prev.1) {
                prev.1 = s.1;
            }
            continue;
        }
        merged.push(s);
    }
    merged
}
fn utf16_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}
fn hash(a: &[&AssertionRow], t: &[&TransitionRow]) -> String {
    let mut parts: Vec<String> = a
        .iter()
        .map(|r| format!("a:{}:{}", r.origin_id, r.tense))
        .collect();
    parts.extend(t.iter().map(|r| {
        format!(
            "t:{}:{}:{}:{}",
            r.origin_id
                .map_or_else(|| "manual".into(), |id| id.to_string()),
            r.kind,
            &r.occurred_on[..10],
            r.producer
        )
    }));
    parts.sort_by(|a, b| utf16_cmp(a, b));
    format!("{:x}", Sha256::digest(parts.join("\n").as_bytes()))[..32].to_owned()
}
fn build(
    keys: &[RelationshipKey],
    evidence: &RelationshipEvidence,
    ctx: &RefreshContext,
    now: i64,
) -> StateWrite {
    let now = iso_ms(now);
    let today = &now[..10];
    let mut out = StateWrite::default();
    for key in keys {
        let matches =
            |f, t, ty: &str| key.from_page_id == f && key.to_page_id == t && key.link_type == ty;
        let semantics = ctx
            .semantics(&key.link_type)
            .expect("filtered temporal key");
        for scope in ["all", "world"] {
            let a: Vec<_> = evidence
                .assertions
                .iter()
                .filter(|r| {
                    matches(r.from_page_id, r.to_page_id, &r.link_type)
                        && (scope == "all" || r.origin_public)
                })
                .collect();
            let t: Vec<_> = evidence
                .transitions
                .iter()
                .filter(|r| {
                    matches(r.from_page_id, r.to_page_id, &r.link_type)
                        && (scope == "all" || r.origin_public)
                })
                .collect();
            let before = evidence
                .existing
                .iter()
                .find(|r| matches(r.from_page_id, r.to_page_id, &r.link_type) && r.scope == scope);
            if a.is_empty() && t.is_empty() {
                if before.is_some() {
                    out.removals.push(RelationshipRemoval {
                        from_page_id: key.from_page_id,
                        to_page_id: key.to_page_id,
                        link_type: key.link_type.clone(),
                        scope: scope.into(),
                    });
                }
                continue;
            }
            let present = a.iter().filter(|r| r.tense != "past").count() as i64;
            let past = a.len() as i64 - present;
            let state = semantics == "state";
            let events = events(&t, state);
            let ranges = stints(&events, present, state);
            let disputed = state
                && present > 0
                && past > 0
                && (events.is_empty() || events.last().is_some_and(|e| !e.end))
                && a.iter().any(|r| {
                    r.tense == "past"
                        && !a
                            .iter()
                            .any(|p| p.tense != "past" && p.origin_id == r.origin_id)
                });
            let live = ranges.iter().any(|(f, t)| {
                f.as_deref().is_none_or(|f| f <= today) && t.as_deref().is_none_or(|t| today < t)
            });
            let status = if live {
                if !state {
                    "event"
                } else if disputed {
                    "disputed"
                } else {
                    "live"
                }
            } else if ranges.is_empty() {
                if state {
                    "ended_unknown_date"
                } else {
                    "not_started"
                }
            } else if ranges
                .iter()
                .all(|(f, _)| f.as_deref().is_some_and(|f| f > today))
            {
                "not_started"
            } else {
                "ended"
            };
            let retired = if matches!(status, "ended" | "ended_unknown_date") {
                Some(
                    before
                        .and_then(|r| r.retired_at.clone())
                        .unwrap_or_else(|| now.clone()),
                )
            } else {
                None
            };
            let recorded = a
                .iter()
                .map(|r| &r.created_at)
                .chain(t.iter().map(|r| &r.created_at))
                .chain(before.map(|r| &r.recorded_at))
                .min()
                .cloned()
                .unwrap_or_else(|| now.clone());
            let evidence_hash = hash(&a, &t);
            if before.is_none_or(|b| {
                b.evidence_hash != evidence_hash || b.retired_at.is_none() != retired.is_none()
            }) {
                out.changed += 1;
            }
            let starts: Vec<_> = events
                .iter()
                .filter(|e| !e.end)
                .map(|e| e.date.clone())
                .collect();
            out.upserts.push(RelationshipUpsert {
                from_page_id: key.from_page_id,
                to_page_id: key.to_page_id,
                link_type: key.link_type.clone(),
                scope: scope.into(),
                source_id: a
                    .first()
                    .map(|r| r.source_id.clone())
                    .unwrap_or_else(|| t[0].source_id.clone()),
                semantics: semantics.into(),
                valid_ranges: format!(
                    "{{{}}}",
                    ranges
                        .iter()
                        .map(|(f, t)| format!(
                            "{}{},{})",
                            if f.is_none() { "(" } else { "[" },
                            f.as_deref().unwrap_or(""),
                            t.as_deref().unwrap_or("")
                        ))
                        .collect::<Vec<_>>()
                        .join(",")
                ),
                status_now: status.into(),
                first_start: starts.first().cloned(),
                last_start: starts.last().cloned(),
                last_end: events.iter().rev().find(|e| e.end).map(|e| e.date.clone()),
                undated_present: present,
                undated_past: past,
                disputed,
                recorded_at: recorded,
                retired_at: retired,
                evidence_hash,
            });
        }
    }
    out
}
/// Refresh unique temporal keys once, before the writer commits.
pub(crate) fn refresh(
    tx: &mut dyn KvWrite,
    keys: impl IntoIterator<Item = RelationshipKey>,
    ctx: &RefreshContext,
    now: i64,
) -> Result<()> {
    // World is a write-side classification, never a caller-selectable privacy bypass.
    let mut safe_context = ctx.clone();
    safe_context.origin_policy.entity_privacy = true;
    safe_context.origin_policy.provenance_only = false;
    let ctx = &safe_context;
    ctx.validate()?;
    let keys: Vec<_> = keys
        .into_iter()
        .filter(|k| ctx.semantics(&k.link_type).is_some())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    if keys.is_empty() {
        return Ok(());
    }
    let input = EvidenceInput {
        keys: keys.clone(),
        origin_policy: Some(ctx.origin_policy.clone()),
    };
    let evidence = read_evidence(&*tx, &input)?;
    write_state(tx, &build(&keys, &evidence, ctx, now), now)?;
    Ok(())
}
/// A changed link's relationship identity, captured before deletion too.
pub(crate) fn key(link: &crate::links::LinkRecord) -> RelationshipKey {
    RelationshipKey::new(link.from_page_id, link.to_page_id, &link.link_type)
}

#[cfg(test)]
#[path = "relationship_refresh_tests.rs"]
mod tests;
