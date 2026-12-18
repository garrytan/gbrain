//! The reads `remember` and `forget` make before admission (src/core/engine-sql/memory-mutation-reads.ts):
//! `readSourceWriteRow`, `readSourceLocalPath`, `readFactEntitySlug`, `hasLiveFileBackedPage`,
//! `factReadableUnder`, `readRemoteForgetTier` and `readForgetTarget`, and the reads a forget makes to decide what its
//! withdrawal reaches (src/core/persistence/forget-prepare.ts): `isFactEntityUnbacked`, `readLinkedFactCopies`,
//! `hasHiddenFactCopy` and `ownerReachesFact`. Each answers from the source, fact and page records the other families write.
//!
//! The TypeScript member (src/core/rust-engine/store-members/memory-mutation-reads.ts) refuses what the store does not
//! model: a fact id that is not an integer, and a `factReadableUnder` read whose visibility rule a member page or a
//! private-facts grant widens for the caller, and a `readRemoteForgetTier` read whose remote provenance floor is not
//! the no-caller one or a caller record's restricted, unrestricted or owner one (the same refusal covers
//! `readForgetTarget`, `readLinkedFactCopies` and `hasHiddenFactCopy` under their floor), and `ownerReachesFact` for an
//! owner bound to a member, whose pages the owner read rule (GST-2490 lineage) judges.

use crate::Store;
use crate::cli_reads::pg_text::fm_text;
use crate::env::iso;
use crate::error::Result;
use crate::facts::privacy::{FolderCoverage, LabelledOnly, fact_labelled};
use crate::facts::purge::{outcome_marker, unbacked};
use crate::facts::{
    FactRecord, OwnerOnlyCache, access_id, access_readers, hidden_by_deleted_page,
    hidden_by_policy, hidden_by_provenance_page, hidden_by_quarantine, hidden_by_withdrawal,
    read_fact, source_rows,
};
use crate::facts::{PrivacyPolicy, VisibilityWidening, owner_reads_page, world_admits};
use crate::kv::KvRead;
use crate::links::no_nul;
use crate::owner_only::{OwnerOnlyForm, fact_owner_only};
use crate::pages::read_page;
use crate::sources::read_source;
use crate::trust::TrustPolicy;
use crate::trust::fingerprint::WithdrawalMatcher;
use serde::Deserialize;
use serde_json::{Value, json};

/// `factReadableUnder(spec)`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FactReadableQuery {
    pub id: i64,
    pub source_id: String,
    /// The brain owner reads a fact of any visibility; anyone else only a `world` one.
    pub any_visibility: bool,
    /// What widens the world-only rule for the caller (`factVisibilitySql(facts, ['world'])`): a private fact on the caller's own
    /// member page, or in a source of its private-facts grant (`facts/widen.rs`). Unused with `any_visibility`.
    #[serde(default)]
    pub widen: Option<VisibilityWidening>,
    /// `eligibility.floor`: `trustFloorSql` over the fact's stored tier; null sets none.
    pub min_trust: Option<String>,
    /// `eligibility.suppressFlagged`: drop a fact `activationSuppressedSql('facts')` flags.
    pub suppress_flagged: bool,
    /// `excludePrivate`: the private-provenance policy (`facts/privacy.rs`).
    pub exclude_private: Option<PrivacyPolicy>,
}

/// `readRemoteForgetTier(spec)`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoteForgetTierQuery {
    pub fact_id: i64,
    pub source_id: String,
    /// `remoteFloor`: the remote provenance floor, as the no-caller rendering with this
    /// `honorAliases` setting; `None` reads without it.
    pub remote_floor: Option<RemoteFloor>,
}

/// The settings the remote provenance floor renders with: those of the no-caller floor, and for a labelled-only caller or a caller
/// whose record holds pending folder prefixes, the terms the floor adds for them.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoteFloor {
    /// `visibility.honor_aliases`.
    pub honor_aliases: bool,
    /// The caller record's `restricted` flag: whether the brain holds member-access restrictions.
    pub restricted: bool,
    /// The owner-only test the floor ends with (`ownerOnlyFactAllowedSql` on the fact, and the page
    /// owner-only test on its provenance page), in the form the member read off the text. Absent
    /// takes `closed`, which hides the most.
    #[serde(default)]
    pub owner_only: OwnerOnlyForm,
    /// A labelled-only caller's conjunct (`labelledOnlyFactSql`): the fact sits on its own member page, or with lineage on on a
    /// provenance page that names it. Absent for any other caller.
    #[serde(default)]
    pub labelled_only: Option<Box<LabelledOnly>>,
    /// The prefixes the caller's record reads as nobody: a provenance page under one (in its source) is hidden.
    #[serde(default)]
    pub folder_coverage: Vec<FolderCoverage>,
    /// The floor is a caller record's rendering (`PrivacyPolicy::caller_record`): the folder rules a labelled-only caller meets
    /// are read as the record keeps them.
    #[serde(default)]
    pub caller_record: bool,
}

/// `readForgetTarget(spec)`; `lock` (FOR UPDATE) is dropped by the TypeScript member: one store
/// call reads under the store's own lock.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ForgetTargetQuery {
    pub id: i64,
    pub source_id: String,
    /// `worldOnly`: only a `world` fact (a remote caller that is not the owner).
    pub world_only: bool,
    /// `remoteFloor`: the remote provenance floor, as [`RemoteForgetTierQuery::remote_floor`].
    pub remote_floor: Option<RemoteFloor>,
    /// `ownPage`: a member's withdrawal on its own member page.
    pub own_page: Option<OwnPage>,
    /// `requireEligible`: enforce projection eligibility (deleted/quarantined/rederive/withdrawn) even when
    /// `world_only` and `remote_floor` are unset (remote ownerReach).
    #[serde(default)]
    pub require_eligible: bool,
}

/// A member's own member page and the principal (`member:<id>`) its readers must name.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OwnPage {
    pub slug: String,
    pub reader: String,
    #[serde(default)]
    pub policy: Option<PrivacyPolicy>,
}

/// `readLinkedFactCopies(spec)`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LinkedCopiesQuery {
    pub id: i64,
    pub source_id: String,
    /// `worldOnly`: only `world` copies.
    pub world_only: bool,
    /// `remoteFloor`: only copies whose provenance page passes the floor.
    pub remote_floor: Option<RemoteFloor>,
}

/// `hasHiddenFactCopy(spec)`: the floor always applies.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HiddenCopyQuery {
    pub id: i64,
    pub source_id: String,
    pub remote_floor: RemoteFloor,
}

/// `ownerReachesFact(spec)`. With no `policy` the owner is bound to no member, so its read rule reads no page. With one
/// the owner is bound to the member the policy's `identity` names, and the policy's `identity` and `satisfied_rule_ids`
/// are the spec's `identity` and `satisfied` (the TypeScript member refuses a rendering the policy cannot carry).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OwnerReachQuery {
    pub id: i64,
    pub source_id: String,
    #[serde(default)]
    pub policy: Option<PrivacyPolicy>,
}

/// `readFactWithdrawalClaim`'s spec: the fact a withdrawal admits.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WithdrawalClaimQuery {
    pub id: i64,
    pub source_id: String,
    /// `worldOnly`: only a `world` fact, or a `private` one on `member_page`.
    pub world_only: bool,
    /// `memberPage`: a member's own page (the caller checked it), whose private facts `world_only` admits.
    pub member_page: Option<String>,
    /// `remoteFloor`: the remote provenance floor, as [`RemoteForgetTierQuery::remote_floor`].
    pub remote_floor: Option<RemoteFloor>,
}

/// Whether `floor` hides `row` (`privateProvenanceFilterFragment`): its provenance page fails the
/// page policy for the empty identity, or the fact is owner-only in the floor's form.
pub(crate) fn floor_hides(
    read: &dyn KvRead,
    row: &FactRecord,
    floor: &RemoteFloor,
) -> Result<bool> {
    if fact_owner_only(read, row.id, &row.source_id, floor.owner_only)? {
        return Ok(true);
    }
    let policy = PrivacyPolicy {
        honor_aliases: floor.honor_aliases,
        provenance_only: true,
        owner_only: floor.owner_only,
        labelled_only: floor.labelled_only.clone(),
        folder_coverage: floor.folder_coverage.clone(),
        caller_record: floor.caller_record,
        ..PrivacyPolicy::default()
    };
    // `labelledOnlyFactSql`, ahead of the provenance page the way the floor's text reads it.
    if let Some(labelled) = &policy.labelled_only
        && !fact_labelled(read, row, labelled, policy.caller_record)?
    {
        return Ok(true);
    }
    hidden_by_provenance_page(read, row, &policy, floor.restricted)
}

/// Floor provenance guard plus callerless entity-page guard (`remoteEntityFloorSql('facts', true)`)
/// for remote forget reads (`read_remote_forget_tier` and non-own-page `read_forget_target`).
fn floor_hides_with_entity(
    read: &dyn KvRead,
    row: &FactRecord,
    floor: &RemoteFloor,
) -> Result<bool> {
    if floor_hides(read, row, floor)? {
        return Ok(true);
    }
    let entity_policy = PrivacyPolicy {
        honor_aliases: floor.honor_aliases,
        entity_privacy: true,
        owner_only: floor.owner_only,
        folder_coverage: floor.folder_coverage.clone(),
        caller_record: floor.caller_record,
        ..PrivacyPolicy::default()
    };
    let mut owner_only = crate::facts::privacy::OwnerOnlyCache::default();
    crate::facts::privacy::hidden_by_entity_policy_with(read, row, &entity_policy, &mut owner_only)
}

/// Fact `id` when it belongs to `source_id`.
pub(crate) fn source_fact(
    read: &dyn KvRead,
    id: i64,
    source_id: &str,
) -> Result<Option<FactRecord>> {
    let Ok(id) = u64::try_from(id) else {
        return Ok(None);
    };
    Ok(read_fact(read, id)?.filter(|row| row.source_id == source_id))
}

/// The other active facts of `u`'s source and visibility whose claim has `u`'s fingerprint, by id.
fn active_copies(read: &dyn KvRead, u: &FactRecord, now: i64) -> Result<Vec<FactRecord>> {
    let matcher = WithdrawalMatcher::load(read)?;
    let print = matcher.current(&u.fact);
    let mut out: Vec<FactRecord> = source_rows(read, &u.source_id)?
        .into_iter()
        .filter(|l| {
            l.id != u.id
                && l.visibility == u.visibility
                && l.active(now)
                && matcher.current(&l.fact) == print
        })
        .collect();
    out.sort_by_key(|l| l.id);
    Ok(out)
}

impl Store {
    /// `readSourceWriteRow`: the source's incarnation, archived flag, checkout and the `kind` and `role` config keys
    /// as `config->>key` text; `None` for an unknown id.
    pub fn read_source_write_row(&self, source_id: &str) -> Result<Option<Value>> {
        no_nul("readSourceWriteRow", &[("sourceId", source_id)])?;
        let read = self.read()?;
        Ok(read_source(&*read, source_id)?.map(|s| {
            json!({
                "incarnation": s.incarnation,
                "archived": s.archived,
                "local_path": s.local_path,
                "kind": fm_text(&s.config, "kind"),
                "role": fm_text(&s.config, "role"),
            })
        }))
    }

    /// `readSourceLocalPath`: the source's checkout; `None` for an unknown id or a source with none.
    pub fn read_source_local_path(&self, source_id: &str) -> Result<Option<String>> {
        no_nul("readSourceLocalPath", &[("sourceId", source_id)])?;
        let read = self.read()?;
        Ok(read_source(&*read, source_id)?.and_then(|s| s.local_path))
    }

    /// `readFactEntitySlug`: the entity of fact `id` when it belongs to `source_id`.
    pub fn read_fact_entity_slug(&self, id: i64, source_id: &str) -> Result<Option<String>> {
        no_nul("readFactEntitySlug", &[("sourceId", source_id)])?;
        let Ok(id) = u64::try_from(id) else {
            return Ok(None);
        };
        let read = self.read()?;
        Ok(read_fact(&*read, id)?
            .filter(|row| row.source_id == source_id)
            .and_then(|row| row.entity_slug))
    }

    /// `hasLiveFileBackedPage`: whether a live page of `source_id` among `slugs` has a `source_path`.
    pub fn has_live_file_backed_page(&self, source_id: &str, slugs: &[String]) -> Result<bool> {
        const OP: &str = "hasLiveFileBackedPage";
        no_nul(OP, &[("sourceId", source_id)])?;
        for slug in slugs {
            no_nul(OP, &[("slug", slug)])?;
        }
        let read = self.read()?;
        for slug in slugs {
            if read_page(&*read, source_id, slug)?
                .is_some_and(|p| p.deleted_at_us.is_none() && p.source_path.is_some())
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// `factReadableUnder`: whether fact `id` of `source_id` passes the caller's visibility rule,
    /// `projectionEligibleSql('facts')` (deleted and quarantined provenance pages, a row marked in
    /// `needs_rederive`, the trust floor and flag suppression) and, with
    /// `excludePrivate`, the private-provenance policy.
    pub fn fact_readable_under(&self, q: &FactReadableQuery) -> Result<bool> {
        no_nul("factReadableUnder", &[("sourceId", &q.source_id)])?;
        let trust = TrustPolicy::parse(q.min_trust.as_deref(), q.suppress_flagged)?;
        let Ok(id) = u64::try_from(q.id) else {
            return Ok(false);
        };
        let read = self.read()?;
        let Some(row) = read_fact(&*read, id)? else {
            return Ok(false);
        };
        Ok(row.source_id == q.source_id
            && (q.any_visibility || world_admits(&*read, &q.widen, &row)?)
            && !hidden_by_deleted_page(&*read, &row)?
            && !hidden_by_quarantine(&*read, &row)?
            && !crate::facts::hidden_by_rederive(&*read, &row)?
            && !hidden_by_withdrawal(
                &*read,
                &row,
                &mut crate::trust::withdrawals::LedgerCache::default(),
            )?
            && trust.admits(&*read, "facts", row.id, row.tier())?
            && !hidden_by_policy(
                &*read,
                &row,
                &q.exclude_private,
                &mut OwnerOnlyCache::default(),
            )?)
    }

    /// `readRemoteForgetTier`: the stored tier of fact `fact_id` when it belongs to `source_id` and
    /// is a `world` fact, and with `remote_floor` the floor does not hide it ([`floor_hides`]: its
    /// provenance page passes the page policy for the empty identity and the fact is not owner-only;
    /// the store keeps no folder rule, so that conjunct hides nothing). `None` otherwise.
    pub fn read_remote_forget_tier(&self, q: &RemoteForgetTierQuery) -> Result<Option<String>> {
        no_nul("readRemoteForgetTier", &[("sourceId", &q.source_id)])?;
        let Ok(id) = u64::try_from(q.fact_id) else {
            return Ok(None);
        };
        let read = self.read()?;
        let Some(row) = read_fact(&*read, id)? else {
            return Ok(None);
        };
        if row.source_id != q.source_id
            || row.visibility != "world"
            || hidden_by_deleted_page(&*read, &row)?
            || hidden_by_quarantine(&*read, &row)?
            || crate::facts::hidden_by_rederive(&*read, &row)?
            || hidden_by_withdrawal(
                &*read,
                &row,
                &mut crate::trust::withdrawals::LedgerCache::default(),
            )?
        {
            return Ok(None);
        }
        if let Some(floor) = &q.remote_floor
            && floor_hides_with_entity(&*read, &row, floor)?
        {
            return Ok(None);
        }
        Ok(Some(row.tier().as_str().to_owned()))
    }

    /// `readForgetTarget`: fact `id` of `source_id` as a forget reads it (id, entity_slug,
    /// source_markdown_slug, row_num, expired_at, trust_tier), or `None` when the caller does not
    /// see it. With `own_page`: a `private` fact whose `source_markdown_slug` is that page while the
    /// live page's readers (`page_readers`, [`access_readers`]) name the member. Otherwise a fact of
    /// any visibility, only a `world` one with `world_only`, and with `remote_floor` one whose
    /// provenance page passes the floor as [`Store::read_remote_forget_tier`] judges it.
    pub fn read_forget_target(&self, q: &ForgetTargetQuery) -> Result<Option<Value>> {
        const OP: &str = "readForgetTarget";
        no_nul(OP, &[("sourceId", &q.source_id)])?;
        if let Some(own) = &q.own_page {
            no_nul(OP, &[("ownPage", &own.slug), ("reader", &own.reader)])?;
        }
        let Ok(id) = u64::try_from(q.id) else {
            return Ok(None);
        };
        let read = self.read()?;
        let Some(row) = read_fact(&*read, id)? else {
            return Ok(None);
        };
        if row.source_id != q.source_id {
            return Ok(None);
        }
        let eligible = || -> Result<bool> {
            Ok(!hidden_by_deleted_page(&*read, &row)?
                && !hidden_by_quarantine(&*read, &row)?
                && !crate::facts::hidden_by_rederive(&*read, &row)?
                && !hidden_by_withdrawal(
                    &*read,
                    &row,
                    &mut crate::trust::withdrawals::LedgerCache::default(),
                )?)
        };
        let seen = match &q.own_page {
            Some(own) => {
                let mut owner_only = crate::facts::privacy::OwnerOnlyCache::default();
                let default_policy = PrivacyPolicy {
                    honor_aliases: true,
                    entity_privacy: true,
                    identity: vec![own.reader.clone()],
                    owner_only: OwnerOnlyForm::Fn,
                    ..PrivacyPolicy::default()
                };
                let policy = own.policy.as_ref().unwrap_or(&default_policy);
                let member_page_ok = match read_page(&*read, &q.source_id, &own.slug)? {
                    Some(p)
                        if p.deleted_at_us.is_none()
                            && access_readers(&p.frontmatter)
                                .is_some_and(|readers| readers.contains(&own.reader)) =>
                    {
                        !crate::facts::privacy::page_hidden(&*read, &p, policy)?
                            && crate::facts::privacy::fact_origin_allowed_on_target_opt(
                                &*read,
                                &row,
                                Some(&p),
                                None,
                                policy.owner_only,
                                false,
                                &mut owner_only,
                            )?
                    }
                    _ => false,
                };
                let entity_ok = !crate::facts::privacy::hidden_by_entity_policy_with(
                    &*read,
                    &row,
                    policy,
                    &mut owner_only,
                )?;
                row.visibility == "private"
                    && row.source_markdown_slug.as_deref() == Some(own.slug.as_str())
                    && eligible()?
                    && member_page_ok
                    && entity_ok
            }
            None => {
                (!q.world_only || row.visibility == "world")
                    && (!(q.require_eligible || q.world_only || q.remote_floor.is_some())
                        || eligible()?)
                    && match &q.remote_floor {
                        Some(floor) => !floor_hides_with_entity(&*read, &row, floor)?,
                        None => true,
                    }
            }
        };
        Ok(seen.then(|| {
            json!({
                "id": row.id,
                "entity_slug": row.entity_slug,
                "source_markdown_slug": row.source_markdown_slug,
                "row_num": row.row_num,
                "expired_at": row.expired_at_us.map(iso),
                "trust_tier": row.tier().as_str(),
            })
        }))
    }

    /// `isFactEntityUnbacked`: whether fact `id` of `source_id` names an entity with no `/` and no
    /// live page of that slug in the source (`unbackedEntitySql`); false for an unknown fact.
    pub fn is_fact_entity_unbacked(&self, id: i64, source_id: &str) -> Result<bool> {
        no_nul("isFactEntityUnbacked", &[("sourceId", source_id)])?;
        let read = self.read()?;
        match source_fact(&*read, id, source_id)? {
            Some(row) => unbacked(&*read, &row),
            None => Ok(false),
        }
    }

    /// `readLinkedFactCopies`: the other active facts of fact `id`'s source and visibility whose
    /// claim has its fingerprint and that name another, non-null entity, by id, at most five; only
    /// `world` ones with `world_only`, and with `remote_floor` only ones the floor does not hide.
    pub fn read_linked_fact_copies(&self, q: &LinkedCopiesQuery) -> Result<Vec<Value>> {
        no_nul("readLinkedFactCopies", &[("sourceId", &q.source_id)])?;
        let read = self.read()?;
        let Some(u) = source_fact(&*read, q.id, &q.source_id)? else {
            return Ok(Vec::new());
        };
        let mut withdrawals = crate::trust::withdrawals::LedgerCache::default();
        let mut out = Vec::new();
        for l in active_copies(&*read, &u, self.env.now_micros())? {
            let Some(entity) = l.entity_slug.as_deref() else {
                continue;
            };
            if u.entity_slug.as_deref() == Some(entity)
                || (q.world_only && l.visibility != "world")
                || hidden_by_deleted_page(&*read, &l)?
                || hidden_by_quarantine(&*read, &l)?
                || crate::facts::hidden_by_rederive(&*read, &l)?
                || hidden_by_withdrawal(&*read, &l, &mut withdrawals)?
            {
                continue;
            }
            if let Some(floor) = &q.remote_floor
                && floor_hides_with_entity(&*read, &l, floor)?
            {
                continue;
            }
            out.push(json!({ "id": l.id, "entity_slug": entity }));
            if out.len() == 5 {
                break;
            }
        }
        Ok(out)
    }

    /// `hasHiddenFactCopy`: whether an active copy of fact `id`'s claim (same source, visibility
    /// and fingerprint; any entity when the fact names none or an unbacked one, else the same
    /// entity) is one the remote provenance floor hides.
    pub fn has_hidden_fact_copy(&self, q: &HiddenCopyQuery) -> Result<bool> {
        no_nul("hasHiddenFactCopy", &[("sourceId", &q.source_id)])?;
        let read = self.read()?;
        let Some(u) = source_fact(&*read, q.id, &q.source_id)? else {
            return Ok(false);
        };
        let mut withdrawals = crate::trust::withdrawals::LedgerCache::default();
        let any_entity = u.entity_slug.is_none() || unbacked(&*read, &u)?;
        for l in active_copies(&*read, &u, self.env.now_micros())? {
            let reached = any_entity || (l.entity_slug.is_some() && l.entity_slug == u.entity_slug);
            if reached
                && !hidden_by_withdrawal(&*read, &l, &mut withdrawals)?
                && (hidden_by_deleted_page(&*read, &l)?
                    || hidden_by_quarantine(&*read, &l)?
                    || crate::facts::hidden_by_rederive(&*read, &l)?
                    || floor_hides_with_entity(&*read, &l, &q.remote_floor)?)
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// `ownerReachesFact`: fact `id` of `source_id` sits on no owned memory page and every page record (a deleted one
    /// too) at its `source_markdown_slug` and `entity_slug` passes the owner's read rule. An owner bound to no member
    /// (no `policy`, or a policy whose identity names no valid first `member:` principal, as `lineageReadPage` reads
    /// it) has a read rule of `FALSE`, so any page record at either slug fails it. An owner bound to a member
    /// ([`owner_reads_page`]) reaches a page it reads under GST-2490's owner read rule and the member read rule.
    pub fn owner_reaches_fact(&self, q: &OwnerReachQuery) -> Result<bool> {
        no_nul("ownerReachesFact", &[("sourceId", &q.source_id)])?;
        let read = self.read()?;
        let Some(row) = source_fact(&*read, q.id, &q.source_id)? else {
            return Ok(false);
        };
        if row.on_owned_memory_page() {
            return Ok(false);
        }
        let policy = q.policy.as_ref().filter(|p| owner_member(&p.identity));
        let own_member_slug = policy.and_then(|p| {
            p.identity
                .iter()
                .find_map(|id| id.strip_prefix("member:"))
                .filter(|m| {
                    !m.is_empty()
                        && m.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
                })
                .map(|m| format!("{}{}", crate::facts::MEMBER_PAGE_PREFIX, m))
        });
        let check_page = |page: &crate::pages::PageRecord| -> Result<bool> {
            match policy {
                Some(policy) => owner_reads_page(&*read, page, policy),
                None => Ok(false),
            }
        };
        let check_origin_slug =
            |slug: &str| -> Result<bool> {
                if let Some(page) = read_page(&*read, &q.source_id, slug)?
                    && !check_page(&page)?
                {
                    return Ok(false);
                }
                if slug.starts_with(crate::facts::MEMBER_PAGE_PREFIX)
                    && own_member_slug.as_deref() != Some(slug)
                {
                    return Ok(false);
                }
                let folder_denied = crate::access_rules::folder_rules(&*read, &q.source_id, slug)?
                    .iter()
                    .filter(|r| r.covers_derived)
                    .any(|r| {
                        let key = format!("{}:{}", q.source_id, r.rule_id);
                        !policy.is_some_and(|p| p.satisfied_rule_ids.iter().any(|s| s == &key))
                    });
                Ok(!(folder_denied
                    || crate::access_rules::pending_covers(&*read, &q.source_id, slug)?))
            };
        if let Some(slug) = row.source_markdown_slug.as_deref()
            && !check_origin_slug(slug)?
        {
            return Ok(false);
        }
        if let Some(slug) = row.entity_slug.as_deref() {
            if let Some(page) = read_page(&*read, &q.source_id, slug)?
                && !check_page(&page)?
            {
                return Ok(false);
            }
            if !slug.contains('/') {
                for dir in crate::facts::privacy::NAME_KEY_PAGE_DIRS {
                    let keyed = format!("{dir}/{slug}");
                    if let Some(page) = read_page(&*read, &q.source_id, &keyed)?
                        && !check_page(&page)?
                    {
                        return Ok(false);
                    }
                }
            }
        }
        for prov in crate::facts::privacy::fact_provenance_slugs(&*read, &row)? {
            if !check_origin_slug(&prov)? {
                return Ok(false);
            }
        }
        for page in crate::facts::privacy::fact_derivation_input_page_opts(&*read, row.id)? {
            match page {
                None => return Ok(false),
                Some(page) if !check_page(&page)? => return Ok(false),
                Some(_) => {}
            }
        }
        Ok(true)
    }

    /// `readFactWithdrawalClaim`: fact `id` of `source_id`'s visibility, text, fingerprint,
    /// ledger subject (`factWithdrawalSubjectSql`: its owned memory page's slug, `*` for no or an
    /// unbacked entity, else the entity) and whether it expired; none for an extraction outcome
    /// marker, for a fact `world_only` refuses (neither `world` nor `private` on `member_page`),
    /// or with `remote_floor` for one the floor hides.
    pub fn read_fact_withdrawal_claim(&self, q: &WithdrawalClaimQuery) -> Result<Option<Value>> {
        const OP: &str = "readFactWithdrawalClaim";
        no_nul(OP, &[("sourceId", &q.source_id)])?;
        if let Some(page) = &q.member_page {
            no_nul(OP, &[("memberPage", page)])?;
        }
        let read = self.read()?;
        let Some(row) = source_fact(&*read, q.id, &q.source_id)? else {
            return Ok(None);
        };
        let admitted = !q.world_only
            || row.visibility == "world"
            || (row.visibility == "private"
                && q.member_page.is_some()
                && row.source_markdown_slug == q.member_page);
        if outcome_marker(&row) || !admitted {
            return Ok(None);
        }
        if let Some(floor) = &q.remote_floor
            && floor_hides(&*read, &row, floor)?
        {
            return Ok(None);
        }
        let subject = if row.on_owned_memory_page() {
            row.source_markdown_slug.clone().unwrap_or_default()
        } else if unbacked(&*read, &row)? {
            "*".to_string()
        } else {
            row.entity_slug.clone().unwrap_or_else(|| "*".to_string())
        };
        Ok(Some(json!({
            "visibility": row.visibility,
            "fact": row.fact,
            "fact_hash": WithdrawalMatcher::load(&*read)?.current(&row.fact),
            "subject": subject,
            "expired": row.expired_at_us.is_some(),
        })))
    }
}

/// `lineageReadPage`: the first `member:` principal of the identity names the owner's member, and its id passes
/// `ACCESS_ID_RE`; any other identity leaves the owner read rule `FALSE`.
fn owner_member(identity: &[String]) -> bool {
    identity
        .iter()
        .find_map(|p| p.strip_prefix("member:"))
        .is_some_and(access_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn floor(value: Value) -> RemoteFloor {
        let mut base = json!({ "honorAliases": true, "restricted": true, "ownerOnly": "off" });
        base.as_object_mut()
            .unwrap()
            .extend(value.as_object().unwrap().clone());
        serde_json::from_value(base).unwrap()
    }

    fn fixture() -> crate::Store {
        let store = crate::test_support::store();
        let put = |slug: &str, frontmatter: Value| {
            let input: crate::pages::PageInput = serde_json::from_value(json!({
                "type": "note", "title": slug, "compiled_truth": "body", "timeline": "", "frontmatter": frontmatter,
            }))
            .unwrap();
            store.put_page(slug, &input, &Default::default()).unwrap();
        };
        put("open/plain", json!({}));
        put("pend/plain", json!({}));
        put(
            "named/carol",
            json!({ "readable_by": ["member:carol-example"] }),
        );
        put(
            "memory/members/carol-example",
            json!({ "readable_by": ["member:carol-example"] }),
        );
        store
    }

    fn on(slug: &str) -> FactRecord {
        FactRecord {
            source_id: "default".into(),
            source_markdown_slug: Some(slug.into()),
            ..Default::default()
        }
    }

    fn hides(store: &crate::Store, floor: &RemoteFloor, slug: &str) -> bool {
        let read = store.read().unwrap();
        floor_hides(&*read, &on(slug), floor).unwrap()
    }

    /// A caller whose record holds a pending prefix never reads a fact whose provenance page is under it, in that source only; the
    /// plain floor (no prefix) reads it.
    #[test]
    fn a_pending_prefix_hides_a_fact_under_it_in_its_source_only() {
        let store = fixture();
        let plain = floor(json!({}));
        assert!(!hides(&store, &plain, "pend/plain"));
        let covered = floor(
            json!({ "callerRecord": true, "folderCoverage": [{ "source_id": "default", "prefix": "pend/" }] }),
        );
        assert!(hides(&store, &covered, "pend/plain"));
        assert!(!hides(&store, &covered, "open/plain"));
        let other = floor(
            json!({ "callerRecord": true, "folderCoverage": [{ "source_id": "team", "prefix": "pend/" }] }),
        );
        assert!(!hides(&store, &other, "pend/plain"));
    }

    /// A labelled-only caller reads a fact only on a provenance page it is labelled on: its own member page while that page names
    /// it (never through the plain floor, which judges the page with no identity: the page names readers), and with lineage on a
    /// page the labelled terms pass. Never an open page.
    #[test]
    fn a_labelled_only_floor_reads_a_fact_only_where_the_caller_is_labelled() {
        let store = fixture();
        let labelled = |lineage: bool| {
            floor(json!({
                "callerRecord": true,
                "labelledOnly": { "identity": ["member:carol-example", "carol-example"], "lineage": lineage, "member": "carol-example" },
            }))
        };
        for lineage in [false, true] {
            let f = labelled(lineage);
            assert!(
                hides(&store, &f, "open/plain"),
                "an open page is labelled by nobody"
            );
            assert!(hides(&store, &f, "nowhere/page"));
            // The plain floor judges the provenance page with no identity, and these pages name readers.
            assert!(hides(&store, &f, "memory/members/carol-example"));
            assert!(hides(&store, &f, "named/carol"));
        }
        let mut no_floor_labels = labelled(true);
        no_floor_labels.labelled_only = None;
        assert!(
            !hides(&store, &no_floor_labels, "open/plain"),
            "without the terms the plain floor reads an open page"
        );
    }

    /// The world-only fact check (`factReadableUnder`) admits a private fact only on the caller's own member page while that page
    /// names it, never one on another member's page or an open page, and a world fact whatever the widening.
    #[test]
    fn a_widened_world_rule_admits_a_private_fact_on_the_callers_own_member_page_only() {
        let store = fixture();
        let widen: Option<VisibilityWidening> = Some(
            serde_json::from_value(json!({
                "member": "carol-example",
                "memberPagePolicy": { "honorAliases": true, "entityPrivacy": true, "ownerOnly": "off", "identity": ["member:carol-example", "carol-example"] },
            }))
            .unwrap(),
        );
        let private = |slug: &str| FactRecord {
            visibility: "private".into(),
            ..on(slug)
        };
        let read = store.read().unwrap();
        let admits = |widen: &Option<VisibilityWidening>, row: &FactRecord| {
            world_admits(&*read, widen, row).unwrap()
        };
        assert!(admits(&widen, &private("memory/members/carol-example")));
        assert!(
            !admits(&widen, &private("memory/members/dana-example")),
            "another member's page"
        );
        assert!(!admits(&widen, &private("open/plain")), "an open page");
        assert!(admits(
            &widen,
            &FactRecord {
                visibility: "world".into(),
                ..on("open/plain")
            }
        ));
        assert!(
            !admits(&None, &private("memory/members/carol-example")),
            "no widening: world only"
        );
    }
}
