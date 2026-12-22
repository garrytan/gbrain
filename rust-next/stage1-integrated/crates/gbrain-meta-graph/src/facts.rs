#![forbid(unsafe_code)]

use crate::generation::FACTS;
use crate::meta::read_regular_optional_file;
use gbrain_contract::{ConsistentSnapshot, WalOp};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, RwLock};

/// Exact PG `FINGERPRINT_PUNCTUATION` from `src/core/facts/withdrawal-schema.ts:12`.
/// `+` and `#` are intentionally preserved ("C++", "C#", "F#").
pub const FINGERPRINT_PUNCTUATION: &str =
    "!\"$%&'()*,-/:;<=>?@[\\]^_`{|}~\u{2018}\u{2019}\u{201a}\u{201c}\u{201d}\u{201e}\u{00ab}\u{00bb}\u{2039}\u{203a}\u{2013}\u{2014}\u{2015}\u{2026}\u{00b7}\u{2022}\u{00a1}\u{00bf}";

/// Byte-identical Rust twin of `gbrain_fact_normalize` / `normalizeLoweredClaim` in
/// `src/core/facts/withdrawal-schema.ts:15-19`.
pub fn normalize_lowered_claim(claim: &str) -> String {
    let lowered = claim.to_lowercase();
    let mut step1 = String::with_capacity(lowered.len());
    for ch in lowered.chars() {
        if FINGERPRINT_PUNCTUATION.contains(ch) || ch.is_whitespace() {
            step1.push(' ');
        } else {
            step1.push(ch);
        }
    }
    let mut step2 = String::with_capacity(step1.len());
    let mut prev_space = false;
    for ch in step1.chars() {
        if ch == ' ' {
            if !prev_space {
                step2.push(' ');
                prev_space = true;
            }
        } else {
            step2.push(ch);
            prev_space = false;
        }
    }
    let chars: Vec<char> = step2.chars().collect();
    let mut step3 = String::with_capacity(step2.len());
    for i in 0..chars.len() {
        if chars[i] == '.' {
            let next = chars.get(i + 1).copied();
            if matches!(next, None | Some('.') | Some(' ')) {
                step3.push(' ');
            } else {
                step3.push('.');
            }
        } else {
            step3.push(chars[i]);
        }
    }
    let mut out = String::with_capacity(step3.len());
    let mut in_space = true;
    for ch in step3.chars() {
        if ch == ' ' {
            if !in_space {
                out.push(' ');
                in_space = true;
            }
        } else {
            out.push(ch);
            in_space = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

pub fn fact_fingerprint_v2(claim: &str) -> [u8; 32] {
    let norm = normalize_lowered_claim(claim);
    let mut h = Sha256::new();
    h.update(norm.as_bytes());
    h.finalize().into()
}

pub fn fact_fingerprint_v1(claim: &str) -> [u8; 32] {
    let trimmed = claim.trim().to_lowercase();
    let mut norm = String::with_capacity(trimmed.len());
    let mut prev_ws = false;
    for ch in trimmed.chars() {
        if ch.is_whitespace() {
            if !prev_ws {
                norm.push(' ');
                prev_ws = true;
            }
        } else {
            norm.push(ch);
            prev_ws = false;
        }
    }
    let mut h = Sha256::new();
    h.update(norm.as_bytes());
    h.finalize().into()
}

pub fn hex_prefix_16(hash: &[u8; 32]) -> String {
    let mut s = String::with_capacity(16);
    for b in &hash[..8] {
        use std::fmt::Write;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FactVectorState {
    Valid1024,
    Missing,
    MismatchedModel { dim: u16 },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FactRecord {
    pub fact_id: u64,
    pub source_id: String,
    pub entity_slug: Option<String>,
    pub source_markdown_slug: Option<String>,
    pub origin_dense_slot: Option<u32>,
    #[serde(default)]
    pub origin_page_id: Option<u64>,
    pub claim_text: String,
    pub fingerprint_v2: [u8; 32],
    pub fingerprint_v1: [u8; 32],
    pub vector_state: FactVectorState,
    pub vector_space_id: u32,
    #[serde(default)]
    pub is_v2_structured: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct WithdrawalKey {
    pub source_id: String,
    pub subject: String,
    pub fingerprint: [u8; 32],
}

#[derive(Debug, Serialize, Deserialize)]
struct PageOrigin {
    id: u64,
    revision: u64,
    source: String,
    slug: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct FactStoreDisk {
    facts: Vec<FactRecord>,
    withdrawals_v2: HashSet<WithdrawalKey>,
    withdrawals_v1: HashSet<WithdrawalKey>,
    legacy_prefixes: HashSet<(String, String, String)>,
    purges: HashSet<WithdrawalKey>,
    #[serde(default)]
    deleted_slots: HashSet<u32>,
    #[serde(default)]
    active_page_by_slot: HashMap<u32, PageOrigin>,
}

impl FactStoreDisk {
    fn change_subject(&mut self, source: &str, old: &str, new: Option<&str>) {
        if old.is_empty() || old == "*" || new == Some(old) {
            return;
        }
        for keys in [&mut self.withdrawals_v2, &mut self.withdrawals_v1, &mut self.purges] {
            *keys = keys.drain().filter_map(|mut key| {
                if key.source_id == source && key.subject == old {
                    key.subject = new?.to_owned();
                }
                Some(key)
            }).collect();
        }
        self.legacy_prefixes = self.legacy_prefixes.drain().filter_map(|(src, mut subject, prefix)| {
            if src == source && subject == old {
                subject = new?.to_owned();
            }
            Some((src, subject, prefix))
        }).collect();
        self.facts.retain_mut(|fact| {
            if fact.source_id == source {
                for slug in [&mut fact.source_markdown_slug, &mut fact.entity_slug] {
                    if slug.as_deref() == Some(old) {
                        let Some(next) = new else {return false;};
                        *slug = Some(next.to_owned());
                    }
                }
            }
            true
        });
    }

    fn purge_page(&mut self, slot: u32, subject: Option<(&str, &str)>) {
        if let Some(page) = self.active_page_by_slot.remove(&slot) {
            self.change_subject(&page.source, &page.slug, None);
        }
        if let Some((source, slug)) = subject {
            self.change_subject(source, slug, None);
        }
        self.facts.retain(|f| f.origin_dense_slot != Some(slot));
        self.deleted_slots.remove(&slot);
    }
}

pub struct FactStore {
    root: PathBuf,
    inner: RwLock<FactStoreDisk>,
    dirty: AtomicBool,
    dirty_gen: AtomicU64,
    persisted_gen: AtomicU64,
    persist_lock: Mutex<()>,
}

impl FactStore {
    pub fn open_or_empty(root: impl AsRef<Path>) -> io::Result<Self> {
        let root = root.as_ref().to_path_buf();
        let _files = FACTS.open(&root)?;
        let path = root.join("facts_store.json");
        let inner = if let Some(raw) = read_regular_optional_file(&path)? {
            serde_json::from_slice(&raw).map_err(|e| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("corrupt facts_store.json: {e}"),
                )
            })?
        } else {
            FactStoreDisk::default()
        };
        Ok(Self {
            root,
            inner: RwLock::new(inner),
            dirty: AtomicBool::new(false),
            dirty_gen: AtomicU64::new(0),
            persisted_gen: AtomicU64::new(0),
            persist_lock: Mutex::new(()),
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn insert_fact(
        &self,
        fact_id: u64,
        source_id: &str,
        entity_slug: Option<String>,
        source_markdown_slug: Option<String>,
        origin_dense_slot: Option<u32>,
        claim_text: &str,
        vector_dim: u16,
        vector_space_id: u32,
    ) -> FactVectorState {
        let vector_state = match vector_dim {
            0 => FactVectorState::Missing,
            1024 => FactVectorState::Valid1024,
            d => FactVectorState::MismatchedModel { dim: d },
        };
        let mut st = self.inner.write().unwrap();
        let origin_page_id = origin_dense_slot.and_then(|s| st.active_page_by_slot.get(&s).map(|p| p.id));
        let rec = FactRecord {
            fact_id,
            source_id: source_id.to_string(),
            entity_slug,
            source_markdown_slug,
            origin_dense_slot,
            origin_page_id,
            claim_text: claim_text.to_string(),
            fingerprint_v2: fact_fingerprint_v2(claim_text),
            fingerprint_v1: fact_fingerprint_v1(claim_text),
            vector_state,
            vector_space_id,
            is_v2_structured: false,
        };
        st.facts.push(rec);
        self.dirty_gen.fetch_add(1, Ordering::AcqRel);
        self.dirty.store(true, Ordering::Release);
        vector_state
    }

    pub fn apply_wal_op(&self, op: &WalOp) {
        let mut st = self.inner.write().unwrap();
        let mut mutated = true;
        match op {
            WalOp::AssertStructuredFact { record, .. } => {
                if !st.facts.iter().any(|f| f.fact_id == record.assertion_id) {
                    let origin_page_id = record
                        .origin_dense_slot
                        .and_then(|s| st.active_page_by_slot.get(&s).map(|p| p.id));
                    st.facts.push(FactRecord {
                    fact_id: record.assertion_id,
                    source_id: record.source_id.clone(),
                    entity_slug: record.entity_slug.clone(),
                    source_markdown_slug: record.source_markdown_slug.clone(),
                    origin_dense_slot: record.origin_dense_slot,
                    origin_page_id,
                    claim_text: record.claim_text.clone(),
                    fingerprint_v2: record.fingerprint_v2,
                    fingerprint_v1: record.fingerprint_v1,
                    vector_state: FactVectorState::Missing,
                    vector_space_id: 0,
                    is_v2_structured: true,
                });
                }
            }
            WalOp::WithdrawFact {
                source_id,
                subject,
                fingerprint_v2,
                fingerprint_v1,
                legacy_prefix_16hex,
                ..
            } => {
                let subj = subject.clone().unwrap_or_else(|| "*".to_string());
                st.withdrawals_v2.insert(WithdrawalKey {
                    source_id: source_id.clone(),
                    subject: subj.clone(),
                    fingerprint: *fingerprint_v2,
                });
                st.withdrawals_v1.insert(WithdrawalKey {
                    source_id: source_id.clone(),
                    subject: subj.clone(),
                    fingerprint: *fingerprint_v1,
                });
                if let Some(p16) = legacy_prefix_16hex {
                    st.legacy_prefixes
                        .insert((source_id.clone(), subj, p16.clone()));
                }
            }
            WalOp::PurgeFact {
                source_id,
                subject,
                fingerprint_v2,
                fingerprint_v1,
                legacy_prefix_16hex,
                ..
            } => {
                let subj = subject.clone().unwrap_or_else(|| "*".to_string());
                let key = WithdrawalKey {
                    source_id: source_id.clone(),
                    subject: subj.clone(),
                    fingerprint: *fingerprint_v2,
                };
                st.purges.insert(key);
                if let Some(fp1) = fingerprint_v1 {
                    st.withdrawals_v1.insert(WithdrawalKey {
                        source_id: source_id.clone(),
                        subject: subj.clone(),
                        fingerprint: *fp1,
                    });
                }
                if let Some(p16) = legacy_prefix_16hex {
                    st.legacy_prefixes
                        .insert((source_id.clone(), subj.clone(), p16.clone()));
                }
                st.facts.retain(|f| {
                    if f.source_id != *source_id || !Self::subject_covers_fact(&subj, f) {
                        return true;
                    }
                    let matches_v2 = f.fingerprint_v2 == *fingerprint_v2;
                    let matches_v1 = fingerprint_v1.is_some_and(|fp1| f.fingerprint_v1 == fp1);
                    let matches_legacy = legacy_prefix_16hex.as_deref().is_some_and(|p16| {
                        hex_prefix_16(&f.fingerprint_v2) == p16
                            || hex_prefix_16(&f.fingerprint_v1) == p16
                    });
                    !(matches_v2 || matches_v1 || matches_legacy)
                });
            }
            WalOp::PutPage {
                page_id,
                dense_slot,
                source_id,
                slug,
                revision,
                ..
            } => {
                let was_deleted = st.deleted_slots.remove(dense_slot);
                let prev = st.active_page_by_slot.insert(*dense_slot, PageOrigin {
                    id: *page_id, revision: *revision, source: source_id.clone(), slug: slug.clone(),
                });
                if let Some(old) = &prev
                    && old.id == *page_id && old.source == *source_id
                {
                    st.change_subject(source_id, &old.slug, Some(slug));
                }
                st.facts.retain_mut(|f| {
                    if f.origin_dense_slot != Some(*dense_slot) {
                        return true;
                    }
                    if f.source_id != *source_id || f.origin_page_id.is_some_and(|id| id != *page_id)
                        || (f.origin_page_id.is_none() && (was_deleted || prev.is_some() ||
                            f.source_markdown_slug.as_ref().is_some_and(|s| s != slug))) {
                        return false;
                    }
                    f.origin_page_id = Some(*page_id);
                    if f.source_markdown_slug.is_some() {
                        f.source_markdown_slug = Some(slug.clone());
                    }
                    true
                });
            }
            WalOp::DeletePage {
                page_id,
                dense_slot,
                ..
            } => {
                let ins_del = st.deleted_slots.insert(*dense_slot);
                let mut bound_any = false;
                for f in &mut st.facts {
                    if f.origin_dense_slot == Some(*dense_slot) && f.origin_page_id.is_none() {
                        f.origin_page_id = Some(*page_id);
                        bound_any = true;
                    }
                }
                mutated = ins_del || bound_any;
            }
            WalOp::PurgePage { dense_slot, page_id, .. } => {
                if st.active_page_by_slot.get(dense_slot).is_none_or(|p| p.id == *page_id) {
                    st.purge_page(*dense_slot, None);
                }
            }
            _ => {
                mutated = false;
            }
        }
        if mutated {
            self.dirty_gen.fetch_add(1, Ordering::AcqRel);
        self.dirty.store(true, Ordering::Release);
        }
    }

    /// Cascades hard page purge across both `origin_dense_slot` and matching `(source_id, slug)`.
    pub fn purge_page_by_slot_or_slug(
        &self,
        dense_slot: u32,
        source_id: Option<&str>,
        slug: Option<&str>,
    ) {
        let mut st = self.inner.write().unwrap();
        st.purge_page(dense_slot, source_id.zip(slug));
        self.dirty_gen.fetch_add(1, Ordering::AcqRel);
        self.dirty.store(true, Ordering::Release);
    }

    pub fn subject_covers_fact(w_subject: &str, f: &FactRecord) -> bool {
        let src_slug = f.source_markdown_slug.as_deref().unwrap_or("");
        let ent_slug = f.entity_slug.as_deref().unwrap_or("");
        if src_slug.starts_with("memory/members/") {
            return w_subject == src_slug;
        }
        if w_subject == "*" {
            return true;
        }
        if !ent_slug.is_empty() && w_subject == ent_slug {
            return true;
        }
        if !src_slug.is_empty() && w_subject == src_slug {
            return true;
        }
        false
    }

    fn is_fact_suppressed(
        st: &FactStoreDisk,
        f: &FactRecord,
        snap: &ConsistentSnapshot,
        allowed_slots: Option<&roaring::RoaringBitmap>,
    ) -> bool {
        if let Some(slot) = f.origin_dense_slot {
            let page = st.active_page_by_slot.get(&slot);
            if st.deleted_slots.contains(&slot)
                || !snap.wal_tail_mask.matches_page(slot, page.map(|p| (p.id, p.revision)))
                || page.is_some_and(|p| Some(p.id) != f.origin_page_id || p.source != f.source_id) {
                return true;
            }
            if let Some(allow) = allowed_slots
                && !allow.contains(slot)
            {
                return true;
            }
        } else if allowed_slots.is_some() {
            // Fail closed: unbacked facts without a verified allowed origin_dense_slot MUST NOT leak to scoped callers.
            return true;
        }
        let p16_v2 = hex_prefix_16(&f.fingerprint_v2);
        let p16_v1 = hex_prefix_16(&f.fingerprint_v1);
        for wt in &snap.wal_tail_mask.fact_tombstones {
            if wt.source_id == f.source_id {
                let subj = wt.subject.as_deref().unwrap_or("*");
                if Self::subject_covers_fact(subj, f)
                    && (wt.fingerprint_v2 == f.fingerprint_v2
                        || wt.fingerprint_v1 == Some(f.fingerprint_v1)
                        || wt
                            .legacy_prefix_16hex
                            .as_deref()
                            .is_some_and(|p16| p16 == p16_v2 || p16 == p16_v1))
                {
                    return true;
                }
            }
        }
        for w in &st.purges {
            if w.source_id == f.source_id
                && w.fingerprint == f.fingerprint_v2
                && Self::subject_covers_fact(&w.subject, f)
            {
                return true;
            }
        }
        for w in &st.withdrawals_v2 {
            if w.source_id == f.source_id
                && w.fingerprint == f.fingerprint_v2
                && Self::subject_covers_fact(&w.subject, f)
            {
                return true;
            }
        }
        for w in &st.withdrawals_v1 {
            if w.source_id == f.source_id
                && w.fingerprint == f.fingerprint_v1
                && Self::subject_covers_fact(&w.subject, f)
            {
                return true;
            }
        }
        for (src, subj, p16) in &st.legacy_prefixes {
            if src == &f.source_id
                && (p16 == &p16_v2 || p16 == &p16_v1)
                && Self::subject_covers_fact(subj, f)
            {
                return true;
            }
        }
        false
    }

    pub fn lexical_search(
        &self,
        query: &str,
        snap: &ConsistentSnapshot,
        allowed_slots: Option<&roaring::RoaringBitmap>,
    ) -> Vec<FactRecord> {
        let q_terms: Vec<String> = query
            .to_lowercase()
            .split(|c: char| !c.is_alphanumeric() && c != '+' && c != '#')
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .collect();
        let st = self.inner.read().unwrap();
        let mut out = Vec::new();
        for f in &st.facts {
            if Self::is_fact_suppressed(&st, f, snap, allowed_slots) {
                continue;
            }
            if q_terms.is_empty() {
                out.push(f.clone());
                continue;
            }
            let lc = f.claim_text.to_lowercase();
            if q_terms.iter().all(|t| lc.contains(t.as_str())) {
                out.push(f.clone());
            }
        }
        out
    }

    pub fn vector_state_counts(&self) -> HashMap<&'static str, usize> {
        let st = self.inner.read().unwrap();
        let mut valid = 0;
        let mut missing = 0;
        let mut mismatched = 0;
        for f in &st.facts {
            match f.vector_state {
                FactVectorState::Valid1024 => valid += 1,
                FactVectorState::Missing => missing += 1,
                FactVectorState::MismatchedModel { .. } => mismatched += 1,
            }
        }
        let mut m = HashMap::new();
        m.insert("valid_1024d", valid);
        m.insert("missing_vector", missing);
        m.insert("mismatched_model_rejected", mismatched);
        m
    }

    pub fn is_claim_withdrawn(
        &self,
        source_id: &str,
        subject: Option<&str>,
        claim_text: &str,
        snap: &ConsistentSnapshot,
    ) -> bool {
        self.is_claim_withdrawn_scoped(source_id, subject, None, claim_text, snap, None)
    }

    pub fn is_claim_withdrawn_scoped(
        &self,
        source_id: &str,
        subject: Option<&str>,
        origin_dense_slot: Option<u32>,
        claim_text: &str,
        snap: &ConsistentSnapshot,
        allowed_slots: Option<&roaring::RoaringBitmap>,
    ) -> bool {
        if let Some(allow) = allowed_slots {
            match origin_dense_slot {
                Some(slot) if allow.contains(slot) => {}
                _ => return false,
            }
        }
        let probe = FactRecord {
            fact_id: 0,
            source_id: source_id.to_string(),
            entity_slug: subject.map(|s| s.to_string()),
            source_markdown_slug: subject.map(|s| s.to_string()),
            origin_dense_slot,
            origin_page_id: None,
            claim_text: claim_text.to_string(),
            fingerprint_v2: fact_fingerprint_v2(claim_text),
            fingerprint_v1: fact_fingerprint_v1(claim_text),
            vector_state: FactVectorState::Missing,
            vector_space_id: 0,
            is_v2_structured: false,
        };
        let st = self.inner.read().unwrap();
        Self::is_fact_suppressed(&st, &probe, snap, None)
    }

    pub fn counts(&self) -> (u64, u64, u64) {
        let st = self.inner.read().unwrap();
        (
            st.facts.len() as u64,
            st.withdrawals_v2.len() as u64,
            st.purges.len() as u64,
        )
    }

    /// Counts persisted + replayed v2-only structured assertions (`WalOp::AssertStructuredFact`)
    /// so format-v1 downgrade detects them even after checkpoint WAL reclamation.
    pub fn structured_assertion_count(&self) -> usize {
        self.inner
            .read()
            .unwrap()
            .facts
            .iter()
            .filter(|f| f.is_v2_structured)
            .count()
    }

    pub fn persist(&self) -> io::Result<()> {
        let _pl = self.persist_lock.lock().unwrap();
        let mut files = FACTS.open(&self.root)?;
        let is_dirty = self.dirty.load(Ordering::Acquire)
            || self.dirty_gen.load(Ordering::Acquire) != self.persisted_gen.load(Ordering::Acquire);
        if !is_dirty {
            return Ok(());
        }
        let (snap_gen, raw) = {
            let st = self.inner.read().unwrap();
            let cur_gen = self.dirty_gen.load(Ordering::Acquire);
            let bytes = serde_json::to_vec(&*st).map_err(|e| io::Error::other(e.to_string()))?;
            (cur_gen, bytes)
        };
        files.put("facts_store.json", &raw)?;
        files.commit()?;
        self.persisted_gen.fetch_max(snap_gen, Ordering::AcqRel);
        {
            let _st = self.inner.read().unwrap();
            if self.dirty_gen.load(Ordering::Acquire) == snap_gen {
                self.dirty.store(false, Ordering::Release);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gbrain_contract::{Lsn, WalTailMask};

    #[test]
    fn pg_parity_fingerprint_punctuation_and_dots() {
        assert_eq!(normalize_lowered_claim("Uses C++ and Node.js 3.5."), "uses c++ and node.js 3.5");
        assert_eq!(normalize_lowered_claim("Prefers .NET & C#, F#!"), "prefers .net c# f#");
        assert_eq!(
            fact_fingerprint_v2("Alice prefers C++."),
            fact_fingerprint_v2("  alice   prefers C++! ")
        );
        assert_ne!(fact_fingerprint_v2("Uses C++"), fact_fingerprint_v2("Uses C"));
    }

    #[test]
    fn member_isolation_and_physical_purge() {
        let tmp = std::env::temp_dir().join(format!("gbrain-facts-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        let store = FactStore::open_or_empty(&tmp).unwrap();

        store.insert_fact(
            1,
            "s1",
            Some("alice-example".into()),
            Some("people/alice-example".into()),
            None,
            "Alice works at Acme Corp.",
            1024,
            1,
        );
        store.insert_fact(
            2,
            "s1",
            Some("alice-example".into()),
            Some("memory/members/member-1".into()),
            None,
            "Alice works at Acme Corp.",
            1024,
            1,
        );
        store.apply_wal_op(&WalOp::WithdrawFact {
            source_id: "s1".into(),
            subject: None,
            fingerprint_v2: fact_fingerprint_v2("Alice works at Acme Corp"),
            fingerprint_v1: fact_fingerprint_v1("Alice works at Acme Corp"),
            legacy_prefix_16hex: None,
            withdrawn_at_us: 100,
            request_id: None,
        });
        let snap = ConsistentSnapshot {
            checkpoint_lsn: Lsn::ZERO,
            durable_lsn: Lsn(1),
            policy_epoch: 0,
            caller_grant_epoch: 0,
            wal_tail_mask: WalTailMask::default(),
        };
        let hits = store.lexical_search("acme", &snap, None);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].source_markdown_slug.as_deref(), Some("memory/members/member-1"));

        // Physically purge both the normal page fact (via "*") and the member page fact
        store.apply_wal_op(&WalOp::PurgeFact {
            source_id: "s1".into(),
            subject: None,
            fingerprint_v2: fact_fingerprint_v2("Alice works at Acme Corp."),
            fingerprint_v1: Some(fact_fingerprint_v1("Alice works at Acme Corp.")),
            legacy_prefix_16hex: None,
            purged_at_us: 199,
            request_id: None,
        });
        // Wildcard PurgeFact("*") must not delete the member page fact.
        assert_eq!(store.lexical_search("acme", &snap, None).len(), 1);
        store.apply_wal_op(&WalOp::PurgeFact {
            source_id: "s1".into(),
            subject: Some("memory/members/member-1".into()),
            fingerprint_v2: fact_fingerprint_v2("Alice works at Acme Corp."),
            fingerprint_v1: Some(fact_fingerprint_v1("Alice works at Acme Corp.")),
            legacy_prefix_16hex: None,
            purged_at_us: 200,
            request_id: None,
        });
        store.persist().unwrap();
        let raw = std::fs::read_to_string(tmp.join("facts_store.json")).unwrap();
        assert!(!raw.contains("Acme Corp"), "purged claim bytes must NOT survive on disk!");
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
