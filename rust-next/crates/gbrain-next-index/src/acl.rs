//! Fail-closed privacy filtering (`POLICY_SETS` + `SLUG_INDEX` prefix exclusion +
//! `member_owner_id` guard + `GBRA-575` fact gate) and static public-world predicate (`a11 F1`).

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use gbrain_next_domain::{
    AccessScope, AclRef, CallerAccess, ChunkPolicyMeta, MEMBER_PAGE_PREFIX, MemberId, PageId,
    PageReaders, PageSlug, Principal, SafeText, SourceNamespace, TimestampUs, TrustCaller,
    WireCallerAccess, is_valid_folder_prefix,
};
use gbrain_next_storage::{
    PAGE_META, POLICY_SETS, PageMetaRow, PolicyKey, SLUG_INDEX, make_slug_key, prefix_upper_bound,
};
use redb::{ReadTransaction, ReadableTable};

use crate::error::IndexError;

/// Compact per-page ACL and filter metadata cached in `SnapshotBundle.live_page_acls`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LivePageMeta {
    /// Dense slot index inside `PAGE_META` and `PAGE_BODIES`.
    pub dense_slot: u32,
    /// Stable 53-bit page id.
    pub page_id: PageId,
    /// Owning source namespace.
    pub source_id: SourceNamespace,
    /// Normalized page slug.
    pub slug: PageSlug,
    /// Page title.
    pub title: SafeText,
    /// Optional owning member id for member-page isolation checks.
    pub member_owner_id: Option<MemberId>,
    /// Schema-agnostic page type tag.
    pub page_type: SafeText,
    /// Reference into deduplicated `POLICY_SETS`.
    pub acl_ref: AclRef,
    /// Effective UTC microsecond timestamp.
    pub effective_date_us: TimestampUs,
    /// Whether this page is soft-deleted.
    pub deleted: bool,
    /// Precomputed static `visible_world` flag for zero-side-channel remote IDF (`a11 F1`).
    pub is_public_world: bool,
}

impl LivePageMeta {
    /// Builds compact live metadata from a `PageMetaRow` and its `PolicyKey`.
    pub fn from_row(r: PageMetaRow, policy: Option<&PolicyKey>) -> Self {
        let deleted = r.deleted_at_us.is_some();
        Self {
            dense_slot: r.dense_slot,
            page_id: r.page_id,
            source_id: r.source_id,
            slug: r.slug,
            title: r.title,
            member_owner_id: r.member_owner_id,
            page_type: r.page_type,
            acl_ref: r.acl_ref,
            effective_date_us: r.effective_date_us,
            deleted,
            is_public_world: !deleted && policy.is_some_and(is_policy_public_world),
        }
    }
}

/// Returns true iff `policy` belongs strictly to the static unauthenticated `visible_world`.
pub fn is_policy_public_world(p: &PolicyKey) -> bool {
    let derived_ok = !p.is_derived || !p.derived_origin_restricted;
    !p.is_private
        && !p.owner_only
        && p.is_safe_chunk
        && derived_ok
        && !p.derived_from_other_member_memory
        && matches!(p.page_readers, PageReaders::Unrestricted)
        && p.folder_rule_ids.is_empty()
}

const ACL_BUCKET_SHIFT: u32 = 8;

/// Copy-on-write bucketed page ACL table (`256` slots per `Arc`-shared bucket).
///
/// Incremental commits clone only the compact outer bucket index (`P / 256` `Arc` bumps)
/// plus touched `<= 256`-slot buckets (zero `String` heap allocations for untouched pages).
#[derive(Debug, Clone, Default)]
pub struct LivePageMap {
    buckets: HashMap<u32, Arc<HashMap<u32, Arc<LivePageMeta>>>>,
    len: usize,
    live_non_deleted: usize,
}

impl LivePageMap {
    /// Builds a bucketed `LivePageMap` from a flat slot map (used on full load / compaction).
    pub fn from_flat(flat: HashMap<u32, LivePageMeta>) -> Self {
        let len = flat.len();
        let mut live_non_deleted = 0_usize;
        let mut raw: HashMap<u32, HashMap<u32, Arc<LivePageMeta>>> = HashMap::new();
        for (slot, meta) in flat {
            if !meta.deleted {
                live_non_deleted += 1;
            }
            raw.entry(slot >> ACL_BUCKET_SHIFT)
                .or_default()
                .insert(slot, Arc::new(meta));
        }
        let buckets = raw.into_iter().map(|(k, v)| (k, Arc::new(v))).collect();
        Self {
            buckets,
            len,
            live_non_deleted,
        }
    }
    /// Returns the number of live non-deleted pages in `O(1)`.
    pub const fn live_non_deleted(&self) -> usize {
        self.live_non_deleted
    }
    /// Looks up live metadata for `dense_slot` in `O(1)`.
    #[inline]
    pub fn get(&self, slot: &u32) -> Option<&LivePageMeta> {
        self.buckets
            .get(&(slot >> ACL_BUCKET_SHIFT))?
            .get(slot)
            .map(Arc::as_ref)
    }
    /// Returns total tracked pages (including soft-deleted tombstones).
    pub const fn len(&self) -> usize {
        self.len
    }
    /// Returns true if no pages are tracked.
    pub const fn is_empty(&self) -> bool {
        self.len == 0
    }
    /// Iterates over all `(dense_slot, &LivePageMeta)` entries.
    pub fn iter(&self) -> impl Iterator<Item = (&u32, &LivePageMeta)> {
        self.buckets
            .values()
            .flat_map(|b| b.iter().map(|(k, v)| (k, v.as_ref())))
    }
    /// Iterates over all tracked `dense_slot` keys.
    pub fn keys(&self) -> impl Iterator<Item = &u32> {
        self.buckets.values().flat_map(|b| b.keys())
    }
}

/// Precomputed fail-closed per-query authorization filter evaluated BEFORE scoring/aggregation.
pub struct QueryAclFilter<'a> {
    scope: &'a AccessScope,
    deny_all: bool,
    remote_labelled_only: bool,
    excluded: HashSet<u32>,
    policies: &'a HashMap<AclRef, PolicyKey>,
    live: &'a LivePageMap,
    cache: RefCell<HashMap<u32, bool>>,
}

impl<'a> QueryAclFilter<'a> {
    /// Computes `folder_coverage` prefix exclusions via byte-ordered `SLUG_INDEX` range scans.
    pub fn build(
        rx: &ReadTransaction,
        scope: &'a AccessScope,
        policies: &'a HashMap<AclRef, PolicyKey>,
        live: &'a LivePageMap,
    ) -> Result<Self, IndexError> {
        let (mut deny_all, mut excluded) = (false, HashSet::new());
        let remote_labelled_only =
            matches!(scope.caller(), TrustCaller::Remote(a) if a.labelled_only);
        if let TrustCaller::Remote(acc) = scope.caller()
            && !acc.folder_coverage.is_empty()
        {
            let tbl = rx.open_table(SLUG_INDEX)?;
            for e in &acc.folder_coverage {
                let (src, pfx) = (e.source_id.as_str(), e.prefix.as_str());
                if !SourceNamespace::is_valid(src)
                    || (!pfx.is_empty() && !is_valid_folder_prefix(pfx))
                {
                    (deny_all, excluded) = (true, HashSet::new());
                    break;
                }
                let k = make_slug_key(src, pfx);
                if pfx.is_empty() || pfx.ends_with('/') {
                    let ub = prefix_upper_bound(&k);
                    let it = if let Some(e) = ub.as_deref() {
                        tbl.range(k.as_slice()..e)?
                    } else {
                        tbl.range(k.as_slice()..)?
                    };
                    for item in it {
                        excluded.insert(item?.1.value());
                    }
                } else if let Some(g) = tbl.get(k.as_slice())? {
                    excluded.insert(g.value());
                }
            }
        }
        Ok(Self {
            scope,
            deny_all,
            remote_labelled_only,
            excluded,
            policies,
            live,
            cache: RefCell::new(HashMap::new()),
        })
    }
    /// Returns whether `scope` is authorized to read page `dense_slot` (BEFORE scoring).
    #[inline]
    pub fn allows_slot(&self, dense_slot: u32) -> bool {
        self.authorized_meta(dense_slot).is_some()
    }
    /// Returns whether `scope` is authorized to read facts from `dense_slot` (`GBRA-575`).
    pub fn allows_fact_slot(&self, dense_slot: u32) -> bool {
        !self.deny_all
            && !self.excluded.contains(&dense_slot)
            && self
                .live
                .get(&dense_slot)
                .is_some_and(|m| self.eval_meta(m, true))
    }
    /// Returns whether every slot is denied (e.g., invalid `folder_coverage` entry).
    pub const fn is_deny_all(&self) -> bool {
        self.deny_all
    }
    /// True if caller may read any non-public-world page (false for unauthenticated remote).
    pub fn can_ever_read_private(&self) -> bool {
        match self.scope.caller() {
            TrustCaller::TrustedLocal { .. } => true,
            TrustCaller::Remote(a) => {
                !a.identity.is_empty()
                    || !a.private_readable_sources.is_empty()
                    || !a.satisfied_rule_ids.is_empty()
                    || a.owner
                    || a.owner_reads_restricted
                    || a.lineage
                    || (!a.audience_identities.is_empty()
                        && a.audience_identities.iter().all(|id| !id.is_empty()))
            }
        }
    }
    /// Returns authorized `LivePageMeta` for `dense_slot`, or `None` if absent/hidden.
    #[inline]
    pub fn authorized_meta(&self, slot: u32) -> Option<&'a LivePageMeta> {
        if self.deny_all || self.excluded.contains(&slot) {
            return None;
        }
        let meta = self.live.get(&slot)?;
        if meta.is_public_world
            && !self.remote_labelled_only
            && meta.member_owner_id.is_none()
            && !meta.slug.as_str().starts_with(MEMBER_PAGE_PREFIX)
        {
            return self
                .scope
                .source_filter()
                .is_none_or(|f| f.as_slice().contains(&meta.source_id))
                .then_some(meta);
        }
        let ok = *self
            .cache
            .borrow_mut()
            .entry(slot)
            .or_insert_with(|| self.eval_meta(meta, false));
        ok.then_some(meta)
    }
    fn eval_meta(&self, meta: &LivePageMeta, for_fact: bool) -> bool {
        let Some(pol) = self.policies.get(&meta.acl_ref) else {
            return false;
        };
        let cm = pol.to_chunk_policy_meta(meta.slug.clone(), meta.deleted);
        let ok = if for_fact {
            cm.allows_fact(self.scope)
        } else {
            cm.allows(self.scope)
        };
        ok && member_owner_guard(meta, &cm, self.scope, for_fact)
    }
}
fn member_owner_guard(
    meta: &LivePageMeta,
    cm: &ChunkPolicyMeta,
    scope: &AccessScope,
    for_fact: bool,
) -> bool {
    let TrustCaller::Remote(acc) = scope.caller() else {
        return true;
    };
    let Some(owner) = meta.member_owner_id.as_ref() else {
        return true;
    };
    let caller = acc.identity.iter().find_map(Principal::member_id);
    if acc.owner_reads_restricted && caller != Some(owner.as_str()) {
        let mut w: WireCallerAccess = (***acc).clone();
        w.owner_reads_restricted = false;
        let Ok(nc) = CallerAccess::from_wire(w) else {
            return false;
        };
        let narrowed = AccessScope::remote(
            nc,
            scope.source_filter().cloned(),
            scope.policy_capabilities_required(),
        );
        if !(if for_fact {
            cm.allows_fact(&narrowed)
        } else {
            cm.allows(&narrowed)
        }) {
            return false;
        }
    }
    !(for_fact
        && acc.labelled_only
        && (!acc.lineage || acc.owner)
        && caller != Some(owner.as_str()))
}
pub(crate) type LoadedAclTables = (HashMap<AclRef, PolicyKey>, LivePageMap);
pub(crate) fn load_live_acls_and_policies(
    rx: &ReadTransaction,
) -> Result<LoadedAclTables, IndexError> {
    let (mut policies, mut flat) = (HashMap::new(), HashMap::new());
    for item in rx.open_table(POLICY_SETS)?.iter()? {
        let (k, v) = item?;
        policies.insert(AclRef(k.value()), PolicyKey::decode(v.value())?);
    }
    for item in rx.open_table(PAGE_META)?.iter()? {
        let row = PageMetaRow::decode(item?.1.value())?;
        let (slot, pol) = (row.dense_slot, policies.get(&row.acl_ref));
        flat.insert(slot, LivePageMeta::from_row(row, pol));
    }
    Ok((policies, LivePageMap::from_flat(flat)))
}
pub(crate) fn patch_live_acls_and_policies(
    rx: &ReadTransaction,
    prev_pols: &Arc<HashMap<AclRef, PolicyKey>>,
    prev_live: &LivePageMap,
    slots: &[u32],
) -> Result<(Arc<HashMap<AclRef, PolicyKey>>, LivePageMap), IndexError> {
    let mut by_bucket: HashMap<u32, Vec<u32>> = HashMap::new();
    for &slot in slots {
        by_bucket
            .entry(slot >> ACL_BUCKET_SHIFT)
            .or_default()
            .push(slot);
    }
    let mut pols_mut: Option<HashMap<AclRef, PolicyKey>> = None;
    let mut buckets = prev_live.buckets.clone();
    let mut len = prev_live.len;
    let mut live_non_deleted = prev_live.live_non_deleted;
    let (pm, ps) = (rx.open_table(PAGE_META)?, rx.open_table(POLICY_SETS)?);
    for (bid, bslots) in by_bucket {
        let mut bmap = buckets.get(&bid).map(|b| (**b).clone()).unwrap_or_default();
        for slot in bslots {
            if let Some(g) = pm.get(slot)? {
                let row = PageMetaRow::decode(g.value())?;
                let pol = if let Some(ref mut pm_map) = pols_mut {
                    if !pm_map.contains_key(&row.acl_ref)
                        && let Some(pg) = ps.get(row.acl_ref.0)?
                    {
                        pm_map.insert(row.acl_ref, PolicyKey::decode(pg.value())?);
                    }
                    pm_map.get(&row.acl_ref)
                } else if let Some(p) = prev_pols.get(&row.acl_ref) {
                    Some(p)
                } else if let Some(pg) = ps.get(row.acl_ref.0)? {
                    let mut cloned = (**prev_pols).clone();
                    cloned.insert(row.acl_ref, PolicyKey::decode(pg.value())?);
                    pols_mut = Some(cloned);
                    pols_mut.as_ref().and_then(|m| m.get(&row.acl_ref))
                } else {
                    None
                };
                let next_meta = Arc::new(LivePageMeta::from_row(row, pol));
                let next_live = !next_meta.deleted;
                match bmap.insert(slot, next_meta) {
                    None => {
                        len += 1;
                        if next_live {
                            live_non_deleted += 1;
                        }
                    }
                    Some(prev_meta) => {
                        let was_live = !prev_meta.deleted;
                        if was_live && !next_live {
                            live_non_deleted = live_non_deleted.saturating_sub(1);
                        } else if !was_live && next_live {
                            live_non_deleted += 1;
                        }
                    }
                }
            } else if let Some(prev_meta) = bmap.remove(&slot) {
                len = len.saturating_sub(1);
                if !prev_meta.deleted {
                    live_non_deleted = live_non_deleted.saturating_sub(1);
                }
            }
        }
        if bmap.is_empty() {
            buckets.remove(&bid);
        } else {
            buckets.insert(bid, Arc::new(bmap));
        }
    }
    let next_pols = pols_mut.map_or_else(|| Arc::clone(prev_pols), Arc::new);
    Ok((
        next_pols,
        LivePageMap {
            buckets,
            len,
            live_non_deleted,
        },
    ))
}
