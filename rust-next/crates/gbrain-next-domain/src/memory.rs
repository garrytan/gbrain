//! Single-owner agent memory semantics: TIM-37 briefing exclusion, salience decay,
//! active-fact supersession DAG + withdrawal fence + `NULL` valid-time evaluation,
//! `W32` byte-order ties, and `W186` Unicode alias normalization.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use unicode_normalization::UnicodeNormalization;

use crate::errors::KernelError;
use crate::primitives::{FactId, PageSlug, SafeText, TimestampUs};

/// Microseconds per 24-hour UTC day.
pub const MICROS_PER_DAY: f64 = 86_400_000_000.0;

/// TIM-37: exclude `briefings/` pages from salience scans unless `slug_prefix` starts with `"briefings"`.
pub fn should_exclude_briefing(slug_prefix: Option<&str>, slug: &str) -> bool {
    let explicitly_briefings = slug_prefix.is_some_and(|p| p.starts_with("briefings"));
    !explicitly_briefings && slug.starts_with("briefings/")
}

/// Per-prefix hyperbolic recency decay parameters matching `src/core/search/recency-decay.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct RecencyDecayConfig {
    /// Days until the recency boost halves; 0.0 means evergreen (no decay boost).
    pub halflife_days: f64,
    /// Maximum recency boost at `days_old == 0`.
    pub coefficient: f64,
}

impl RecencyDecayConfig {
    /// Default fallback decay matching `DEFAULT_FALLBACK` in `recency-decay.ts`.
    pub const DEFAULT_FALLBACK: Self = Self {
        halflife_days: 90.0,
        coefficient: 0.3,
    };
    /// Flat v0.29.0 fallback matching `recency_bias: 'flat'`.
    pub const FLAT_FALLBACK: Self = Self {
        halflife_days: 1.0,
        coefficient: 1.0,
    };
}

/// Canonical default per-prefix recency decay map matching `DEFAULT_RECENCY_DECAY`.
pub fn default_recency_decay_map() -> BTreeMap<String, RecencyDecayConfig> {
    const DEFAULTS: &[(&str, f64, f64)] = &[
        ("concepts/", 0.0, 0.0),
        ("originals/", 180.0, 0.5),
        ("writing/", 365.0, 0.4),
        ("daily/", 14.0, 1.5),
        ("meetings/", 60.0, 1.0),
        ("chat/", 7.0, 1.0),
        ("media/x/", 7.0, 1.5),
        ("media/articles/", 90.0, 0.5),
        ("people/", 365.0, 0.3),
        ("companies/", 365.0, 0.3),
        ("deals/", 180.0, 0.5),
    ];
    DEFAULTS
        .iter()
        .map(|&(p, h, c)| {
            (
                p.to_owned(),
                RecencyDecayConfig {
                    halflife_days: h,
                    coefficient: c,
                },
            )
        })
        .collect()
}

/// Hyperbolic recency component matching `buildRecencyComponentSql` (longest-prefix match wins).
pub fn compute_recency_component(
    slug: &str,
    effective_us: TimestampUs,
    as_of_us: TimestampUs,
    decay_map: &BTreeMap<String, RecencyDecayConfig>,
    fallback: RecencyDecayConfig,
) -> Result<f64, KernelError> {
    let cfg = decay_map
        .iter()
        .filter(|(prefix, _)| slug.starts_with(prefix.as_str()))
        .max_by_key(|(prefix, _)| prefix.len())
        .map_or(fallback, |(_, &c)| c);

    if !cfg.halflife_days.is_finite() || !cfg.coefficient.is_finite() {
        return Err(KernelError::non_finite_float("recency_decay"));
    }
    if cfg.halflife_days < 0.0 || cfg.coefficient < 0.0 {
        return Err(KernelError::invalid_argument(
            "recency_decay",
            "halflife_days and coefficient must be >= 0",
        ));
    }
    if cfg.halflife_days == 0.0 || cfg.coefficient == 0.0 {
        return Ok(0.0);
    }
    let delta_us = as_of_us.get().saturating_sub(effective_us.get());
    let days_old = (delta_us as f64 / MICROS_PER_DAY).max(0.0);
    let recency = cfg.coefficient / (1.0 + (days_old / cfg.halflife_days));
    if !recency.is_finite() {
        return Err(KernelError::non_finite_float("recency_decay"));
    }
    Ok(recency)
}

/// Canonical salience score matching `src/core/engine-sql/salience.ts:165`:
/// `(emotional_weight * 5.0) + ln(1 + take_count) + recency_component`.
pub fn compute_salience_score(
    slug: &str,
    emotional_weight: f64,
    take_count: u64,
    effective_us: TimestampUs,
    as_of_us: TimestampUs,
    decay_map: &BTreeMap<String, RecencyDecayConfig>,
    fallback: RecencyDecayConfig,
) -> Result<f64, KernelError> {
    if !emotional_weight.is_finite() {
        return Err(KernelError::non_finite_float("emotional_weight"));
    }
    let recency = compute_recency_component(slug, effective_us, as_of_us, decay_map, fallback)?;
    let score = (emotional_weight * 5.0) + (1.0 + take_count as f64).ln() + recency;
    if !score.is_finite() {
        return Err(KernelError::non_finite_float("salience_score"));
    }
    Ok(score)
}

/// Half-open UTC valid-time evaluation `[valid_from, valid_until)` where `None` = `(-inf, +inf)`.
pub fn is_valid_at(
    valid_from: Option<TimestampUs>,
    valid_until: Option<TimestampUs>,
    as_of: TimestampUs,
) -> bool {
    valid_from.is_none_or(|s| as_of.get() >= s.get())
        && valid_until.is_none_or(|e| as_of.get() < e.get())
}

/// Fact record for supersession DAG, withdrawal fence, and temporal evaluation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct FactRecord {
    /// Positive fact identifier.
    pub id: FactId,
    /// Owning entity slug, if any.
    pub entity_slug: Option<PageSlug>,
    /// Claim text.
    pub claim: SafeText,
    /// Optional fact superseded by this record (`this -> supersedes`).
    pub supersedes: Option<FactId>,
    /// UTC timestamp when the fact was recorded.
    pub recorded_at: TimestampUs,
    /// Optional inclusive valid-time start (`None` = -inf).
    pub valid_from: Option<TimestampUs>,
    /// Optional exclusive valid-time end (`None` = +inf).
    pub valid_until: Option<TimestampUs>,
    /// Whether the fact was explicitly withdrawn.
    pub withdrawn: bool,
}

/// Recorded withdrawal fence preventing resurrection of a forgotten claim.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct FactWithdrawal {
    /// Normalized claim fingerprint (`normalize_claim_fingerprint`).
    pub claim_fingerprint: SafeText,
    /// Entity slug when entity-scoped, or `None` for `all_entities`.
    pub entity_slug: Option<PageSlug>,
    /// UTC timestamp of withdrawal.
    pub withdrawn_at: TimestampUs,
}

/// Write-time supersession DAG acyclicity check rejecting self-loops and cycles.
pub fn validate_supersession_dag(
    existing_edges: &[(FactId, FactId)],
    proposed: (FactId, FactId),
) -> Result<(), KernelError> {
    let (child, parent) = proposed;
    if child == parent {
        return Err(KernelError::invalid_argument(
            "supersedes",
            "fact cannot supersede itself",
        ));
    }
    let mut adj: HashMap<FactId, Vec<FactId>> = HashMap::new();
    for &(from, to) in existing_edges {
        adj.entry(from).or_default().push(to);
    }
    let mut stack = vec![parent];
    let mut visited = HashSet::new();
    while let Some(node) = stack.pop() {
        if node == child {
            return Err(KernelError::invalid_argument(
                "supersedes",
                "circular fact supersession cycle rejected",
            ));
        }
        if visited.insert(node)
            && let Some(neighbors) = adj.get(&node)
        {
            stack.extend(neighbors.iter().copied());
        }
    }
    Ok(())
}

/// Resolves active facts as of `as_of` with a visited-set cycle guard for legacy cycles.
pub fn resolve_active_facts(facts: &[FactRecord], as_of: TimestampUs) -> Vec<FactRecord> {
    resolve_active_facts_with_chain(facts, &[], as_of)
}

/// Resolves active facts from `authorized_facts` while traversing `supersession_links`
/// across hidden/unauthorized intermediate facts without emitting any hidden rows.
///
/// # M0 Hidden-Fact Supersession Contract (No Existence Oracle)
/// Traversal starts strictly from authorized active facts (`authorized_facts`):
/// - If an authorized tip `f_new` supersedes a hidden intermediate `f_mid` which
///   superseded an authorized older fact `f_old`, `f_old` is retired and `f_mid`
///   is never emitted.
/// - If an **unauthorized hidden tip** supersedes an authorized visible fact, the
///   visible fact remains active for unauthorized callers so a hidden correction
///   cannot act as an existence oracle (callers authorized for the tip see the tip
///   and have the older fact retired). M2 storage will formalize whether explicit
///   tombstone retirement is opted in separately from hidden tips.
pub fn resolve_active_facts_with_chain(
    authorized_facts: &[FactRecord],
    supersession_links: &[(FactId, FactId)],
    as_of: TimestampUs,
) -> Vec<FactRecord> {
    let by_id: HashMap<FactId, &FactRecord> = authorized_facts
        .iter()
        .filter(|f| f.recorded_at.get() <= as_of.get())
        .map(|f| (f.id, f))
        .collect();

    let mut next_edge: HashMap<FactId, FactId> = supersession_links.iter().copied().collect();
    for fact in by_id.values() {
        if let Some(target) = fact.supersedes {
            next_edge.entry(fact.id).or_insert(target);
        }
    }

    // O(N) supersession walk: track whether each target was visited by one active
    // root (Some(root)) or two+ distinct roots (None). Once two distinct roots have
    // walked through a node, every reachable node downstream is already marked
    // superseded, capping total edge traversals at <= 2N even on arbitrary cycles.
    let mut superseded_ids: HashSet<FactId> = HashSet::new();
    let mut visited_by: HashMap<FactId, Option<FactId>> = HashMap::new();
    for fact in by_id.values() {
        if fact.withdrawn || !is_valid_at(fact.valid_from, fact.valid_until, as_of) {
            continue;
        }
        let mut cursor = fact.supersedes;
        while let Some(target) = cursor {
            if target == fact.id {
                break;
            }
            match visited_by.get_mut(&target) {
                None => {
                    visited_by.insert(target, Some(fact.id));
                }
                Some(slot @ Some(_)) if *slot != Some(fact.id) => {
                    *slot = None;
                }
                Some(_) => break,
            }
            superseded_ids.insert(target);
            cursor = next_edge.get(&target).copied();
        }
    }

    let mut active: Vec<FactRecord> = by_id
        .values()
        .filter(|f| {
            !f.withdrawn
                && !superseded_ids.contains(&f.id)
                && is_valid_at(f.valid_from, f.valid_until, as_of)
        })
        .map(|&f| f.clone())
        .collect();
    active.sort_by(|a, b| {
        a.recorded_at
            .cmp(&b.recorded_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    active
}

/// Exact punctuation folded to space by PostgreSQL `gbrain_fact_normalize`
/// (`src/core/facts/withdrawal-schema.ts`). Keeps `+`, `#`, and interior `.`.
pub const FINGERPRINT_PUNCTUATION: &str = "!\"$%&'()*,-/:;<=>?@[\\]^_`{|}~\u{2018}\u{2019}\u{201a}\u{201c}\u{201d}\u{201e}\u{00ab}\u{00bb}\u{2039}\u{203a}\u{2013}\u{2014}\u{2015}\u{2026}\u{00b7}\u{2022}\u{00a1}\u{00bf}";

#[inline]
fn is_pg_space(ch: char) -> bool {
    matches!(
        ch,
        '\u{0009}'..='\u{000D}'
            | ' '
            | '\u{1680}'
            | '\u{2000}'..='\u{2006}'
            | '\u{2008}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{205F}'
            | '\u{3000}'
    )
}

fn pg_lower(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        if ch == '\u{0130}' {
            out.push('i');
        } else {
            out.extend(ch.to_lowercase());
        }
    }
    out
}

fn collapse_spaces_matching(s: &str, pred: impl Fn(char) -> bool) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_space = false;
    for ch in s.chars() {
        if pred(ch) {
            if !in_space {
                out.push(' ');
                in_space = true;
            }
        } else {
            out.push(ch);
            in_space = false;
        }
    }
    out
}

fn fold_trailing_dots_and_trim(s: &str) -> String {
    let mut folded = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '.' && matches!(chars.peek(), None | Some('.' | ' ')) {
            folded.push(' ');
        } else {
            folded.push(ch);
        }
    }
    let collapsed = collapse_spaces_matching(&folded, |c| c == ' ');
    collapsed.trim_matches(' ').to_owned()
}

/// Rust twin of TypeScript `normalizeLoweredClaim` for already-lowered text.
pub fn normalize_lowered_claim(claim: &str) -> String {
    let mut translated = String::with_capacity(claim.len());
    for ch in claim.chars() {
        if FINGERPRINT_PUNCTUATION.contains(ch) {
            translated.push(' ');
        } else {
            translated.push(ch);
        }
    }
    let collapsed = collapse_spaces_matching(&translated, |c| c == ' ');
    fold_trailing_dots_and_trim(&collapsed)
}

/// Exact PostgreSQL `gbrain_fact_normalize` parity (v2 claim fingerprint input, NFC-normalized).
pub fn pg_fact_normalize(claim: &str) -> String {
    let lowered: String = pg_lower(claim).nfc().collect();
    let mut translated = String::with_capacity(lowered.len());
    for ch in lowered.chars() {
        if FINGERPRINT_PUNCTUATION.contains(ch) {
            translated.push(' ');
        } else {
            translated.push(ch);
        }
    }
    let collapsed = collapse_spaces_matching(&translated, is_pg_space);
    fold_trailing_dots_and_trim(&collapsed)
}

/// Exact PostgreSQL `gbrain_fact_fingerprint_v1` pre-hash input (`btrim` + `lower` + `[[:space:]]+`).
pub fn pg_fact_normalize_v1(claim: &str) -> String {
    let lowered = pg_lower(claim.trim_matches(' '));
    collapse_spaces_matching(&lowered, is_pg_space)
}

/// Legacy `#12087` NFC lowercase whitespace-collapsed claim normalizer for 16-hex tombstone backfill.
pub fn legacy_claim_fingerprint_v0(claim: &str) -> String {
    let nfc: String = claim.nfc().collect();
    let mut out = String::with_capacity(nfc.len());
    let mut prev_space = true;
    for ch in nfc.chars() {
        if ch.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.extend(ch.to_lowercase());
            prev_space = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

/// Parses a `[withdrawn:<16-or-64-hex>]` tombstone marker (case-insensitive) into lowercase hex.
pub fn parse_withdrawn_tag(raw: &str) -> Option<String> {
    let t = raw.trim();
    let inner = t.strip_prefix('[').and_then(|s| s.strip_suffix(']'))?;
    let (tag, hex) = inner.split_once(':')?;
    if tag.eq_ignore_ascii_case("withdrawn")
        && (hex.len() == 16 || hex.len() == 64)
        && hex.bytes().all(|b| b.is_ascii_hexdigit())
    {
        Some(hex.to_ascii_lowercase())
    } else {
        None
    }
}

/// Normalizes claim text to the canonical PostgreSQL v2 fingerprint text (`pg_fact_normalize`).
pub fn normalize_claim_fingerprint(claim: &str) -> String {
    pg_fact_normalize(claim)
}

/// Enforces the withdrawal-resurrection fence (`fact_withdrawn`).
pub fn check_withdrawal_fence(
    claim: &str,
    entity_slug: Option<&PageSlug>,
    withdrawals: &[FactWithdrawal],
) -> Result<(), KernelError> {
    let fp = normalize_claim_fingerprint(claim);
    for w in withdrawals {
        if normalize_claim_fingerprint(w.claim_fingerprint.as_str()) != fp {
            continue;
        }
        let scope_matches = match (&w.entity_slug, entity_slug) {
            (None, _) => true,
            (Some(w_slug), Some(req_slug)) => w_slug == req_slug,
            (Some(_), None) => false,
        };
        if scope_matches {
            return Err(KernelError::FactWithdrawn {
                message: "fact_withdrawn: claim was explicitly forgotten and cannot be resurrected"
                    .to_owned(),
            });
        }
    }
    Ok(())
}

/// `W32` (11265711): deterministic timestamp tie-breaking using raw UTF-8 byte order (`LC_ALL=C`).
pub fn compare_timestamp_tie_bytes(
    lhs_ts: TimestampUs,
    lhs_key: &str,
    rhs_ts: TimestampUs,
    rhs_key: &str,
) -> Ordering {
    lhs_ts
        .get()
        .cmp(&rhs_ts.get())
        .then_with(|| lhs_key.as_bytes().cmp(rhs_key.as_bytes()))
}

/// `W186` (10204924): Unicode NFKD/NFC, diacritic, sharp-s/ligature, non-ASCII hyphen,
/// fullwidth, and case-fold alias normalization applied BEFORE predicate matching.
pub fn normalize_alias(raw: &str) -> String {
    let mut folded = String::with_capacity(raw.len());
    for ch in raw.nfkd() {
        if matches!(
            ch,
            '\u{0300}'..='\u{036F}'
                | '\u{1AB0}'..='\u{1AFF}'
                | '\u{1DC0}'..='\u{1DFF}'
                | '\u{20D0}'..='\u{20FF}'
                | '\u{FE20}'..='\u{FE2F}'
        ) {
            continue;
        }
        match ch {
            'ß' | 'ẞ' => folded.push_str("ss"),
            'æ' | 'Æ' => folded.push_str("ae"),
            'œ' | 'Œ' => folded.push_str("oe"),
            'ø' | 'Ø' => folded.push('o'),
            'ł' | 'Ł' => folded.push('l'),
            'đ' | 'Đ' => folded.push('d'),
            '\u{2010}'..='\u{2015}' | '\u{2212}' | '\u{FE58}' | '\u{FE63}' | '\u{FF0D}' => {
                folded.push('-');
            }
            c if c.is_whitespace() => folded.push(' '),
            c => folded.extend(c.to_lowercase()),
        }
    }
    let mut out = String::with_capacity(folded.len());
    let mut prev_space = true;
    for ch in folded.chars() {
        if ch == ' ' {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out.nfc().collect()
}

/// Outcome of resolving a normalized alias against `AliasTable` (`W186` + `S6`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(
    tag = "status",
    content = "entities",
    rename_all = "snake_case",
    deny_unknown_fields
)]
pub enum AliasResolution {
    /// Unambiguously resolved to one canonical entity identifier.
    Unique(SafeText),
    /// Multiple distinct entities share this normalized alias — explicitly flagged, never silently merged.
    Ambiguous(Vec<SafeText>),
    /// Alias not present in table.
    Unresolved,
}

/// Deterministic Unicode alias index normalizing aliases BEFORE matching and flagging collisions explicitly.
#[derive(Debug, Clone, Default)]
pub struct AliasTable {
    by_norm: BTreeMap<String, BTreeSet<SafeText>>,
}

impl AliasTable {
    /// Creates an empty `AliasTable`.
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers an alias for a validated `SafeText` `canonical_entity_id`.
    pub fn register(&mut self, alias: &str, canonical_entity_id: SafeText) {
        let norm = normalize_alias(alias);
        if !norm.is_empty() {
            self.by_norm
                .entry(norm)
                .or_default()
                .insert(canonical_entity_id);
        }
    }

    /// Resolves `query_alias` using `normalize_alias` and flags collisions explicitly.
    pub fn resolve(&self, query_alias: &str) -> AliasResolution {
        let Some(entities) = self.by_norm.get(&normalize_alias(query_alias)) else {
            return AliasResolution::Unresolved;
        };
        let mut sorted: Vec<SafeText> = entities.iter().cloned().collect();
        sorted.sort_by(|a, b| a.as_str().as_bytes().cmp(b.as_str().as_bytes()));
        match sorted.len() {
            0 => AliasResolution::Unresolved,
            1 => AliasResolution::Unique(sorted.remove(0)),
            _ => AliasResolution::Ambiguous(sorted),
        }
    }

    /// Returns all normalized aliases that collide across >= 2 distinct entities.
    pub fn collisions(&self) -> Vec<(String, Vec<String>)> {
        self.by_norm
            .iter()
            .filter(|(_, entities)| entities.len() > 1)
            .map(|(norm, entities)| {
                let mut list: Vec<String> =
                    entities.iter().map(|e| e.as_str().to_owned()).collect();
                list.sort_by(|a, b| a.as_bytes().cmp(b.as_bytes()));
                (norm.clone(), list)
            })
            .collect()
    }
}
