//! The private-provenance policy of a fact read: `privateProvenanceFilterUnderPolicy('facts')`
//! (src/core/search/private-visibility.ts), which PGLite adds to a read that passes
//! `excludePrivate`. rust/docs/store/facts.md names the file and line of every rule below.
//!
//! The policy is the one PGLite renders with no caller record (the empty identity, no folder
//! rule satisfied, no lineage read), or for a record of only a reader identity and a
//! private-readable grant: the entity gate then judges by both, and the provenance page by the
//! identity on the caller's own member page only (`member_page`). The TypeScript member refuses
//! any other caller before it reads. Two process settings change that rendering, and the member passes both:
//! `honor_aliases` (`visibility.honor_aliases`) and `entity_privacy` (false when an operator
//! relaxed remote privacy, which drops the privacy part of the entity-page gate only).
//!
//! A page read (getRecentSalience, getSalienceScores, findAnomalies) applies the page policy
//! `privatePagesFilterForCaller(p)` with the same rendering: `page_hidden` below, where
//! `entity_privacy` says whether the privacy part applies (it does unless an operator relaxed it).
//!
//! Every rendering ends with the owner-only test (owner_only.rs), in the form the member read off
//! the text (`owner_only`): the member-access part of each page the policy judges (the page of a
//! page read, a fact's provenance, entity and holding pages) and the fact itself.
//!
//! Folder rules and pending prefixes come from `access_rules.rs`. A page counts as stamped
//! (`folder_rule_ids IS NOT NULL`) when its source holds access state and a rule covers its slug,
//! judged against the rules as they are now. A page read's policy can carry the rule ids the
//! caller satisfies (`satisfied_rule_ids`) and the pending prefixes its record holds
//! (`folder_coverage`), which the member sends only for the caller's own identity
//! ([`FolderAccess`]): a stamped page passes the member-access part when the caller satisfies
//! every rule over it and no prefix in the record covers its slug. With none of them, a stamped
//! page fails the member-access part and a page under a pending prefix fails the full form. The
//! store checks the live pending prefixes as well, so it hides at least what PGLite hides. The
//! provenance test (`derived`) counts only rules that cover derived pages
//! (`gbrain_access_lineage_rules`).
//! The row-level-security part (`gbrain_access_state_unreadable()`) is always false. Slug aliases and rename history come from `aliases.rs`
//! ([`read_slug_alias`], [`renamed_to`]), so an origin a rename moved is followed as PGLite
//! follows it, for the fact rules and for `page_hidden` alike.
//!
//! The owner-only rule is the one part of the member-access test the store can answer for a page: a page of an
//! owner-only source, and a concept or question synthesized from one, is hidden (`OwnerOnlyForm::Fn`), or every page
//! is while the brain holds an owner-only source or has held owner-only data (`OwnerOnlyForm::Closed`). `owner_only_marks` (`owner_only_marks.rs`) keeps a
//! page hidden after its owner-only input is deleted for good, as SQL's delete trigger does. A fact read applies the rule
//! to the provenance page, the entity and holding pages, and the fact row itself (`ownerOnlyFactSql`: a fact of an
//! owner-only source, marked, or derived from an owner-only row through `derivation_inputs`, `owner_only.rs`).
//!
//! The owner-only sources are read once per read, on the first page or fact it judges ([`OwnerOnlyCache`]): the page
//! reads (`searchVector`, the link, alias, salience and page-read members) and the fact reads (`hidden_by_policy`,
//! [`hidden_by_private_provenance_with`]) each keep one, so a read of many pages or facts does not scan the sources
//! for each.

use super::FactRecord;
use crate::Result;
use crate::access_flag::RESTRICTIONS_PRESENT_KEY;
use crate::access_policy::{kept_rules, retired_rules};
use crate::access_rules::{
    AccessRuleRecord, folder_rules, pending_covers, rule_covers, stamped, valid_prefix,
};
use crate::aliases::{read_slug_alias, renamed_to};
use crate::keys;
use crate::kv::KvRead;
use crate::links::out_links;
use crate::owner_only::{OwnerOnlyForm, OwnerOnlySources};
use crate::pages::{PageRecord, read_page, read_page_by_id};
use crate::timeline_queries::jsonb_field_text;
use serde::Deserialize;
use serde_json::{Map, Value};

/// The policy settings the TypeScript member read from the rendered SQL.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PrivacyPolicy {
    /// `honorAliases()`: a page with no `visibility` and a private `access` or
    /// `confidentiality` value is private.
    pub honor_aliases: bool,
    /// `privacyForCaller`: the entity and holding pages are judged by the privacy part too.
    pub entity_privacy: bool,
    /// The caller's reader identity (`member:<id>` and `group:<g>` principals) that the page
    /// policy judges a page's readers by (`readersAllowedSql`). Empty for the no-caller rendering.
    /// The fact policy judges the entity and holding pages by it, and the provenance page only
    /// when that page is `member_page`.
    #[serde(default)]
    pub identity: Vec<String>,
    /// The fact policy's member-page case (`privateProvenanceFilterUnderPolicy`): the caller's own
    /// member page (`memory/members/<member>`), the one provenance page judged by `identity`;
    /// every other provenance page keeps the empty identity. None for a page read, for the
    /// no-caller rendering and for `privateFactFilterForCaller`, which has no such case.
    #[serde(default)]
    pub member_page: Option<String>,
    /// The caller's private-readable grant (`orPrivateReadableSource`): a page of one of these
    /// sources that is not a pinned question passes the privacy part.
    #[serde(default)]
    pub private_readable_sources: Vec<String>,
    /// `remoteProvenanceFloorSql('facts')`, the remote floor: only the provenance page is judged
    /// (`privateProvenanceFilterFragment`), with no entity or holding-page gate.
    #[serde(default)]
    pub provenance_only: bool,
    /// The owner-only test the rendered policy ends with (`ownerOnlyAllowedSql`,
    /// `ownerOnlyFactAllowedSql`): its form, read off the text by the TypeScript member. Absent
    /// takes `closed`, which hides the most.
    #[serde(default)]
    pub owner_only: OwnerOnlyForm,
    /// The caller renders the short member-access form (`CallerAccess.restricted` false:
    /// `page_readers IS NULL AND folder_rule_ids IS NULL`), so a page that names readers fails
    /// whatever the identity. The store's own flag (`access.restrictions_present`) decides the
    /// rest: unset, nothing else applies, as the short form says; set (the caller's flag read was
    /// stale), the full form's origin walk applies too. See [`readers_allowed`]. The remote floor
    /// (`provenance_only`) is the exception: it judges the short form alone, as the SQL does.
    #[serde(default)]
    pub open: bool,
    /// The folder rules the caller satisfies (`CallerAccess.satisfiedRuleIds`, `source:rule_id`).
    /// A page whose stamped rules are all in it passes the folder test (`folderRulesAllowedSql`),
    /// judged for `identity` only, as `satisfiedFor` does. Empty for the no-caller rendering.
    #[serde(default)]
    pub satisfied_rule_ids: Vec<String>,
    /// The prefixes the caller's record reads as nobody (`CallerAccess.folderCoverage`,
    /// `coverageSql`): a page under one is hidden, as a page under a pending prefix the store
    /// holds is. An entry with an invalid source id or prefix hides every page.
    #[serde(default)]
    pub folder_coverage: Vec<FolderCoverage>,
    /// The policy is a caller record's rendering (`coverageSql` inside a record): the record's
    /// `folder_coverage` is the whole pending test, so a prefix the store holds pending but the
    /// record does not name hides nothing. Unset, the store's pending prefixes are read live, as
    /// the no-caller rendering reads them.
    #[serde(default)]
    pub caller_record: bool,
    /// The owner read rule (`ownerReadPolicyFragment`, the opt-in off): a derived page's origins are
    /// judged by `identity` (`gbrain_access_origin_hidden_for`: an origin that names readers closes
    /// the page only when none of them is a principal of `identity`, and a stamped rule the caller
    /// does not satisfy or a pending prefix closes it as for any caller) instead of by any reader
    /// list (`gbrain_access_origin_restricted`).
    #[serde(default)]
    pub owner_read: bool,
    /// The fact policy of a local owner reading with privacy off (`hidePrivate` false): its text
    /// judges the provenance page by the member-access part only, with no privacy part. Only the
    /// TypeScript member's exact owner-record match sets it; every other policy judges the
    /// provenance page by the privacy part too.
    #[serde(default)]
    pub provenance_privacy_off: bool,
    /// The owner lineage read's fact policy (`privateProvenanceFilterUnderPolicy` with a lineage page, GST-2490,
    /// the owner's opt-in off and no audience): a provenance page that is neither `member_page` nor another
    /// member page (`memory/members/`) is judged by `identity` under the owner read rule (`lineageAccessSql`,
    /// the origin test of `gbrain_access_origin_hidden_for`); the member pages are judged as without it, by
    /// the ordinary origin test. Only the TypeScript member's owner lineage record match sets it, with
    /// `owner_read` for the entity and holding pages.
    #[serde(default)]
    pub owner_lineage: bool,
    /// The labelled-only conjunct (`labelledOnlySql`, GBRA-108 design 1): the page names one of the identities
    /// (`page_readers && identity`) or has a folder rule in `satisfied_rule_ids` (`folder_rule_ids && satisfied`),
    /// ANDed with the rest of the policy, so it only narrows. A stored write's writer carries it with no lineage (a write
    /// never reads through it); a remote read carries it with `lineage` when `access.members_read_lineage` is on. Judged
    /// by the page policies ([`page_hidden`]), by the version judgment ([`live_labelled`]) and by the fact gate
    /// ([`hidden_by_private_provenance`], the caller's own member page); the entity and holding pages of a fact are
    /// judged without it, as `privateEntityFilterForCaller` does.
    #[serde(default)]
    pub labelled_only: Option<Box<LabelledOnly>>,
    /// A member's fact read with `access.members_read_lineage` on (row 32e-b-4): how the provenance page is judged, whatever
    /// `owner_read` says for the entity gate. `Some(true)` is `privateProvenanceFilterUnderPolicy`'s lineage case: the caller's
    /// own member page (`member_page`) by `identity` and the plain origin rule, any other `memory/members/` page by the empty
    /// identity, and every other page by the member's lineage (`lineageAccessSql`, judged as an origin) and the privacy part.
    /// `Some(false)` is `privateFactFilterForCaller`, whose provenance part is the plain no-caller fragment: lineage changes
    /// only the labelled-only conjunct and the entity gate. None keeps the earlier rule: `identity` only on `member_page`, and
    /// the policy's own `owner_read`.
    #[serde(default)]
    pub provenance_lineage: Option<bool>,
    /// GBRA-231 (shared agents): an audience of several identities, one entry per member (`CallerAccess.audienceIdentities`,
    /// each already validated or emptied by the TypeScript member). A page passes the page policy only when its readers meet
    /// EVERY entry (`accessAllowedForAllSql`: one `readersAllowedSql` conjunct per identity), with the folder rules in
    /// `satisfied_rule_ids` and the same origin and owner-only tests, so an audience never reads what any one of its members may
    /// not. An empty entry meets no readers, as the SQL's empty identity does. Judged by the page policy ([`page_hidden`]) and
    /// so by the entity and holding pages of a fact; the provenance page is judged by the empty identity, whatever the audience
    /// ([`provenance_judge`]), as `privateProvenanceFilterUnderPolicy` does for it. Empty: no audience, the single `identity` decides.
    #[serde(default)]
    pub audience: Vec<Vec<String>>,
}

impl PrivacyPolicy {
    /// Write-side world classification must not inherit caller or owner privileges.
    pub(crate) fn caller_independent_world(&self) -> bool {
        self.entity_privacy
            && !self.provenance_only
            && self.identity.is_empty()
            && self.member_page.is_none()
            && self.private_readable_sources.is_empty()
            && self.satisfied_rule_ids.is_empty()
            && self.folder_coverage.is_empty()
            && !self.caller_record
            && !self.open
            && !self.owner_read
            && !self.provenance_privacy_off
            && !self.owner_lineage
            && self.labelled_only.is_none()
            && self.provenance_lineage.is_none()
            && self.audience.is_empty()
            && self.owner_only != OwnerOnlyForm::Off
    }
}

/// The terms of [`PrivacyPolicy::labelled_only`]: every principal a labelled-only writer may be named by, and the folder
/// rules it satisfies (each already validated by the TypeScript member, as `labelledOnlySql` does; an invalid set is empty).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LabelledOnly {
    #[serde(default)]
    pub identity: Vec<String>,
    #[serde(default)]
    pub satisfied_rule_ids: Vec<String>,
    /// `access.members_read_lineage` is on for this read (`labelledOnlySql` with `lineage`): a derived page with no label
    /// of its own also passes when it has an origin and every origin names the caller ([`labelled_origin_for`]).
    #[serde(default)]
    pub lineage: bool,
    /// The fact gate's own-page case (`labelledOnlyFactSql`): the caller's member id. A fact passes only on
    /// `memory/members/<member>` while that page names `member:<member>`. None reads as `FALSE`: no fact passes.
    #[serde(default)]
    pub member: Option<String>,
}

/// One entry of [`PrivacyPolicy::folder_coverage`]: `''` covers the whole source.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FolderCoverage {
    pub source_id: String,
    pub prefix: String,
}

/// The caller's folder access for one judged identity: the rules it satisfies and the prefixes
/// its record reads as nobody.
#[derive(Clone, Copy, Default)]
struct FolderAccess<'a> {
    satisfied: &'a [String],
    coverage: &'a [FolderCoverage],
    /// [`PrivacyPolicy::caller_record`]: `coverage` replaces the live pending prefixes.
    record: bool,
}

impl FolderAccess<'_> {
    /// `folderRulesAllowedSql`'s rule test: every rule in `rules` is satisfied.
    fn satisfies_all<'r>(&self, mut rules: impl Iterator<Item = &'r AccessRuleRecord>) -> bool {
        rules.all(|r| {
            self.satisfied
                .iter()
                .any(|id| id.split_once(':') == Some((r.source_id.as_str(), r.rule_id.as_str())))
        })
    }

    /// `coverageSql` over the record's prefixes: a page under one, or any page when an entry is
    /// not valid, reads as nobody.
    fn covers(&self, page: &PageRecord) -> bool {
        self.covers_slug(&page.source_id, &page.slug)
    }

    fn covers_slug(&self, source_id: &str, slug: &str) -> bool {
        self.coverage.iter().any(|c| {
            !crate::sources::valid_source_id(&c.source_id)
                || (!c.prefix.is_empty() && !valid_prefix(&c.prefix))
                || (c.source_id == source_id
                    && (c.prefix.is_empty() || rule_covers(slug, &c.prefix)))
        })
    }
}

/// The owner-only sources of one read, found on the first page the read judges and kept for the rest (a read that
/// judges no page, or runs with no policy, never looks at the sources).
#[derive(Default)]
pub(crate) struct OwnerOnlyCache(Option<OwnerOnlySources>);

impl OwnerOnlyCache {
    /// The owner-only sources of this read, read from `read` on the first call only.
    pub(crate) fn sources(&mut self, read: &dyn KvRead) -> Result<&OwnerOnlySources> {
        let sources = match self.0.take() {
            Some(sources) => sources,
            None => OwnerOnlySources::read(read)?,
        };
        Ok(self.0.insert(sources))
    }

    /// [`page_hidden_with`] with the sources of this read.
    pub(crate) fn page_hidden(
        &mut self,
        read: &dyn KvRead,
        page: &PageRecord,
        policy: &PrivacyPolicy,
    ) -> Result<bool> {
        let sources = self.sources(read)?;
        page_hidden_with(read, page, policy, sources)
    }
}

/// `PRIVACY_ALIASES`: the keys a page may carry instead of `visibility`, with their private values.
const PRIVACY_ALIASES: [(&str, &[&str]); 2] = [
    ("access", &["private", "restricted", "confidential"]),
    (
        "confidentiality",
        &["confidential", "secret", "private", "restricted"],
    ),
];

/// `edgeTrimSql`: the ASCII blanks, plus the Unicode spaces a UTF-8 database adds.
pub(crate) const EDGE_SPACE: &[char] = &[
    ' ', '\t', '\n', '\u{0B}', '\u{0C}', '\r', '\u{A0}', '\u{1680}', '\u{2000}', '\u{2001}',
    '\u{2002}', '\u{2003}', '\u{2004}', '\u{2005}', '\u{2006}', '\u{2007}', '\u{2008}', '\u{2009}',
    '\u{200A}', '\u{2028}', '\u{2029}', '\u{202F}', '\u{205F}', '\u{3000}', '\u{FEFF}',
];

/// Whether the policy hides `row`: the fact is owner-only, its provenance page
/// (`source_markdown_slug`) fails the page policy, or its entity page or holding page fails the
/// entity gate. A soft-deleted page still counts, as its row stays in `pages`. It reads the
/// owner-only sources for this one row; a read over many rows uses
/// [`hidden_by_private_provenance_with`].
#[cfg(test)]
pub(crate) fn hidden_by_private_provenance(
    read: &dyn KvRead,
    row: &FactRecord,
    policy: &PrivacyPolicy,
) -> Result<bool> {
    hidden_by_private_provenance_with(read, row, policy, &mut OwnerOnlyCache::default())
}

/// [`hidden_by_private_provenance`] with the owner-only sources of the whole read (`owner_only`),
/// so a read over many rows reads them once.
pub(crate) fn hidden_by_private_provenance_with(
    read: &dyn KvRead,
    row: &FactRecord,
    policy: &PrivacyPolicy,
    owner_only: &mut OwnerOnlyCache,
) -> Result<bool> {
    let owner_only = owner_only.sources(read)?;
    // `ownerOnlyFactSql(facts, form)` for a caller that is not the owner: a fact of an owner-only
    // source, marked, or derived from an owner-only row (`Fn`), or any fact while the brain holds an
    // owner-only source (`Closed`).
    if owner_only.fact_hidden(read, policy.owner_only, row.id, &row.source_id)? {
        return Ok(true);
    }
    // `labelledOnlyFactSql`: a labelled-only caller reads a fact only on its own member page, and with lineage on also on a
    // provenance page that names it.
    if let Some(labelled) = &policy.labelled_only
        && !fact_labelled(read, row, labelled, policy.caller_record)?
    {
        return Ok(true);
    }
    // The remote floor (`provenance_only`) of a caller that renders the short member-access form
    // (`open`) has no origin test, whatever the store's restriction flag says, as the forget floor.
    let restricted = !(policy.provenance_only && policy.open);
    if hidden_by_provenance_page_with(read, row, policy, restricted, owner_only)? {
        return Ok(true);
    }
    if policy.provenance_only {
        return Ok(false);
    }
    hidden_by_entity_policy_sources(read, row, policy, owner_only)
}

/// `privateEntityFilterForCaller(f, true)`: whether `row`'s entity page, holding page, bare name-key
/// page under `NAME_KEY_PAGE_DIRS`, or held-fact entity folder/pending rule hides `row` under `policy`.
pub(crate) fn hidden_by_entity_policy_with(
    read: &dyn KvRead,
    row: &FactRecord,
    policy: &PrivacyPolicy,
    owner_only: &mut OwnerOnlyCache,
) -> Result<bool> {
    let oo = owner_only.sources(read)?;
    hidden_by_entity_policy_sources(read, row, policy, oo)
}

fn hidden_by_entity_policy_sources(
    read: &dyn KvRead,
    row: &FactRecord,
    policy: &PrivacyPolicy,
    owner_only: &OwnerOnlySources,
) -> Result<bool> {
    let held = match (&row.entity_slug, &row.source_markdown_slug) {
        (Some(_), Some(slug)) if holding_slug(slug) => Some(slug),
        _ => None,
    };
    for slug in [row.entity_slug.as_ref(), held].into_iter().flatten() {
        let Some(page) = read_page(read, &row.source_id, slug)? else {
            continue;
        };
        if page_hidden_parts(read, &page, policy, owner_only, None)? {
            return Ok(true);
        }
    }
    // GBRA-574: a bare name key reads as the page later written at `<dir>/<key>`, so that page's
    // privacy covers the fact too (`privateEntityFilterForCaller`'s `keyed`).
    if let Some(entity) = row.entity_slug.as_deref()
        && !entity.contains('/')
    {
        for dir in NAME_KEY_PAGE_DIRS {
            let Some(page) = read_page(read, &row.source_id, &format!("{dir}/{entity}"))? else {
                continue;
            };
            if page_hidden_parts(read, &page, policy, owner_only, None)? {
                return Ok(true);
            }
        }
    }
    // `sharedHeldRuledSql`: a held fact is hidden when its entity sits under a folder rule (live,
    // whatever the access state) the caller does not satisfy, or under a pending prefix.
    held_entity_access_denied(read, row, &policy.satisfied_rule_ids)
}

/// `sharedHeldRuledSql` / `heldEntityRuledSql`: true when `row` sits on a holding page and its
/// `entity_slug` is covered by a folder rule not in `satisfied` or by a pending prefix.
pub(crate) fn held_entity_access_denied(
    read: &dyn KvRead,
    row: &FactRecord,
    satisfied: &[String],
) -> Result<bool> {
    match (&row.entity_slug, &row.source_markdown_slug) {
        (Some(entity), Some(slug)) if holding_slug(slug) => {
            let unsatisfied = folder_rules(read, &row.source_id, entity)?.iter().any(|r| {
                let id = format!("{}:{}", r.source_id, r.rule_id);
                !satisfied.contains(&id)
            });
            Ok(unsatisfied || pending_covers(read, &row.source_id, entity)?)
        }
        _ => Ok(false),
    }
}

/// `readMemberPageWithdrawal` off-page provenance guard: mirrors SQL `factProvenancePagesAllowedSql`
/// + `factProvenanceOriginRuledSql` + `memberEntityAllowedSql` + owner-only fact check.
pub(crate) fn hidden_for_member_withdrawal(
    read: &dyn KvRead,
    row: &FactRecord,
    member_page: &str,
    owner: bool,
    deny_other_pages: bool,
    policy: &PrivacyPolicy,
    owner_only: &mut OwnerOnlyCache,
) -> Result<bool> {
    let oo = owner_only.sources(read)?;
    if !owner && oo.fact_hidden(read, policy.owner_only, row.id, &row.source_id)? {
        return Ok(true);
    }
    let page_hides = |page: &PageRecord| -> Result<bool> {
        if deny_other_pages {
            return Ok(true);
        }
        page_hidden_parts(read, page, policy, oo, None)
    };
    let is_other_member =
        |slug: &str| slug.starts_with(super::MEMBER_PAGE_PREFIX) && slug != member_page;
    let missing_slug_ruled = |slug: &str| -> Result<bool> {
        if folder_rules(read, &row.source_id, slug)?
            .iter()
            .filter(|r| r.covers_derived)
            .any(|r| {
                !policy
                    .satisfied_rule_ids
                    .contains(&format!("{}:{}", row.source_id, r.rule_id))
            })
        {
            return Ok(true);
        }
        pending_covers(read, &row.source_id, slug)
    };
    if let Some(slug) = row.source_markdown_slug.as_deref() {
        if is_other_member(slug) {
            return Ok(true);
        }
        if let Some(page) = read_page(read, &row.source_id, slug)? {
            if page_hides(&page)? {
                return Ok(true);
            }
        } else if missing_slug_ruled(slug)? {
            return Ok(true);
        }
    }
    for prov in fact_provenance_slugs(read, row)? {
        if row.source_markdown_slug.as_deref() != Some(prov.as_str()) {
            if is_other_member(&prov) {
                return Ok(true);
            }
            if let Some(page) = read_page(read, &row.source_id, &prov)? {
                if page_hides(&page)? {
                    return Ok(true);
                }
            } else if missing_slug_ruled(&prov)? {
                return Ok(true);
            }
        }
    }
    for page in fact_derivation_input_pages(read, row.id)? {
        if page_hides(&page)? {
            return Ok(true);
        }
    }
    if deny_other_pages {
        if let Some(entity) = row.entity_slug.as_deref() {
            if read_page(read, &row.source_id, entity)?.is_some() {
                return Ok(true);
            }
            if !entity.contains('/') {
                for dir in NAME_KEY_PAGE_DIRS {
                    if read_page(read, &row.source_id, &format!("{dir}/{entity}"))?.is_some() {
                        return Ok(true);
                    }
                }
            }
        }
        return held_entity_access_denied(read, row, &policy.satisfied_rule_ids);
    }
    hidden_by_entity_policy_sources(read, row, policy, oo)
}

/// `NAME_KEY_PAGE_DIRS` (src/core/entities/basename-dirs.ts): the directories whose page at
/// `<dir>/<key>` covers a bare name key's facts for privacy.
pub(crate) const NAME_KEY_PAGE_DIRS: [&str; 13] = [
    "people",
    "companies",
    "hosts",
    "projects",
    "concepts",
    "funds",
    "orgs",
    "organizations",
    "deals",
    "teams",
    "products",
    "services",
    "vendors",
];

/// Whether the row's provenance page (`source_markdown_slug`) fails the page policy: the
/// provenance half of the policy above, and by itself `privateProvenanceFilterFragment` (the
/// remote provenance floor, `remoteProvenanceFloorSql`, for a caller that is not labelled-only),
/// which judges no entity or holding page. A missing page hides nothing. `restricted` is the
/// caller record's flag: false (a brain that holds no member-access restrictions) renders the
/// member-access part as `page_readers IS NULL AND folder_rule_ids IS NULL`, with no origin test.
/// Both forms end with the page owner-only test in the policy's form.
pub(crate) fn hidden_by_provenance_page(
    read: &dyn KvRead,
    row: &FactRecord,
    policy: &PrivacyPolicy,
    restricted: bool,
) -> Result<bool> {
    hidden_by_provenance_page_with(
        read,
        row,
        policy,
        restricted,
        &OwnerOnlySources::read(read)?,
    )
}

const PAGE_EXTRACTION_SOURCES: [&str; 6] = [
    "mcp:put_page",
    "sync:import",
    "file_upload",
    "code_import",
    "hook:writeback",
    "mcp:extract_facts",
];

/// Mirrors `factProvenanceSlugSql` (src/core/facts/provenance-slug-sql.ts): the origin page slug a
/// fact records in `source_session` (`put_page:<slug>` / `sync:<slug>`) or, for page-extraction
/// lanes, the leading whitespace-trimmed space token of `context`, with any trailing `.md` removed.
pub(crate) fn fact_provenance_slug(row: &FactRecord) -> Option<String> {
    let raw = row
        .source_session
        .as_deref()
        .and_then(|s| {
            s.strip_prefix("put_page:")
                .or_else(|| s.strip_prefix("sync:"))
        })
        .or_else(|| {
            if !PAGE_EXTRACTION_SOURCES.contains(&row.source.as_str()) {
                return None;
            }
            let trimmed = row.context.as_deref().unwrap_or("").trim_matches(' ');
            let first = trimmed.split(' ').next().unwrap_or("");
            if first.is_empty() { None } else { Some(first) }
        })?;
    let stripped = raw.strip_suffix(".md").unwrap_or(raw);
    if stripped.is_empty() {
        None
    } else {
        Some(stripped.to_string())
    }
}

/// Extraction provenance slug plus any renamed/aliased targets in `slug_aliases` / `slug_rename_history`.
pub(crate) fn fact_provenance_slugs(read: &dyn KvRead, row: &FactRecord) -> Result<Vec<String>> {
    match fact_provenance_slug(row) {
        Some(prov) => origin_slugs(read, &row.source_id, &prov),
        None => Ok(Vec::new()),
    }
}

/// `factPageReasons` renamed-origin check: true when any renamed/aliased target reachable from
/// `fact_provenance_slug` via `slug_aliases` or `slug_rename_history` is a member page, missing
/// (fail closed), or resolves to a derivation-private, soft-deleted, or quarantined page.
pub(crate) fn renamed_origin_keeps_private(read: &dyn KvRead, row: &FactRecord) -> Result<bool> {
    for slug in fact_provenance_slugs(read, row)?.into_iter().skip(1) {
        if slug.starts_with(super::MEMBER_PAGE_PREFIX) {
            return Ok(true);
        }
        match read_page(read, &row.source_id, &slug)? {
            None => return Ok(true),
            Some(page)
                if page.deleted_at_us.is_some()
                    || page.frontmatter.contains_key(super::QUARANTINE_KEY)
                    || super::repair::derivation_private(read, &page, false)? =>
            {
                return Ok(true);
            }
            Some(_) => {}
        }
    }
    Ok(false)
}

/// `factPageReasons` derivation_inputs check: true when any recorded `pages` derivation input of
/// `fact_id` resolves to a soft-deleted, member, quarantined, or derivation-private page.
/// Resolves both numeric page IDs and `source_id:slug` edges.
pub(crate) fn derivation_inputs_keep_private(read: &dyn KvRead, fact_id: u64) -> Result<bool> {
    for page in fact_derivation_input_pages(read, fact_id)? {
        if page.deleted_at_us.is_some()
            || page.slug.starts_with(super::MEMBER_PAGE_PREFIX)
            || page.frontmatter.contains_key(super::QUARANTINE_KEY)
            || super::repair::derivation_private(read, &page, false)?
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Resolves every live or soft-deleted `pages` row referenced by `derivation_inputs` for
/// `fact_id`, supporting both numeric page IDs and `source_id:slug` keys.
pub(crate) fn fact_derivation_input_pages(
    read: &dyn KvRead,
    fact_id: u64,
) -> Result<Vec<PageRecord>> {
    let mut pages = Vec::new();
    for (table, input_id) in crate::generations::inputs_of(read, "facts", &fact_id.to_string())? {
        if table != "pages" {
            continue;
        }
        if !input_id.is_empty()
            && input_id.len() <= 18
            && input_id.bytes().all(|b| b.is_ascii_digit())
        {
            if let Ok(page_id) = input_id.parse::<u64>()
                && let Some(page) = read_page_by_id(read, page_id)?
            {
                pages.push(page);
            }
        } else if let Some((src, slug)) = input_id.split_once(':')
            && !src.is_empty()
            && !slug.is_empty()
            && let Some(page) = read_page(read, src, slug)?
        {
            pages.push(page);
        }
    }
    Ok(pages)
}

fn provenance_page_fails(
    read: &dyn KvRead,
    page: &PageRecord,
    slug: &str,
    policy: &PrivacyPolicy,
    restricted: bool,
    owner_only: &OwnerOnlySources,
) -> Result<bool> {
    let access = if restricted {
        // The owner lineage read judges every page that is not a member page as the owner, under the owner read rule;
        // any other page is judged by the provenance judge (the member lineage form), with the owner read rule off under
        // the owner lineage read. An audience never takes the lineage read (`lineageReads` needs a single identity).
        let lineage_page = policy.owner_lineage
            && policy.audience.is_empty()
            && policy.member_page.as_deref() != Some(slug)
            && !slug.starts_with(super::MEMBER_PAGE_PREFIX);
        let (identity, owner_read) = if lineage_page {
            (policy.identity.as_slice(), true)
        } else {
            let (identity, owner_read) = provenance_judge(policy, slug);
            (identity, owner_read && !policy.owner_lineage)
        };
        member_access_allows_by(read, page, identity, policy, true, owner_only, owner_read)?
    } else {
        !names_readers(page)
            && stamped_rules(read, page)?.is_empty()
            && !owner_only.page_hidden(read, page, policy.owner_only)?
    };
    Ok(!(access
        && (policy.provenance_privacy_off || privacy_allows(read, page, policy.honor_aliases)?)))
}

fn is_other_member_origin_slug(slug: &str, policy: &PrivacyPolicy) -> bool {
    let own_member = !policy.provenance_only
        && policy.audience.is_empty()
        && policy.provenance_lineage != Some(false)
        && policy.member_page.as_deref() == Some(slug);
    slug.starts_with(super::MEMBER_PAGE_PREFIX) && !own_member
}

/// Mirrors `slugOriginDeniedSql` in `provenance-slug-sql.ts`: guard an absent (purged) holding,
/// provenance, or renamed-provenance slug under member-page or derived-covering folder/pending
/// rules. Live pages are judged by `provenance_page_fails` (plus `is_other_member_origin_slug`)
/// so captured caller records keep their own coverage snapshot.
fn origin_slug_ruled_hidden(
    read: &dyn KvRead,
    source_id: &str,
    slug: &str,
    policy: &PrivacyPolicy,
) -> Result<bool> {
    if is_other_member_origin_slug(slug, policy) {
        return Ok(true);
    }
    let own_member = !policy.provenance_only
        && policy.audience.is_empty()
        && policy.provenance_lineage != Some(false)
        && policy.member_page.as_deref() == Some(slug);
    let satisfied: &[String] = if policy.provenance_only || !policy.audience.is_empty() {
        &[]
    } else if own_member || policy.provenance_lineage == Some(true) || policy.owner_lineage {
        &policy.satisfied_rule_ids
    } else {
        &[]
    };
    let folders = FolderAccess {
        satisfied,
        coverage: &policy.folder_coverage,
        record: policy.caller_record,
    };
    let pending = if folders.record {
        folders.covers_slug(source_id, slug)
    } else {
        pending_covers(read, source_id, slug)?
    };
    if pending {
        return Ok(true);
    }
    if policy.provenance_only || !policy.open || restrictions_present(read)? {
        let rules = folder_rules(read, source_id, slug)?;
        let unsatisfied = !folders.satisfies_all(rules.iter().filter(|r| r.covers_derived));
        if unsatisfied {
            return Ok(true);
        }
    }
    Ok(false)
}

/// [`hidden_by_provenance_page`] with the owner-only sources the caller already read.
/// Checks the holding page (`source_markdown_slug`), the recorded extraction provenance slug and
/// its renamed/aliased targets (`fact_provenance_slugs`), plus covering member-page/folder/pending
/// rules when the origin page is absent, and every existing page recorded in `derivation_inputs`.
fn hidden_by_provenance_page_with(
    read: &dyn KvRead,
    row: &FactRecord,
    policy: &PrivacyPolicy,
    restricted: bool,
    owner_only: &OwnerOnlySources,
) -> Result<bool> {
    if let Some(slug) = &row.source_markdown_slug {
        if is_other_member_origin_slug(slug, policy) {
            return Ok(true);
        }
        if let Some(page) = read_page(read, &row.source_id, slug)? {
            if provenance_page_fails(read, &page, slug, policy, restricted, owner_only)? {
                return Ok(true);
            }
        } else if origin_slug_ruled_hidden(read, &row.source_id, slug, policy)? {
            return Ok(true);
        }
    }
    for prov in fact_provenance_slugs(read, row)? {
        if row.source_markdown_slug.as_deref() != Some(prov.as_str()) {
            if is_other_member_origin_slug(&prov, policy) {
                return Ok(true);
            }
            if let Some(page) = read_page(read, &row.source_id, &prov)? {
                if provenance_page_fails(read, &page, &prov, policy, restricted, owner_only)? {
                    return Ok(true);
                }
            } else if origin_slug_ruled_hidden(read, &row.source_id, &prov, policy)? {
                return Ok(true);
            }
        }
    }
    for page in fact_derivation_input_pages(read, row.id)? {
        if provenance_page_fails(read, &page, &page.slug, policy, restricted, owner_only)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Mirrors `readersSourcedFactSql`: whether any holding, provenance, renamed provenance, or
/// `derivation_inputs` page of `row` names readers or sits under a folder rule or pending prefix,
/// or its holding/provenance/renamed slug sits under `memory/members/`, a derived-covering folder
/// rule, or pending coverage even when absent.
pub(crate) fn is_readers_sourced_fact(read: &dyn KvRead, row: &FactRecord) -> Result<bool> {
    let page_restricted = |p: &PageRecord| -> Result<bool> {
        Ok(access_readers(&p.frontmatter).is_some()
            || p.frontmatter.contains_key("readable_by")
            || super::repair::folder_restricted(read, p)?)
    };
    let slug_restricted = |slug: &str| -> Result<bool> {
        Ok(slug.starts_with(super::MEMBER_PAGE_PREFIX)
            || folder_rules(read, &row.source_id, slug)?
                .iter()
                .any(|r| r.covers_derived)
            || pending_covers(read, &row.source_id, slug)?)
    };
    if let Some(slug) = &row.source_markdown_slug {
        if let Some(p) = read_page(read, &row.source_id, slug)?
            && page_restricted(&p)?
        {
            return Ok(true);
        }
        if slug_restricted(slug)? {
            return Ok(true);
        }
    }
    for prov in fact_provenance_slugs(read, row)? {
        if row.source_markdown_slug.as_deref() != Some(prov.as_str()) {
            if let Some(p) = read_page(read, &row.source_id, &prov)?
                && page_restricted(&p)?
            {
                return Ok(true);
            }
            if slug_restricted(&prov)? {
                return Ok(true);
            }
        }
    }
    for page in fact_derivation_input_pages(read, row.id)? {
        if page_restricted(&page)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// `factOriginAllowedOnTargetSql(f, t)`: whether fencing or moving `row` onto target page `target`
/// does not widen visibility beyond the fact's origin. Mirrors SQL `factOriginAllowedOnTargetSql`.
pub(crate) fn fact_origin_allowed_on_target(
    read: &dyn KvRead,
    row: &FactRecord,
    target: &PageRecord,
    require_target_non_private: bool,
    owner_only: &mut OwnerOnlyCache,
) -> Result<bool> {
    fact_origin_allowed_on_target_opt(
        read,
        row,
        Some(target),
        None,
        crate::owner_only::OwnerOnlyForm::Fn,
        require_target_non_private,
        owner_only,
    )
}

fn origin_allowed_prospective(
    read: &dyn KvRead,
    row: &FactRecord,
    prospective_slug: Option<&str>,
    require_target_non_private: bool,
    owner_only: &mut OwnerOnlyCache,
) -> Result<bool> {
    fact_origin_allowed_on_target_opt(
        read,
        row,
        None,
        prospective_slug,
        OwnerOnlyForm::Fn,
        require_target_non_private,
        owner_only,
    )
}

/// Source-level origin check mirroring SQL `factOriginAllowedInSourceSql(f)` for entity-less facts.
pub(crate) fn fact_origin_allowed_in_source(
    read: &dyn KvRead,
    row: &FactRecord,
    owner_only: &mut OwnerOnlyCache,
) -> Result<bool> {
    origin_allowed_prospective(read, row, None, true, owner_only)
}

/// Absent-slug origin check mirroring SQL `factOriginAllowedOnSlugSql(f, slug)` (`inheritFolderRules = false`)
/// when no live target page row exists yet (evaluates at source level so absent/purged member or folder-ruled
/// slugs stay closed).
pub(crate) fn fact_origin_allowed_on_absent_slug(
    read: &dyn KvRead,
    row: &FactRecord,
    owner_only: &mut OwnerOnlyCache,
) -> Result<bool> {
    origin_allowed_prospective(read, row, None, false, owner_only)
}

/// Target-aware origin check mirroring SQL `factOriginAllowedOnTargetSql` / `factOriginAllowedOnSlugSql` /
/// `factOriginAllowedInSourceSql`: when `target` is `None`, evaluates against a prospective page at
/// `prospective_slug` (or a source-level target when `prospective_slug` is `None`), allowing owner-only
/// lineage only on positive proof that the target is genuinely owner-only (never fail-closed modes).
pub(crate) fn fact_origin_allowed_on_target_opt(
    read: &dyn KvRead,
    row: &FactRecord,
    target: Option<&PageRecord>,
    prospective_slug: Option<&str>,
    form: crate::owner_only::OwnerOnlyForm,
    require_target_non_private: bool,
    owner_only: &mut OwnerOnlyCache,
) -> Result<bool> {
    fact_origin_allowed_on_target_full(
        read,
        row,
        target,
        prospective_slug,
        form,
        require_target_non_private,
        false,
        owner_only,
    )
}

/// Same as `fact_origin_allowed_on_target_opt` with optional `require_entity_within_target` (checking
/// `row.entity_slug` and bare `NAME_KEY_PAGE_DIRS` pages against target readers, matching SQL
/// `factOriginAllowedOnTargetSql(..., { requireEntityWithinTarget: true })`).
#[allow(
    clippy::too_many_arguments,
    reason = "internal target-origin helper matching SQL factOriginAllowedOnTargetSql parameters"
)]
pub(crate) fn fact_origin_allowed_on_target_full(
    read: &dyn KvRead,
    row: &FactRecord,
    target: Option<&PageRecord>,
    prospective_slug: Option<&str>,
    form: crate::owner_only::OwnerOnlyForm,
    require_target_non_private: bool,
    require_entity_within_target: bool,
    owner_only: &mut OwnerOnlyCache,
) -> Result<bool> {
    let oo = owner_only.sources(read)?;
    if require_target_non_private
        && let Some(t) = target
        && (!privacy_allows(read, t, true)?
            || origin_restricted_by(read, t, &|o| origin_closed(read, o))?)
    {
        return Ok(false);
    }
    let target_owner_only = match target {
        Some(t) => oo.page_strict_owner_only(read, t, form)?,
        None => form == crate::owner_only::OwnerOnlyForm::Fn && oo.holds(&row.source_id),
    };
    if oo.fact_hidden(read, form, row.id, &row.source_id)? && !target_owner_only {
        return Ok(false);
    }
    let target_readers = target.and_then(|t| access_readers(&t.frontmatter));
    let (target_live_rules, target_retired_rules) = match target {
        Some(t) => (
            if stamped(read, &t.source_id, &t.slug)? {
                folder_rules(read, &t.source_id, &t.slug)?
            } else {
                Vec::new()
            },
            retired_rules(read, &t.source_id, t.id)?,
        ),
        None => (
            match prospective_slug {
                Some(slug) => folder_rules(read, &row.source_id, slug)?,
                None => Vec::new(),
            },
            Vec::new(),
        ),
    };
    let target_rules: std::collections::BTreeSet<String> = target_live_rules
        .iter()
        .chain(target_retired_rules.iter())
        .map(|r| format!("{}:{}", r.source_id, r.rule_id))
        .collect();
    let live_target_readers: Vec<(bool, Vec<String>)> = target_live_rules
        .into_iter()
        .map(|r| (r.covers_derived, r.readable_by))
        .collect();
    let target_slug = target
        .map(|t| t.slug.as_str())
        .or(prospective_slug)
        .unwrap_or("");
    let origin_page_ok = |p: &PageRecord| -> Result<bool> {
        if target.is_some_and(|t| p.id == t.id) {
            return Ok(true);
        }
        if !privacy_allows(read, p, true)? {
            return Ok(false);
        }
        if origin_restricted_by(read, p, &|o| origin_closed(read, o))? {
            return Ok(false);
        }
        let p_readers = access_readers(&p.frontmatter);
        let p_names_readers = p.frontmatter.contains_key("readable_by");
        if p_readers.is_some() || p_names_readers {
            let Some(pr) = p_readers.as_ref() else {
                return Ok(false);
            };
            let Some(tr) = target_readers.as_ref() else {
                return Ok(false);
            };
            if !tr.iter().all(|r| pr.contains(r)) {
                return Ok(false);
            }
        }
        let p_live_rules = if stamped(read, &p.source_id, &p.slug)? {
            folder_rules(read, &p.source_id, &p.slug)?
        } else {
            Vec::new()
        };
        let p_retired_rules = retired_rules(read, &p.source_id, p.id)?;
        if !p_retired_rules
            .iter()
            .all(|r| target_rules.contains(&format!("{}:{}", r.source_id, r.rule_id)))
        {
            return Ok(false);
        }
        if !p_live_rules.iter().all(|r| {
            let qid = format!("{}:{}", r.source_id, r.rule_id);
            target_rules.contains(&qid)
                || live_target_readers.iter().any(|(tc, tr)| {
                    (!r.covers_derived || *tc) && tr.iter().all(|m| r.readable_by.contains(m))
                })
        }) {
            return Ok(false);
        }
        if pending_covers(read, &p.source_id, &p.slug)? {
            return Ok(false);
        }
        if oo.page_hidden(read, p, form)? && !target_owner_only {
            return Ok(false);
        }
        Ok(true)
    };
    let purged_slug_closed = |slug: &str| -> Result<bool> {
        if read_page(read, &row.source_id, slug)?.is_some() {
            return Ok(false);
        }
        if slug.starts_with(super::MEMBER_PAGE_PREFIX) && target_slug != slug {
            return Ok(true);
        }
        let lineage_unsatisfied = folder_rules(read, &row.source_id, slug)?
            .iter()
            .filter(|r| r.covers_derived)
            .any(|r| !target_rules.contains(&format!("{}:{}", row.source_id, r.rule_id)));
        Ok(lineage_unsatisfied || pending_covers(read, &row.source_id, slug)?)
    };
    if let Some(slug) = &row.source_markdown_slug {
        if let Some(p) = read_page(read, &row.source_id, slug)? {
            if !origin_page_ok(&p)? {
                return Ok(false);
            }
        } else if purged_slug_closed(slug)? {
            return Ok(false);
        }
    }
    for prov in fact_provenance_slugs(read, row)? {
        if row.source_markdown_slug.as_deref() != Some(prov.as_str()) {
            if let Some(p) = read_page(read, &row.source_id, &prov)? {
                if !origin_page_ok(&p)? {
                    return Ok(false);
                }
            } else if purged_slug_closed(&prov)? {
                return Ok(false);
            }
        }
    }
    for page in fact_derivation_input_pages(read, row.id)? {
        if !origin_page_ok(&page)? {
            return Ok(false);
        }
    }
    if require_entity_within_target && let Some(entity_slug) = row.entity_slug.as_deref() {
        match read_page(read, &row.source_id, entity_slug)? {
            Some(ep) => {
                if !origin_page_ok(&ep)? {
                    return Ok(false);
                }
            }
            None => {
                if (entity_slug.starts_with(super::MEMBER_PAGE_PREFIX)
                    && target_slug != entity_slug)
                    || folder_rules(read, &row.source_id, entity_slug)?
                        .iter()
                        .any(|r| {
                            !target_rules.contains(&format!("{}:{}", row.source_id, r.rule_id))
                        })
                    || pending_covers(read, &row.source_id, entity_slug)?
                {
                    return Ok(false);
                }
            }
        }
        if !entity_slug.contains('/') {
            for dir in NAME_KEY_PAGE_DIRS {
                if let Some(ep) = read_page(read, &row.source_id, &format!("{dir}/{entity_slug}"))?
                    && !origin_page_ok(&ep)?
                {
                    return Ok(false);
                }
            }
        }
    }
    Ok(true)
}

/// The identity and origin test the provenance page at `slug` is judged by. Without lineage
/// ([`PrivacyPolicy::provenance_lineage`] unset): the caller's identity on its own member page, else the empty identity
/// (`readPolicyFragment('pp', [], ...)`), with the policy's own origin test. With it: the caller's own member page by
/// its identity and the plain origin rule; under the lineage case (`Some(true)`) every page that is not a member page by the
/// caller's identity and the lineage origin test (`lineageAccessSql`); every other page by the empty identity and the plain
/// origin rule.
fn provenance_judge<'a>(policy: &'a PrivacyPolicy, slug: &str) -> (&'a [String], bool) {
    // An audience has no own member page and no lineage (`privateProvenanceFilterUnderPolicy` takes no member for it and
    // `CallerAccess.lineage` is never an audience's): its provenance page is judged by the empty identity, whatever grants
    // the policy also carries, so one member's own page never opens a fact to the whole audience.
    if !policy.audience.is_empty() {
        return (&[], false);
    }
    let own = policy.member_page.as_deref() == Some(slug);
    match policy.provenance_lineage {
        None => (if own { &policy.identity } else { &[] }, policy.owner_read),
        Some(_) if own => (&policy.identity, false),
        Some(true) if !slug.starts_with("memory/members/") => (&policy.identity, true),
        Some(_) => (&[], false),
    }
}

/// [`page_hidden_with`], reading the owner-only sources for this one page.
pub(crate) fn page_hidden(
    read: &dyn KvRead,
    page: &PageRecord,
    policy: &PrivacyPolicy,
) -> Result<bool> {
    page_hidden_with(read, page, policy, &OwnerOnlySources::read(read)?)
}

/// Whether the page policy `privatePagesFilterForCaller(p)` hides `page`: the member-access part
/// for the policy's identity (named readers, origin readers, the owner-only rule), then the privacy
/// part unless `entity_privacy` is false, which a page of a private-readable source passes unless it
/// is a pinned question. It is the test the entity gate puts on an entity page. A read over many
/// pages reads `owner_only` once ([`OwnerOnlySources::read`]).
pub(crate) fn page_hidden_with(
    read: &dyn KvRead,
    page: &PageRecord,
    policy: &PrivacyPolicy,
    owner_only: &OwnerOnlySources,
) -> Result<bool> {
    page_hidden_parts(
        read,
        page,
        policy,
        owner_only,
        policy.labelled_only.as_deref(),
    )
}

/// [`page_hidden_with`] with the labelled-only conjunct to apply: the policy's own, or none (the entity and holding pages
/// of a fact, which `privateEntityFilterForCaller` judges by the caller's ordinary access).
fn page_hidden_parts(
    read: &dyn KvRead,
    page: &PageRecord,
    policy: &PrivacyPolicy,
    owner_only: &OwnerOnlySources,
    labelled: Option<&LabelledOnly>,
) -> Result<bool> {
    let allowed = caller_access_allows(read, page, policy, owner_only)?
        && (!policy.entity_privacy
            || private_source_open(page, policy)
            || privacy_allows(read, page, policy.honor_aliases)?)
        && match labelled {
            Some(labelled) => page_labelled(read, page, labelled, policy.caller_record)?,
            None => true,
        };
    Ok(!allowed)
}

/// The member-access part of the caller's own page policy (`callerAccessSql`): for one caller, `accessAllowedSql` by the policy's
/// identity; for an audience ([`PrivacyPolicy::audience`]), `accessAllowedForAllSql`: the readers test once per audience entry,
/// every one of which must pass, with the caller record's satisfied rules (the intersection of every entry's, as the SQL reads
/// them), the origin and owner-only tests as for one identity. A non-empty `identity` beside an audience is ANDed in as well, so a
/// policy that names both is never wider than either.
fn caller_access_allows(
    read: &dyn KvRead,
    page: &PageRecord,
    policy: &PrivacyPolicy,
    owner_only: &OwnerOnlySources,
) -> Result<bool> {
    if policy.audience.is_empty() {
        return member_access_allows(read, page, &policy.identity, policy, false, owner_only);
    }
    if !policy.identity.is_empty()
        && !member_access_allows(read, page, &policy.identity, policy, false, owner_only)?
    {
        return Ok(false);
    }
    for identity in &policy.audience {
        if !member_access_allows_satisfying(
            read,
            page,
            identity,
            &policy.satisfied_rule_ids,
            policy,
            false,
            owner_only,
            policy.owner_read,
        )? {
            return Ok(false);
        }
    }
    Ok(true)
}

/// `holdingSlugSql`: `memory/unattributed`, or a slug ending in `/memory/unattributed`.
pub(super) fn holding_slug(slug: &str) -> bool {
    slug == "memory/unattributed" || slug.ends_with("/memory/unattributed")
}

/// The member-access part (`accessAllowedSql`): the page's readers allow `identity`, and the page
/// is not owner-only (`ownerOnlyAllowedSql`, in the policy's form). `derived` judges the page as
/// the origin of a fact (`readPolicyFragment(..., derived = true)`).
fn member_access_allows(
    read: &dyn KvRead,
    page: &PageRecord,
    identity: &[String],
    policy: &PrivacyPolicy,
    derived: bool,
    owner_only: &OwnerOnlySources,
) -> Result<bool> {
    member_access_allows_by(
        read,
        page,
        identity,
        policy,
        derived,
        owner_only,
        policy.owner_read,
    )
}

/// [`member_access_allows`] with the origin test `owner_read` names (the policy's own `owner_read`, or the form
/// [`owner_reads_page`] puts on each of its two reads).
fn member_access_allows_by(
    read: &dyn KvRead,
    page: &PageRecord,
    identity: &[String],
    policy: &PrivacyPolicy,
    derived: bool,
    owner_only: &OwnerOnlySources,
    owner_read: bool,
) -> Result<bool> {
    // `satisfiedFor(identity)`: the record's satisfied rules hold for the record's own identity;
    // `coverageSql` reads the record's coverage whatever identity is judged.
    let satisfied: &[String] = if !identity.is_empty() && identity == policy.identity.as_slice() {
        &policy.satisfied_rule_ids
    } else {
        &[]
    };
    member_access_allows_satisfying(
        read, page, identity, satisfied, policy, derived, owner_only, owner_read,
    )
}

/// [`member_access_allows_by`] with the satisfied folder rules named by the caller.
#[allow(
    clippy::too_many_arguments,
    reason = "the parameters mirror the TypeScript function or SQL statement this ports"
)]
fn member_access_allows_satisfying(
    read: &dyn KvRead,
    page: &PageRecord,
    identity: &[String],
    satisfied: &[String],
    policy: &PrivacyPolicy,
    derived: bool,
    owner_only: &OwnerOnlySources,
    owner_read: bool,
) -> Result<bool> {
    let folders = FolderAccess {
        satisfied,
        coverage: &policy.folder_coverage,
        record: policy.caller_record,
    };
    Ok(readers_allowed(
        read,
        page,
        identity,
        folders,
        policy.open,
        derived,
        owner_read,
    )? && !owner_only.page_hidden(read, page, policy.owner_only)?)
}

/// `accessAllowedSql(alias, identity)` for one page under a caller record's page policy: the
/// member-access part alone (readers, folder rules, restricted origin, owner-only), with no privacy
/// part (the who-can-read report, src/commands/access.ts).
pub(crate) fn page_access_allowed(
    read: &dyn KvRead,
    page: &PageRecord,
    identity: &[String],
    policy: &PrivacyPolicy,
) -> Result<bool> {
    let owner_only = OwnerOnlySources::read(read)?;
    member_access_allows(read, page, identity, policy, false, &owner_only)
}

/// Whether `page` passes both reads `ownerReachesFact` puts on a page of the fact:
/// `ownerReadPolicyFragment('pp', identity, satisfied)` (GST-2490's owner read rule with the opt-in
/// off: the page's readers and folder rules for the owner's identity, the lineage origin test of
/// `gbrain_access_origin_hidden_for`, then the privacy part; no owner-only test, as the owner's)
/// and `readPolicyFragment('pp', identity, true, satisfied)` (the member-access part in the
/// policy's form, then the privacy part). The identity and the satisfied rules are the policy's; so are the
/// caller record's folder coverage and whether the texts are a record's rendering (`caller_record`).
pub(crate) fn owner_reads_page(
    read: &dyn KvRead,
    page: &PageRecord,
    policy: &PrivacyPolicy,
) -> Result<bool> {
    let identity = policy.identity.as_slice();
    let satisfied = policy.satisfied_rule_ids.as_slice();
    let folders = FolderAccess {
        satisfied,
        coverage: &policy.folder_coverage,
        record: policy.caller_record,
    };
    // The owner read rule is the `owner_read` form of the member-access part (the origin test of
    // `gbrain_access_origin_hidden_for`); the member read rule that follows is the every-caller form.
    if !readers_allowed(read, page, identity, folders, false, false, true)?
        || !privacy_allows(read, page, policy.honor_aliases)?
    {
        return Ok(false);
    }
    let owner_only = OwnerOnlySources::read(read)?;
    Ok(
        member_access_allows_by(read, page, identity, policy, false, &owner_only, false)?
            && privacy_allows(read, page, policy.honor_aliases)?,
    )
}

/// `folderRulesAllowedSql(alias, satisfied)` for one page under a caller record's page policy:
/// every rule stamped on the page is in `satisfied`, and no prefix of the record (or, outside a
/// record, no pending prefix the store holds) covers it.
pub(crate) fn page_folder_rules_allowed(
    read: &dyn KvRead,
    page: &PageRecord,
    satisfied: &[String],
    policy: &PrivacyPolicy,
) -> Result<bool> {
    let pending = pending_covers(read, &page.source_id, &page.slug)?;
    let rules = if policy.caller_record && pending {
        kept_rules(read, &page.source_id, page.id)?
    } else {
        stamped_rules(read, page)?
    };
    let folders = FolderAccess {
        satisfied,
        coverage: &policy.folder_coverage,
        record: policy.caller_record,
    };
    Ok(folders.satisfies_all(rules.iter())
        && !folders.covers(page)
        && (policy.caller_record || !pending))
}

/// `orPrivateReadableSource`: the page's source is in the private-readable grant and the page
/// does not carry `pinned_question`.
fn private_source_open(page: &PageRecord, policy: &PrivacyPolicy) -> bool {
    policy.private_readable_sources.contains(&page.source_id)
        && !page.frontmatter.contains_key("pinned_question")
}

/// The readers part of a version snapshot (`callerReadersAllowedSql(pv, 'snapshot')`): a snapshot that names no readers
/// passes; one that does passes only when its readers meet the policy's identity, or, for an audience
/// ([`PrivacyPolicy::audience`]), every audience entry (`callerIdentities`), with a non-empty `identity` beside it ANDed in
/// as [`caller_access_allows`] does for the live page. So an audience never reads a snapshot that one of its members may not.
fn snapshot_readers_allow(fm: &Map<String, Value>, policy: &PrivacyPolicy) -> bool {
    if !fm.contains_key("readable_by") {
        return true;
    }
    let Some(readers) = access_readers(fm) else {
        return false;
    };
    let meets = |identity: &[String]| readers.iter().any(|r| identity.contains(r));
    if policy.audience.is_empty() {
        return meets(&policy.identity);
    }
    (policy.identity.is_empty() || meets(&policy.identity))
        && policy.audience.iter().all(|identity| meets(identity))
}

/// Whether the policy hides a version of `page` (`callerReadersAllowedSql(pv, 'snapshot') AND
/// privacyForCaller(p, privateSnapshotFilterFragment(pv))`): the version names readers none of
/// which is in the policy's identity, or, with `entity_privacy`, its own fields are private and
/// the page is not open through the private-readable grant (judged on the page, as
/// `orPrivateReadableSource(p, …)` is). Only the version's type and frontmatter count otherwise.
pub(crate) fn version_hidden(
    page: &PageRecord,
    page_type: &str,
    fm: &Map<String, Value>,
    policy: &PrivacyPolicy,
) -> bool {
    let readers_allow = snapshot_readers_allow(fm, policy);
    let privacy_allows = !policy.entity_privacy
        || private_source_open(page, policy)
        || snapshot_fields_allow(page_type, fm, policy.honor_aliases);
    !(readers_allow && privacy_allows)
}

/// Whether the snapshot policy of `pickValidTimeEdition` hides a version of `page`: [`version_hidden`] and, for a labelled-only
/// policy, the labelled-only conjunct of a version ([`version_unlabelled`], `live_labelled` from [`live_labelled`]).
pub(crate) fn edition_hidden(
    page: &PageRecord,
    page_type: &str,
    fm: &Map<String, Value>,
    policy: &PrivacyPolicy,
    live_labelled: Option<bool>,
) -> bool {
    version_hidden(page, page_type, fm, policy) || version_unlabelled(fm, policy, live_labelled)
}

/// Whether `getVersions` under a caller page policy hides a version of `page`:
/// `callerReadersAllowedSql(pv, 'snapshot')` judges the version's readers by the policy's identity,
/// then, with `entity_privacy`, `privacyForCaller(p, privateSnapshotFilterFragment(pv))` judges its
/// own fields (the page's private-readable source opens them) and a pinned question stays hidden.
/// With no identity and no grant it is `version_hidden`.
pub(crate) fn caller_version_hidden(
    page: &PageRecord,
    page_type: &str,
    fm: &Map<String, Value>,
    policy: &PrivacyPolicy,
    live_labelled: Option<bool>,
) -> bool {
    !snapshot_readers_allow(fm, policy)
        || version_unlabelled(fm, policy, live_labelled)
        || (policy.entity_privacy
            && (fm.contains_key("pinned_question")
                || !(private_source_open(page, policy)
                    || snapshot_fields_allow(page_type, fm, policy.honor_aliases))))
}

/// The labelled-only conjunct of a version snapshot (`callerReadersAllowedSql(pv, 'snapshot')`): the version's own readers
/// name the caller, or its live page passes `labelledOnlySql('sp', access, false)` (`live_labelled`, from
/// [`live_labelled`]). True when the policy has the conjunct and neither holds.
fn version_unlabelled(
    fm: &Map<String, Value>,
    policy: &PrivacyPolicy,
    live_labelled: Option<bool>,
) -> bool {
    let Some(labelled) = &policy.labelled_only else {
        return false;
    };
    let named = access_readers(fm)
        .is_some_and(|readers| readers.iter().any(|r| labelled.identity.contains(r)));
    !named && live_labelled != Some(true)
}

/// Whether a version's successor (the next version of the page) withholds the version's change
/// reason from a policy reader (`replacedBecauseSql`): the successor names readers none of which is
/// in the policy's identity, or its own fields are private (`privateSnapshotFilterFragment`). The
/// successor is judged by its fields alone, whatever the policy's entity privacy part or
/// private-readable grant, as the SQL does, and by the labelled-only conjunct of a version
/// ([`version_unlabelled`]) when the policy has one.
pub(crate) fn successor_withholds_reason(
    page_type: &str,
    fm: &Map<String, Value>,
    policy: &PrivacyPolicy,
    live_labelled: Option<bool>,
) -> bool {
    !snapshot_readers_allow(fm, policy)
        || version_unlabelled(fm, policy, live_labelled)
        || !snapshot_fields_allow(page_type, fm, policy.honor_aliases)
}

/// `frontmatter ->> key`.
fn text(frontmatter: &Map<String, Value>, key: &str) -> Option<String> {
    frontmatter.get(key).and_then(jsonb_field_text)
}

/// `derivedPageSql`: an atom, a question, or a concept with `synthesized_by`.
pub(crate) fn derived_page(page: &PageRecord) -> bool {
    derived_fields(&page.page_type, &page.frontmatter)
}

/// `derivedPageSql` over a row's type and frontmatter (a page or one of its versions).
fn derived_fields(page_type: &str, frontmatter: &Map<String, Value>) -> bool {
    matches!(page_type, "atom" | "question")
        || (page_type == "concept" && text(frontmatter, "synthesized_by").is_some())
}

/// A concept-provenance input of a question or synthesized concept (`gbrain_access_origin_restricted`
/// and `derivedOriginPrivateSql` both read this link).
pub(crate) fn concept_inputs(read: &dyn KvRead, page: &PageRecord) -> Result<Vec<PageRecord>> {
    let mut inputs = Vec::new();
    for link in out_links(read, page.id)? {
        if link.link_source.as_deref() == Some("concept-provenance")
            && link.link_type == "synthesized_from"
            && let Some(input) = read_page_by_id(read, link.to_page_id)?
        {
            inputs.push(input);
        }
    }
    Ok(inputs)
}

/// The names a page lists in `derived_from` (a list, or one string), as written (`declaredOriginNamesSql`); `None` when the
/// field is neither.
pub(crate) fn declared_names(frontmatter: &Map<String, Value>) -> Option<Vec<String>> {
    let items: Vec<&Value> = match frontmatter.get("derived_from")? {
        Value::Array(items) => items.iter().collect(),
        one @ Value::String(_) => vec![one],
        _ => return None,
    };
    Some(items.into_iter().filter_map(jsonb_field_text).collect())
}

/// [`declared_names`], each without a trailing `.md`.
pub(crate) fn declared_slugs(frontmatter: &Map<String, Value>) -> Option<Vec<String>> {
    Some(
        declared_names(frontmatter)?
            .into_iter()
            .map(|s| s.strip_suffix(".md").map(str::to_string).unwrap_or(s))
            .collect(),
    )
}

/// The page at `slug` in `source_id`, when it passes `test`.
fn page_where(
    read: &dyn KvRead,
    source_id: &str,
    slug: Option<&str>,
    test: impl Fn(&PageRecord) -> Result<bool>,
) -> Result<bool> {
    let Some(slug) = slug else {
        return Ok(false);
    };
    match read_page(read, source_id, slug)? {
        Some(page) => test(&page),
        None => Ok(false),
    }
}

/// Any page of `slugs` in `source_id` that passes `test`.
fn any_page_where(
    read: &dyn KvRead,
    source_id: &str,
    slugs: &[String],
    test: impl Fn(&PageRecord) -> Result<bool>,
) -> Result<bool> {
    for slug in slugs {
        if page_where(read, source_id, Some(slug), &test)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The slugs an origin reference names in `source_id` (`gbrain_access_origin_restricted`): the
/// slug, the slug its `slug_aliases` row resolves to (any notes), and every slug
/// `slug_rename_history` moved it to.
fn origin_slugs(read: &dyn KvRead, source_id: &str, slug: &str) -> Result<Vec<String>> {
    let mut slugs = vec![slug.to_string()];
    if let Some(alias) = read_slug_alias(read, source_id, slug)? {
        slugs.push(alias.canonical_slug);
    }
    slugs.extend(renamed_to(read, source_id, slug)?);
    Ok(slugs)
}

/// `slug` and every slug it leads to in `source_id`, each once: across the rename records (`slug_aliases` rows noted
/// `rename` and `slug_rename_history`), and without a trailing `.md`.
pub(crate) fn moved_names(read: &dyn KvRead, source_id: &str, slug: String) -> Result<Vec<String>> {
    let mut names = vec![slug];
    let mut at = 0;
    while at < names.len() {
        let mut to = renamed_to(read, source_id, &names[at])?;
        if let Some(alias) = read_slug_alias(read, source_id, &names[at])?
            && alias.notes.as_deref() == Some("rename")
        {
            to.push(alias.canonical_slug);
        }
        to.extend(names[at].strip_suffix(".md").map(str::to_string));
        for name in to {
            if !names.contains(&name) {
                names.push(name);
            }
        }
        at += 1;
    }
    Ok(names)
}

/// Any page an origin reference names in `source_id` ([`origin_slugs`]) that passes `test`.
fn origin_where(
    read: &dyn KvRead,
    source_id: &str,
    slug: Option<&str>,
    test: impl Fn(&PageRecord) -> Result<bool>,
) -> Result<bool> {
    let Some(slug) = slug else {
        return Ok(false);
    };
    any_page_where(read, source_id, &origin_slugs(read, source_id, slug)?, test)
}

/// A page that names readers: `frontmatter ? 'readable_by'`.
fn names_readers(page: &PageRecord) -> bool {
    page.frontmatter.contains_key("readable_by")
}

/// The folder rules stamped on a page (`folder_rule_ids`): none unless its source holds access
/// state, else every rule whose prefix its slug starts with.
///
/// A page whose kept stamp (`access_policy::retired_rules`) names a rule that was removed since
/// the last restamp also carries that rule, as a rule nobody satisfies, so it stays hidden until
/// the restamp, as SQL keeps the deleted id in `folder_rule_ids`. A page with no kept stamp keeps
/// the live rules alone. Every privacy read takes its rules from here.
pub(crate) fn stamped_rules(read: &dyn KvRead, page: &PageRecord) -> Result<Vec<AccessRuleRecord>> {
    let mut rules = if stamped(read, &page.source_id, &page.slug)? {
        folder_rules(read, &page.source_id, &page.slug)?
    } else {
        Vec::new()
    };
    rules.extend(retired_rules(read, &page.source_id, page.id)?);
    Ok(rules)
}

/// The folder rules a policy judges `page` by (`folder_rule_ids`). A caller record's rendering reads no live pending
/// prefix, so a page under one (`kept`) is judged by the ids its last stamp kept, not the rules installed since;
/// elsewhere the live pending prefix hides the page, and the kept ids equal the rules after the restamp ([`stamped_rules`]).
fn page_rules(read: &dyn KvRead, page: &PageRecord, kept: bool) -> Result<Vec<AccessRuleRecord>> {
    if kept {
        kept_rules(read, &page.source_id, page.id)
    } else {
        stamped_rules(read, page)
    }
}

/// The short member-access form `page_readers IS NULL AND folder_rule_ids IS NULL`: the page names no readers and no
/// folder rule is stamped on it.
pub(crate) fn names_no_readers_or_rules(read: &dyn KvRead, page: &PageRecord) -> Result<bool> {
    Ok(!names_readers(page) && stamped_rules(read, page)?.is_empty())
}

/// v305's restricted origin: it names readers, a stamped rule that covers derived pages
/// (`gbrain_access_lineage_rules(...) IS NOT NULL`) covers it, or a pending prefix covers it.
fn origin_closed(read: &dyn KvRead, page: &PageRecord) -> Result<bool> {
    Ok(names_readers(page)
        || stamped_rules(read, page)?.iter().any(|r| r.covers_derived)
        || pending_covers(read, &page.source_id, &page.slug)?)
}

/// `frontmatter ->> 'visibility' = 'private'`.
fn explicitly_private(page: &PageRecord) -> bool {
    text(&page.frontmatter, "visibility").as_deref() == Some("private")
}

/// `NOBODY`: the readers of a `readable_by` value that is present but malformed.
const NOBODY: &str = "!nobody";

/// `ACCESS_ID_RE`, `^[a-z0-9][a-z0-9._-]{0,63}$`.
pub(crate) fn access_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    (1..=64).contains(&bytes.len())
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes[1..].iter().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-')
        })
}

/// `gbrain_access_norm_readers` for one entry: trimmed of ASCII spaces and ASCII lower-cased, a
/// bare or `member:` id reads as `member:<id>`, a `group:` id as itself; anything else is none.
fn norm_reader(raw: &str) -> Option<String> {
    let v = raw.trim_matches(' ').to_ascii_lowercase();
    if let Some(group) = v.strip_prefix("group:") {
        return access_id(group).then(|| v.clone());
    }
    let id = v.strip_prefix("member:").unwrap_or(&v);
    access_id(id).then(|| format!("member:{id}"))
}

/// `gbrain_access_readers(frontmatter)` (schema migration v282), the `page_readers` column: none
/// without a `readable_by` key; the sorted, distinct principals of a string or of a list of 1 to
/// 256 strings that all normalize; `['!nobody']` for any other value.
pub(crate) fn access_readers(frontmatter: &Map<String, Value>) -> Option<Vec<String>> {
    let value = frontmatter.get("readable_by")?;
    let items: Option<Vec<&str>> = match value {
        Value::String(one) => Some(vec![one.as_str()]),
        Value::Array(items) if (1..=256).contains(&items.len()) => {
            items.iter().map(Value::as_str).collect()
        }
        _ => None,
    };
    let readers: Option<Vec<String>> =
        items.and_then(|items| items.into_iter().map(norm_reader).collect());
    Some(match readers {
        Some(mut readers) => {
            readers.sort();
            readers.dedup();
            readers
        }
        None => vec![NOBODY.to_string()],
    })
}

/// The member-access part (`accessAllowedSql`) for `identity`: no readers of its own or readers
/// that name one of its principals (`readersAllowedSql`), no folder rule the caller does not
/// satisfy (`folderRulesAllowedSql` with an empty satisfied set) and no restricted origin. A
/// caller record's rendering reads its own coverage for the pending test, any other the store's
/// pending prefixes. With
/// `open` (the short form) a page that names readers or is stamped fails for any identity, and the
/// rest runs only when the store's flag is set: unset, no stored page names readers. The full form
/// also fails a page under a pending prefix, and with `derived` counts only the rules that cover
/// derived pages.
fn readers_allowed(
    read: &dyn KvRead,
    page: &PageRecord,
    identity: &[String],
    folders: FolderAccess<'_>,
    open: bool,
    derived: bool,
    owner_read: bool,
) -> Result<bool> {
    let pending = pending_covers(read, &page.source_id, &page.slug)?;
    let rules = page_rules(read, page, folders.record && pending)?;
    if open && (names_readers(page) || !restrictions_present(read)?) {
        return Ok(!names_readers(page) && rules.is_empty());
    }
    let folder_closed = if open {
        !rules.is_empty()
    } else if derived {
        !folders.satisfies_all(rules.iter().filter(|r| r.covers_derived))
    } else {
        !folders.satisfies_all(rules.iter())
    };
    if folder_closed || (!open && folders.covers(page)) || (!folders.record && pending) {
        return Ok(false);
    }
    if names_readers(page) && !readers_name(page, identity) {
        return Ok(false);
    }
    if plain_page(page) {
        return Ok(true);
    }
    let closed = if owner_read {
        origin_restricted_by(read, page, &|o| {
            Ok(pending_covers(read, &o.source_id, &o.slug)?
                || (names_readers(o) && !readers_name(o, identity))
                || !folders
                    .satisfies_all(stamped_rules(read, o)?.iter().filter(|r| r.covers_derived)))
        })?
    } else {
        origin_restricted_by(read, page, &|o| origin_closed(read, o))?
    };
    Ok(!closed)
}

/// The labelled-only conjunct (`labelledOnlySql` without lineage): the page's readers name one of `labelled.identity`
/// (`page_readers && identity`), or a folder rule stamped on it is in `labelled.satisfied_rule_ids`
/// (`folder_rule_ids && satisfied`). A page that names nobody and has no stamped rule is named by no one.
fn page_names_labelled(
    read: &dyn KvRead,
    page: &PageRecord,
    labelled: &LabelledOnly,
    record: bool,
) -> Result<bool> {
    if readers_name(page, &labelled.identity) {
        return Ok(true);
    }
    let kept = record && pending_covers(read, &page.source_id, &page.slug)?;
    Ok(page_rules(read, page, kept)?
        .iter()
        .any(|r| rule_satisfied(labelled, r)))
}

/// A page with no lineage to walk: its type is not atom, question, concept or event and it has no `derived_from` key
/// (the SQL guard `type IN (...) OR frontmatter ? 'derived_from'` of `lineageOriginAllowedSql` and `labelledOnlySql`).
fn plain_page(page: &PageRecord) -> bool {
    !matches!(
        page.page_type.as_str(),
        "atom" | "question" | "concept" | "event"
    ) && !page.frontmatter.contains_key("derived_from")
}

/// `labelledOnlySql(alias, access)` for a page read: the page names the caller ([`page_names_labelled`]), or, with
/// lineage, it is a derived page whose origins all do ([`labelled_origin_for`]).
fn page_labelled(
    read: &dyn KvRead,
    page: &PageRecord,
    labelled: &LabelledOnly,
    record: bool,
) -> Result<bool> {
    if page_names_labelled(read, page, labelled, record)? {
        return Ok(true);
    }
    Ok(labelled.lineage && !plain_page(page) && labelled_origin_for(read, page, labelled, record)?)
}

/// `labelledOnlySql('sp', access, false)`, the test a version snapshot gets of its live page: a folder rule the caller
/// satisfies covers it (the page's own readers do not label a version), or, with lineage, a derived page whose origins
/// all name the caller. `None` when the policy has no labelled-only conjunct.
pub(crate) fn live_labelled(
    read: &dyn KvRead,
    page: &PageRecord,
    policy: &PrivacyPolicy,
) -> Result<Option<bool>> {
    let Some(labelled) = &policy.labelled_only else {
        return Ok(None);
    };
    let kept = policy.caller_record && pending_covers(read, &page.source_id, &page.slug)?;
    let ruled = page_rules(read, page, kept)?
        .iter()
        .any(|r| rule_satisfied(labelled, r));
    Ok(Some(
        ruled
            || (labelled.lineage
                && !plain_page(page)
                && labelled_origin_for(read, page, labelled, policy.caller_record)?),
    ))
}

/// `COALESCE(folder_rule_ids && satisfied, false)` for one stamped rule.
fn rule_satisfied(labelled: &LabelledOnly, rule: &AccessRuleRecord) -> bool {
    labelled
        .satisfied_rule_ids
        .iter()
        .any(|id| id.split_once(':') == Some((rule.source_id.as_str(), rule.rule_id.as_str())))
}

/// `gbrain_access_origin_labelled_for(id, source_id, type, frontmatter, identity, satisfied)` (schema migration v308),
/// in its order: an atom's source page, a question's or synthesized concept's inputs, a Life Chronicle event's depth page,
/// then (not instead) the declared `derived_from` pages. Each branch that applies must pass, and at least one must apply;
/// an origin that is missing, a list that is empty or holds a null, or one origin that names someone else fails closed.
fn labelled_origin_for(
    read: &dyn KvRead,
    page: &PageRecord,
    labelled: &LabelledOnly,
    record: bool,
) -> Result<bool> {
    let fm = &page.frontmatter;
    let source = page.source_id.as_str();
    let mut found = false;
    if page.page_type == "atom" {
        if !every_origin(
            read,
            source,
            text(fm, "source_slug").as_deref(),
            labelled,
            record,
        )? {
            return Ok(false);
        }
        found = true;
    } else if page.page_type == "question"
        || (page.page_type == "concept" && text(fm, "synthesized_by").is_some())
    {
        let inputs = concept_inputs(read, page)?;
        if inputs.is_empty() {
            return Ok(false);
        }
        for input in &inputs {
            if page_names_labelled(read, input, labelled, record)? {
                continue;
            }
            let own_origin = input.page_type == "atom"
                && every_origin(
                    read,
                    &input.source_id,
                    text(&input.frontmatter, "source_slug").as_deref(),
                    labelled,
                    record,
                )?;
            if !own_origin {
                return Ok(false);
            }
        }
        found = true;
    } else if page.page_type == "event" && life_chronicle(page) {
        if !every_origin(
            read,
            source,
            chronicle_depth(page).as_deref(),
            labelled,
            record,
        )? {
            return Ok(false);
        }
        found = true;
    }
    if let Some(items) = declared_items(fm) {
        if items.is_empty() {
            return Ok(false);
        }
        for item in &items {
            if !every_origin(read, source, item.as_deref(), labelled, record)? {
                return Ok(false);
            }
        }
        found = true;
    }
    Ok(found)
}

/// One origin reference of the labelled walk: the pages it names ([`origin_slugs`]) exist, at least one, and each names
/// the caller. `NOT EXISTS (...) OR EXISTS (... AND NOT LABELLED)` returns false in the SQL; a missing slug (a NULL)
/// resolves to no page.
fn every_origin(
    read: &dyn KvRead,
    source_id: &str,
    slug: Option<&str>,
    labelled: &LabelledOnly,
    record: bool,
) -> Result<bool> {
    let Some(slug) = slug else {
        return Ok(false);
    };
    let mut found = false;
    for origin in origin_slugs(read, source_id, slug)? {
        if let Some(page) = read_page(read, source_id, &origin)? {
            if !page_names_labelled(read, &page, labelled, record)? {
                return Ok(false);
            }
            found = true;
        }
    }
    Ok(found)
}

/// The items the labelled walk reads from `derived_from` (`jsonb_array_elements_text` over a list, or over a one-element
/// list holding a string), each with one trailing `.md` removed (`regexp_replace(x, '\.md$', '')`). A JSON null item is
/// kept as `None`: SQL reads it as a NULL slug that names no page, so the walk fails closed on it (unlike
/// [`declared_slugs`], which drops it). `None` for a value that is neither a list nor a string.
fn declared_items(frontmatter: &Map<String, Value>) -> Option<Vec<Option<String>>> {
    let items: Vec<&Value> = match frontmatter.get("derived_from")? {
        Value::Array(items) => items.iter().collect(),
        one @ Value::String(_) => vec![one],
        _ => return None,
    };
    Some(
        items
            .into_iter()
            .map(|item| {
                jsonb_field_text(item)
                    .map(|s| s.strip_suffix(".md").map(str::to_string).unwrap_or(s))
            })
            .collect(),
    )
}

/// `labelledOnlyFactSql`: the fact sits on the caller's own member page ([`own_page_fact`]) or, with lineage on, on a provenance
/// page (the fact's source and `source_markdown_slug`, a soft-deleted page included, as the SQL has no `deleted_at` test) that
/// `labelledOnlySql` passes ([`page_labelled`]). With no such page the second arm is false, and `own` alone decides.
pub(crate) fn fact_labelled(
    read: &dyn KvRead,
    row: &FactRecord,
    labelled: &LabelledOnly,
    record: bool,
) -> Result<bool> {
    if own_page_fact(read, row, labelled)? {
        return Ok(true);
    }
    if !labelled.lineage {
        return Ok(false);
    }
    let Some(slug) = row.source_markdown_slug.as_deref() else {
        return Ok(false);
    };
    match read_page(read, &row.source_id, slug)? {
        Some(page) => page_labelled(read, &page, labelled, record),
        None => Ok(false),
    }
}

/// `labelledOnlyFactSql`'s own-page case: the fact sits on `memory/members/<member>` (the caller's own member page, in the
/// fact's source), and that page names `member:<member>`. No member, or a malformed one, reads as `FALSE`.
fn own_page_fact(read: &dyn KvRead, row: &FactRecord, labelled: &LabelledOnly) -> Result<bool> {
    let Some(member) = labelled.member.as_deref().filter(|m| access_id(m)) else {
        return Ok(false);
    };
    let own = format!("memory/members/{member}");
    if row.source_markdown_slug.as_deref() != Some(own.as_str()) {
        return Ok(false);
    }
    Ok(match read_page(read, &row.source_id, &own)? {
        Some(page) => readers_name(&page, &[format!("member:{member}")]),
        None => false,
    })
}

/// `page_readers && identity`: the page's readers name one of the principals.
fn readers_name(page: &PageRecord, identity: &[String]) -> bool {
    access_readers(&page.frontmatter)
        .is_some_and(|readers| readers.iter().any(|r| identity.contains(r)))
}

/// Whether the store's member-access flag (`access.restrictions_present`) is `'1'`.
fn restrictions_present(read: &dyn KvRead) -> Result<bool> {
    let key = keys::text(keys::CONFIG, &[RESTRICTIONS_PRESENT_KEY]);
    Ok(read.get(&key)?.as_deref() == Some(b"1".as_slice()))
}

/// The origin walk of `gbrain_access_origin_restricted(id, source_id, type, frontmatter)` (every caller,
/// `closes` = [`origin_closed`]) and of `gbrain_access_origin_hidden_for(...)` (an owner read, `closes` judges the
/// origin's readers by the reader's identity): whether an origin of the page closes it.
fn origin_restricted_by(
    read: &dyn KvRead,
    page: &PageRecord,
    closes: &dyn Fn(&PageRecord) -> Result<bool>,
) -> Result<bool> {
    let fm = &page.frontmatter;
    let source = page.source_id.as_str();
    let restricted = if page.page_type == "atom" {
        origin_where(
            read,
            source,
            fm.field_text("source_slug").as_deref(),
            closes,
        )?
    } else if page.page_type == "question"
        || (page.page_type == "concept" && text(fm, "synthesized_by").is_some())
    {
        let mut any = false;
        for input in concept_inputs(read, page)? {
            let origin = input.frontmatter.field_text("source_slug");
            if closes(&input)? || origin_where(read, &input.source_id, origin.as_deref(), closes)? {
                any = true;
                break;
            }
        }
        any
    } else if page.page_type == "event" && life_chronicle(page) {
        origin_where(read, source, chronicle_depth(page).as_deref(), closes)?
    } else {
        false
    };
    if restricted {
        return Ok(true);
    }
    for slug in declared_slugs(fm).unwrap_or_default() {
        if origin_where(read, source, Some(&slug), closes)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// `frontmatter ->> 'captured_via' LIKE 'life-chronicle:%'`.
pub(crate) fn life_chronicle(page: &PageRecord) -> bool {
    text(&page.frontmatter, "captured_via").is_some_and(|v| v.starts_with("life-chronicle:"))
}

/// `frontmatter -> 'event' ->> 'depth'`.
pub(crate) fn chronicle_depth(page: &PageRecord) -> Option<String> {
    page.frontmatter
        .get("event")
        .and_then(Value::as_object)
        .and_then(|event| event.get("depth"))
        .and_then(jsonb_field_text)
}

/// An origin claimant's `guarded` (`listOriginClaimants`): the page names readers, a folder rule is stamped on it,
/// the privacy part hides it, or a restricted origin closes it (`gbrain_access_origin_restricted`).
pub(crate) fn page_guarded(
    read: &dyn KvRead,
    page: &PageRecord,
    honor_aliases: bool,
) -> Result<bool> {
    Ok(names_readers(page)
        || !stamped_rules(read, page)?.is_empty()
        || !privacy_allows(read, page, honor_aliases)?
        || origin_restricted_by(read, page, &|o| origin_closed(read, o))?)
}

/// `privacyPartSql`: the page's own fields, its derived origin and its declared lineage.
pub(crate) fn privacy_allows(
    read: &dyn KvRead,
    page: &PageRecord,
    honor_aliases: bool,
) -> Result<bool> {
    Ok(snapshot_allows(page, honor_aliases)
        && !derived_origin_private(read, page, honor_aliases)?
        && !declared_lineage_private(read, page, honor_aliases)?)
}

/// `privateSnapshotFilterFragment`: `visibility` (an absent one is private on a derived page),
/// the `pinned_question` marker, and the privacy aliases of a page with no `visibility`.
pub(crate) fn snapshot_allows(page: &PageRecord, honor_aliases: bool) -> bool {
    snapshot_fields_allow(&page.page_type, &page.frontmatter, honor_aliases)
}

/// `privateSnapshotFilterFragment` over a row's type and frontmatter.
pub(crate) fn snapshot_fields_allow(
    page_type: &str,
    fm: &Map<String, Value>,
    honor_aliases: bool,
) -> bool {
    let visibility = text(fm, "visibility");
    let effective = visibility
        .as_deref()
        .unwrap_or(if derived_fields(page_type, fm) {
            "private"
        } else {
            "world"
        });
    effective != "private"
        && !fm.contains_key("pinned_question")
        && !(honor_aliases && visibility.is_none() && alias_private(fm))
}

/// `privacyAliasSql`: an alias value, trimmed of edge spaces and ASCII lower-cased, is private.
pub(crate) fn alias_private(frontmatter: &Map<String, Value>) -> bool {
    PRIVACY_ALIASES.iter().any(|(key, values)| {
        text(frontmatter, key).is_some_and(|v| {
            let v = v.trim_matches(EDGE_SPACE).to_ascii_lowercase();
            values.contains(&v.as_str())
        })
    })
}

/// `derivedOriginPrivateSql`: an atom whose origin page is private, a question or synthesized
/// concept with a private input, a Life Chronicle event whose origin is not visible.
fn derived_origin_private(
    read: &dyn KvRead,
    page: &PageRecord,
    honor_aliases: bool,
) -> Result<bool> {
    let source = page.source_id.as_str();
    if page.page_type == "atom" {
        let start = page
            .frontmatter
            .field_text("source_slug")
            .map(|name| (source.to_string(), name));
        return lineage_private(read, start.into_iter().collect(), honor_aliases);
    }
    if derived_page(page) {
        return Ok(concept_inputs_private(read, page)?
            || input_lineage_private(read, page, honor_aliases)?);
    }
    if page.page_type == "event" && life_chronicle(page) {
        let Some(depth) = chronicle_depth(page) else {
            return Ok(true);
        };
        return Ok(read_page(read, source, &depth)?.is_none()
            || lineage_private(read, vec![(source.to_string(), depth)], honor_aliases)?);
    }
    Ok(false)
}

/// The atom-origin probe (`src/core/persistence/atom-origin.ts`): a page explicitly private at
/// `source_slug`, at the slug its `rename` alias resolves to (`atomOriginSlugsSql`), or at a slug
/// `slug_rename_history` moved it to (`atomMovedOriginPrivateSql`, #8920).
fn atom_origin_private(read: &dyn KvRead, page: &PageRecord) -> Result<bool> {
    let source = page.source_id.as_str();
    // The kept digits, as `frontmatter ->> 'source_slug'` reads them (the doctor's lookup).
    let Some(slug) = page.frontmatter.field_text("source_slug") else {
        return Ok(false);
    };
    let mut slugs = vec![slug.clone()];
    if let Some(alias) = read_slug_alias(read, source, &slug)?
        && alias.notes.as_deref() == Some("rename")
    {
        slugs.push(alias.canonical_slug);
    }
    slugs.extend(renamed_to(read, source, &slug)?);
    any_page_where(read, source, &slugs, |p| Ok(explicitly_private(p)))
}

/// `conceptInputsPrivateSql`: an input of a synthesized concept or question, or that input's origin, is private.
fn concept_inputs_private(read: &dyn KvRead, page: &PageRecord) -> Result<bool> {
    for input in concept_inputs(read, page)? {
        let visibility = text(&input.frontmatter, "visibility");
        let default = if input.page_type == "atom" {
            "private"
        } else {
            "world"
        };
        if visibility.as_deref().unwrap_or(default) == "private"
            || atom_origin_private(read, &input)?
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// `hiddenBeforeLineageWalkSql`: a page one step back is labelled private: one `derived_from` names, an atom's origin, a
/// synthesized page's input, or an event's meeting page, which is also hidden when it is missing or names one.
pub(crate) fn hidden_one_step(
    read: &dyn KvRead,
    page: &PageRecord,
    honor_aliases: bool,
) -> Result<bool> {
    let names_private = |page: &PageRecord| -> Result<bool> {
        let names: Vec<String> = declared_names(&page.frontmatter)
            .unwrap_or_default()
            .into_iter()
            .map(|name| name.strip_suffix(".md").map(str::to_string).unwrap_or(name))
            .collect();
        any_page_where(read, &page.source_id, &names, |p| Ok(explicitly_private(p)))
    };
    if names_private(page)? {
        return Ok(true);
    }
    if page.page_type == "atom" {
        return atom_origin_private(read, page);
    }
    if derived_page(page) {
        return concept_inputs_private(read, page);
    }
    if page.page_type == "event" && life_chronicle(page) {
        let meeting = match chronicle_depth(page) {
            Some(depth) => read_page(read, &page.source_id, &depth)?,
            None => None,
        };
        return Ok(match meeting {
            Some(meeting) => !snapshot_allows(&meeting, honor_aliases) || names_private(&meeting)?,
            None => true,
        });
    }
    Ok(false)
}

/// `LINEAGE_NAME_LIMIT`: the names a lineage may lead through before the page is private.
const LINEAGE_NAME_LIMIT: usize = 10_000;

/// `declaredLineagePrivateSql`: a page `derived_from` names has a private lineage.
fn declared_lineage_private(
    read: &dyn KvRead,
    page: &PageRecord,
    honor_aliases: bool,
) -> Result<bool> {
    lineage_private(read, declared_pairs(page), honor_aliases)
}

/// The names of `declaredOriginNamesSql`, each in the page's own source.
fn declared_pairs(page: &PageRecord) -> Vec<(String, String)> {
    declared_names(&page.frontmatter)
        .unwrap_or_default()
        .into_iter()
        .map(|slug| (page.source_id.clone(), slug))
        .collect()
}

/// `conceptInputNamesSql`: the source and slug of each of the page's inputs, in any source.
fn input_names(read: &dyn KvRead, page: &PageRecord) -> Result<Vec<(String, String)>> {
    Ok(concept_inputs(read, page)?
        .into_iter()
        .map(|input| (input.source_id, input.slug))
        .collect())
}

/// `gbrain_concept_lineage_private`: an input of the page, in any source, has a private lineage.
fn input_lineage_private(
    read: &dyn KvRead,
    page: &PageRecord,
    honor_aliases: bool,
) -> Result<bool> {
    lineage_private(read, input_names(read, page)?, honor_aliases)
}

/// `lineageWalkSql`: a page the names in `next` lead to is private: by its own fields, by an input (a synthesized
/// concept or question), or by a missing meeting page (a Life Chronicle event). The walk follows each name to the pages
/// a rename moved it to, then to that page's own origins, all in the page's own source but for a synthesized page's
/// inputs. A name that ends in `.md` also stands for the slug without it. A name (source, slug) is read once, so a loop ends; a lineage past [`LINEAGE_NAME_LIMIT`] names is private.
fn lineage_private(
    read: &dyn KvRead,
    mut next: Vec<(String, String)>,
    honor_aliases: bool,
) -> Result<bool> {
    let mut seen: std::collections::HashSet<(String, String)> = std::collections::HashSet::new();
    while let Some((source, slug)) = next.pop() {
        if !seen.insert((source.clone(), slug.clone())) {
            continue;
        }
        if seen.len() > LINEAGE_NAME_LIMIT {
            return Ok(true);
        }
        if let Some(origin) = read_page(read, &source, &slug)? {
            if !snapshot_allows(&origin, honor_aliases)
                || (origin.page_type != "atom"
                    && derived_page(&origin)
                    && concept_inputs_private(read, &origin)?)
            {
                return Ok(true);
            }
            if origin.page_type == "event" && life_chronicle(&origin) {
                match chronicle_depth(&origin) {
                    Some(depth) if read_page(read, &source, &depth)?.is_some() => {
                        next.push((source.clone(), depth))
                    }
                    _ => return Ok(true),
                }
            }
            if origin.page_type == "atom" {
                next.extend(
                    origin
                        .frontmatter
                        .field_text("source_slug")
                        .map(|name| (source.clone(), name)),
                );
            }
            if derived_page(&origin) {
                next.extend(input_names(read, &origin)?);
            }
            next.extend(declared_pairs(&origin));
        }
        if let Some(alias) = read_slug_alias(read, &source, &slug)?
            && alias.notes.as_deref() == Some("rename")
        {
            next.push((source.clone(), alias.canonical_slug));
        }
        if let Some(stem) = slug.strip_suffix(".md") {
            next.push((source.clone(), stem.to_string()));
        }
        next.extend(
            renamed_to(read, &source, &slug)?
                .into_iter()
                .map(|to| (source.clone(), to)),
        );
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Store;
    use crate::access_rules::{AccessRuleRecord, PendingCoverageRecord};
    use crate::pages::{PageInput, PutPageOptions};
    use crate::test_support::store;
    use serde_json::{Map, Value, json};

    /// A labelled-only policy hides an edition that no reader names unless its live page is labelled for the caller; an edition that
    /// names readers none of which is the caller stays hidden whatever its live page; a policy with no labelled-only terms hides
    /// by the version's own fields alone.
    #[test]
    fn an_edition_under_a_labelled_only_policy_needs_its_own_name_or_a_labelled_live_page() {
        let policy: PrivacyPolicy = serde_json::from_value(json!({
            "honorAliases": true, "entityPrivacy": true, "identity": ["member:carol-example"],
            "labelledOnly": { "identity": ["member:carol-example", "carol-example"] },
        }))
        .unwrap();
        let page = put(&store(), "notes/edition");
        let fm = |value: Value| value.as_object().unwrap().clone();
        let none = fm(json!({}));
        let names_carol = fm(json!({ "readable_by": ["member:carol-example"] }));
        let names_dana = fm(json!({ "readable_by": ["member:dana-example"] }));
        let hidden = |fm: &Map<String, Value>, live: Option<bool>| {
            edition_hidden(&page, "note", fm, &policy, live)
        };
        assert!(
            hidden(&none, Some(false)),
            "no reader names it and the live page is not labelled"
        );
        assert!(
            !hidden(&none, Some(true)),
            "the live page is labelled for the caller"
        );
        assert!(
            !hidden(&names_carol, Some(false)),
            "the edition names the caller"
        );
        assert!(
            hidden(&names_dana, Some(true)),
            "an edition that names another reader alone"
        );
        let plain = PrivacyPolicy {
            labelled_only: None,
            ..policy.clone()
        };
        assert!(
            !edition_hidden(&page, "note", &none, &plain, None),
            "no labelled-only terms: the version's own fields judge"
        );
    }

    fn readers(value: Value) -> Option<Vec<String>> {
        let mut frontmatter = Map::new();
        frontmatter.insert("readable_by".to_string(), value);
        access_readers(&frontmatter)
    }

    fn put(store: &Store, slug: &str) -> PageRecord {
        let input = PageInput {
            page_type: "note".into(),
            title: slug.into(),
            compiled_truth: "body".into(),
            ..PageInput::default()
        };
        store
            .put_page(slug, &input, &PutPageOptions::default())
            .unwrap();
        let read = store.read().unwrap();
        read_page(&*read, "default", slug).unwrap().unwrap()
    }

    fn rule(id: &str, prefix: &str, covers_derived: bool) -> AccessRuleRecord {
        AccessRuleRecord {
            source_id: "default".into(),
            rule_id: id.into(),
            prefix: prefix.into(),
            readable_by: vec!["member:alice-example".into()],
            revision: 1,
            covers_derived,
            created_by: None,
        }
    }

    fn items(frontmatter: Value) -> Option<Vec<Option<String>>> {
        declared_items(frontmatter.as_object().unwrap())
    }

    /// The labelled walk reads `derived_from` as `jsonb_array_elements_text` does: a null item stays an item (it names no
    /// page, so the walk fails closed), one `.md` goes, and a value that is not a list or a string is no branch.
    #[test]
    fn declared_items_keep_a_null_item_and_strip_one_md() {
        let some = |s: &str| Some(s.to_string());
        assert_eq!(items(json!({})), None);
        assert_eq!(items(json!({"derived_from": null})), None);
        assert_eq!(items(json!({"derived_from": 5})), None);
        assert_eq!(items(json!({"derived_from": {"a": 1}})), None);
        assert_eq!(items(json!({"derived_from": []})), Some(vec![]));
        assert_eq!(
            items(json!({"derived_from": "a/b.md"})),
            Some(vec![some("a/b")])
        );
        assert_eq!(
            items(json!({"derived_from": "a/b.md.md"})),
            Some(vec![some("a/b.md")])
        );
        assert_eq!(items(json!({"derived_from": ".md"})), Some(vec![some("")]));
        assert_eq!(
            items(json!({"derived_from": ["a.md", null, "b", 7]})),
            Some(vec![some("a"), None, some("b"), some("7")])
        );
        // `declared_slugs`, the privacy walk's reader, drops the null: it must not be used for the labelled walk.
        assert_eq!(
            declared_slugs(json!({"derived_from": ["a.md", null]}).as_object().unwrap()),
            Some(vec!["a".to_string()])
        );
    }

    #[test]
    fn a_page_with_no_lineage_to_walk_is_plain() {
        let store = store();
        let base = put(&store, "notes/base");
        let plain = |page_type: &str, frontmatter: Value| {
            let mut page = base.clone();
            page.page_type = page_type.into();
            page.frontmatter = frontmatter.as_object().unwrap().clone().into();
            plain_page(&page)
        };
        assert!(plain("note", json!({})));
        assert!(plain("note", json!({"source_slug": "x"})));
        for kind in ["atom", "question", "concept", "event"] {
            assert!(!plain(kind, json!({})), "{kind}");
        }
        assert!(!plain("note", json!({"derived_from": null})));
    }

    #[test]
    fn folder_rules_and_pending_prefixes_hide_pages_from_every_served_caller() {
        let store = store();
        let open_page = put(&store, "notes/open");
        let private = put(&store, "private/diary");
        let raw = put(&store, "raw/log");
        let queued = put(&store, "queued/plan");
        store.put_access_policy_state("default").unwrap();
        store
            .put_access_rule(rule("private", "private/", true))
            .unwrap();
        store.put_access_rule(rule("raw", "raw/", false)).unwrap();
        store
            .put_access_pending_coverage(PendingCoverageRecord {
                source_id: "default".into(),
                prefix: "queued/".into(),
                reason: "pending".into(),
                revision: None,
                detail: None,
            })
            .unwrap();
        let read = store.read().unwrap();
        let identity = ["member:alice-example".to_string()];
        let allowed = |page: &PageRecord, open: bool, derived: bool| {
            readers_allowed(
                &*read,
                page,
                &identity,
                FolderAccess::default(),
                open,
                derived,
                false,
            )
            .unwrap()
        };
        assert!(allowed(&open_page, false, false) && allowed(&open_page, true, false));
        for open in [false, true] {
            assert!(
                !allowed(&private, open, false),
                "a rule's reader is not served its satisfaction"
            );
            assert!(!allowed(&raw, open, false));
        }
        assert!(!allowed(&queued, false, false));
        // A caller record's rendering reads only its own coverage: a prefix the store holds pending
        // but the record does not name hides nothing (`coverageSql` inside a record).
        let record = |coverage: &[FolderCoverage]| {
            readers_allowed(
                &*read,
                &queued,
                &identity,
                FolderAccess {
                    satisfied: &[],
                    coverage,
                    record: true,
                },
                false,
                false,
                false,
            )
            .unwrap()
        };
        assert!(record(&[]));
        assert!(!record(&[FolderCoverage {
            source_id: queued.source_id.clone(),
            prefix: String::new(),
        }]));
        // As a fact's origin a raw-only rule does not count; a derived-covering rule does.
        assert!(allowed(&raw, false, true));
        assert!(!allowed(&private, false, true));
        assert!(origin_closed(&*read, &private).unwrap());
        assert!(!origin_closed(&*read, &raw).unwrap());
        assert!(origin_closed(&*read, &queued).unwrap());
        assert!(!origin_closed(&*read, &open_page).unwrap());
    }

    #[test]
    fn a_page_stamped_with_a_removed_rule_stays_hidden_until_the_restamp() {
        use crate::access_policy::{AccessRuleChanges, AccessRuleInsert};
        let store = store();
        let stamped = put(&store, "scope/diary");
        let open_page = put(&store, "notes/open");
        store.put_access_policy_state("default").unwrap();
        let change = |insert: Vec<AccessRuleInsert>, remove: &[&str], revision: i64| {
            store
                .apply_access_rule_changes(
                    "default",
                    &AccessRuleChanges {
                        remove: remove.iter().map(|r| r.to_string()).collect(),
                        insert,
                        pending: Vec::new(),
                        revision,
                        actor: "local:test".into(),
                    },
                )
                .unwrap();
        };
        change(
            vec![AccessRuleInsert {
                rule_id: "scope".into(),
                prefix: "scope/".into(),
                readable_by: vec!["member:bob-example".into()],
                covers_derived: true,
            }],
            &[],
            1,
        );
        store.finish_access_restamp("default").unwrap();
        let identity = ["member:alice-example".to_string()];
        let judge = || {
            let read = store.read().unwrap();
            let rules = stamped_rules(&*read, &stamped).unwrap();
            let allowed = readers_allowed(
                &*read,
                &stamped,
                &identity,
                FolderAccess::default(),
                false,
                false,
                false,
            )
            .unwrap();
            let short = names_no_readers_or_rules(&*read, &stamped).unwrap();
            let closed = origin_closed(&*read, &stamped).unwrap();
            let open_rules = stamped_rules(&*read, &open_page).unwrap();
            (
                rules.into_iter().map(|r| r.rule_id).collect::<Vec<_>>(),
                allowed,
                short,
                closed,
                open_rules.is_empty(),
            )
        };
        // The live rule covers the page and the restamp kept its id: the live rule is the only one.
        assert_eq!(
            judge(),
            (vec!["scope".to_string()], false, false, true, true)
        );
        // The rule is removed and nothing restamped: the kept id names a rule that is gone, which
        // no caller satisfies and which closes the origin tests, as `folder_rule_ids` does in SQL.
        change(Vec::new(), &["scope"], 2);
        assert_eq!(
            judge(),
            (vec!["scope".to_string()], false, false, true, true)
        );
        // The restamp drops the kept id: the page is open again, and the open page was never held.
        store.finish_access_restamp("default").unwrap();
        assert_eq!(judge(), (Vec::new(), true, true, false, true));
    }

    #[test]
    fn a_reader_a_rule_names_is_served_the_folder_unless_its_record_covers_the_prefix() {
        let store = store();
        let private = put(&store, "private/diary");
        let raw = put(&store, "raw/log");
        store.put_access_policy_state("default").unwrap();
        store
            .put_access_rule(rule("private", "private/", true))
            .unwrap();
        store.put_access_rule(rule("raw", "raw/", false)).unwrap();
        let read = store.read().unwrap();
        let identity = ["member:alice-example".to_string()];
        let satisfied = ["default:private".to_string()];
        let coverage = [FolderCoverage {
            source_id: "default".into(),
            prefix: "private/".into(),
        }];
        let bad = [FolderCoverage {
            source_id: "default".into(),
            prefix: "../x".into(),
        }];
        let allowed = |page: &PageRecord, folders: FolderAccess<'_>, open: bool, derived: bool| {
            readers_allowed(&*read, page, &identity, folders, open, derived, false).unwrap()
        };
        let named = FolderAccess {
            satisfied: &satisfied,
            coverage: &[],
            record: false,
        };
        assert!(allowed(&private, named, false, false));
        assert!(
            !allowed(&raw, named, false, false),
            "an unsatisfied rule still closes its folder"
        );
        assert!(
            !allowed(&private, named, true, false),
            "the short form passes no stamped page"
        );
        assert!(allowed(&private, named, false, true));
        assert!(allowed(&raw, FolderAccess::default(), false, true));
        let covered = FolderAccess {
            satisfied: &satisfied,
            coverage: &coverage,
            record: false,
        };
        assert!(!allowed(&private, covered, false, false));
        let invalid = FolderAccess {
            satisfied: &satisfied,
            coverage: &bad,
            record: false,
        };
        assert!(!allowed(&private, invalid, false, false));
        let policy = PrivacyPolicy {
            identity: identity.to_vec(),
            satisfied_rule_ids: satisfied.to_vec(),
            owner_only: OwnerOnlyForm::Off,
            ..PrivacyPolicy::default()
        };
        assert!(!page_hidden(&*read, &private, &policy).unwrap());
        // A provenance page judged by the empty identity takes no satisfied rule (`satisfiedFor`).
        assert!(
            !member_access_allows(
                &*read,
                &private,
                &[],
                &policy,
                false,
                &super::OwnerOnlySources::read(&*read).unwrap()
            )
            .unwrap()
        );
    }

    #[test]
    fn access_readers_normalizes_as_gbrain_access_readers() {
        assert_eq!(access_readers(&Map::new()), None);
        assert_eq!(
            readers(json!([
                "bob-example",
                " Member:Alice-Example ",
                "group:team-a",
                "bob-example"
            ])),
            Some(vec![
                "group:team-a".to_string(),
                "member:alice-example".to_string(),
                "member:bob-example".to_string(),
            ])
        );
        assert_eq!(
            readers(json!("group:team-a")),
            Some(vec!["group:team-a".to_string()])
        );
        let nobody = Some(vec!["!nobody".to_string()]);
        for bad in [
            json!([]),
            json!([42]),
            json!(["alice-example", "not valid!"]),
            json!(null),
            json!({"a": 1}),
            json!(["group:"]),
            json!(["-alice"]),
            json!([format!("a{}", "b".repeat(64))]),
            Value::Array(vec![json!("a"); 257]),
        ] {
            assert_eq!(readers(bad), nobody);
        }
        assert_eq!(
            readers(json!([format!("a{}", "b".repeat(63))])).map(|r| r[0].len()),
            Some("member:".len() + 64)
        );
    }

    /// The owner-only contract reads an absent `ownerOnly` as `closed`. The folder-rule filter has
    /// no policy field: it reads the store's rules, and `member_access_allows` ANDs it with the
    /// owner-only test, so a policy with every defaulted field missing still hides a
    /// folder-restricted page, and an open owner-only form does not reopen it.
    #[test]
    fn a_policy_missing_its_defaulted_fields_still_hides_a_folder_restricted_page() {
        use super::{PrivacyPolicy, page_hidden};
        use crate::owner_only::OwnerOnlyForm;
        let store = store();
        let open_page = put(&store, "notes/open");
        let private = put(&store, "private/diary");
        store.put_access_policy_state("default").unwrap();
        store
            .put_access_rule(rule("private", "private/", true))
            .unwrap();
        let read = store.read().unwrap();
        let minimal: PrivacyPolicy =
            serde_json::from_str(r#"{"honorAliases":false,"entityPrivacy":false}"#).unwrap();
        assert_eq!(minimal.owner_only, OwnerOnlyForm::Closed);
        assert!(!minimal.open && minimal.identity.is_empty());
        assert!(page_hidden(&*read, &private, &minimal).unwrap());
        assert!(!page_hidden(&*read, &open_page, &minimal).unwrap());
        for form in ["off", "fn", "closed"] {
            let named: PrivacyPolicy = serde_json::from_str(&format!(
                r#"{{"honorAliases":false,"entityPrivacy":false,"identity":["member:alice-example"],"ownerOnly":"{form}","open":true}}"#
            ))
            .unwrap();
            assert!(
                page_hidden(&*read, &private, &named).unwrap(),
                "owner-only form {form} must not reopen a folder-restricted page"
            );
            assert!(!page_hidden(&*read, &open_page, &named).unwrap());
        }
    }

    /// The owner-only rules of `privateProvenanceFilterUnderPolicy` (its last term, `ownerOnlyFactAllowedSql`, and the
    /// provenance page judged by the member-access test): a fact held in an owner-only source, a fact whose provenance
    /// page is one, and (closed form) every fact while the brain holds an owner-only source are hidden.
    #[test]
    fn a_fact_of_an_owner_only_source_or_its_page_is_hidden() {
        let store = crate::test_support::store();
        let source = |id: &str, config: Value| {
            let input: crate::sources::SourceInput =
                serde_json::from_value(json!({ "id": id, "config": config })).unwrap();
            store.upsert_source(&input).unwrap();
        };
        let put_in = |source_id: &str, slug: &str| {
            let input: crate::pages::PageInput = serde_json::from_value(json!({
                "type": "note", "title": slug, "compiled_truth": "heron", "timeline": "", "frontmatter": {},
            }))
            .unwrap();
            let options = crate::pages::PutPageOptions {
                source_id: Some(source_id.to_string()),
                ..Default::default()
            };
            store.put_page(slug, &input, &options).unwrap();
        };
        let fact = |source_id: &str, slug: Option<&str>| FactRecord {
            source_id: source_id.to_string(),
            source_markdown_slug: slug.map(str::to_string),
            ..Default::default()
        };
        let hidden = |form: OwnerOnlyForm, row: &FactRecord| {
            let read = store.read().unwrap();
            let policy = PrivacyPolicy {
                honor_aliases: true,
                entity_privacy: true,
                owner_only: form,
                ..Default::default()
            };
            hidden_by_private_provenance(&*read, row, &policy).unwrap()
        };
        put_in("default", "notes/open");
        let open = fact("default", Some("notes/open"));
        let bare = fact("default", None);
        // With no owner-only source nothing is hidden, in either form.
        for form in [OwnerOnlyForm::Fn, OwnerOnlyForm::Closed] {
            assert!(!hidden(form, &open) && !hidden(form, &bare));
        }
        source("vault", json!({ "owner_only": true }));
        put_in("vault", "notes/vault");
        let in_vault = fact("vault", Some("notes/vault"));
        // A fact held in an owner-only source is hidden, with or without a provenance page.
        assert!(hidden(OwnerOnlyForm::Fn, &in_vault));
        assert!(hidden(OwnerOnlyForm::Fn, &fact("vault", None)));
        // A fact in an open source is not, whatever the other sources hold.
        assert!(!hidden(OwnerOnlyForm::Fn, &open) && !hidden(OwnerOnlyForm::Fn, &bare));
        // The closed form hides every fact while the brain holds an owner-only source.
        assert!(hidden(OwnerOnlyForm::Closed, &open) && hidden(OwnerOnlyForm::Closed, &bare));
        // Once the brain has held owner-only data (a mark), the closed form keeps hiding every fact after the source
        // stops being owner-only, as SQL's held flag does; the lineage form hides only the marked rows.
        store.delete_page("notes/vault", Some("vault")).unwrap();
        source("vault", json!({}));
        assert!(hidden(OwnerOnlyForm::Closed, &open) && hidden(OwnerOnlyForm::Closed, &bare));
        assert!(!hidden(OwnerOnlyForm::Fn, &open) && !hidden(OwnerOnlyForm::Fn, &in_vault));
    }

    /// `privateEntityFilterForCaller`'s keyed arm (GBRA-574): a bare name key is covered by the privacy
    /// of the page at `<dir>/<key>` in each name-key directory, as a slugged entity is by its own page.
    #[test]
    fn a_bare_entity_key_is_hidden_by_its_private_directory_page() {
        let store = crate::test_support::store();
        let put = |slug: &str, frontmatter: Value| {
            let input: crate::pages::PageInput = serde_json::from_value(json!({
                "type": "person", "title": slug, "compiled_truth": "body", "timeline": "", "frontmatter": frontmatter,
            }))
            .unwrap();
            store.put_page(slug, &input, &Default::default()).unwrap();
        };
        put("people/alice-example", json!({ "visibility": "private" }));
        put("companies/acme-example", json!({}));
        put("notes/alice-example", json!({ "visibility": "private" }));
        let fact = |entity: &str| FactRecord {
            source_id: "default".into(),
            entity_slug: Some(entity.into()),
            visibility: "world".into(),
            ..Default::default()
        };
        let hidden = |row: &FactRecord| {
            let read = store.read().unwrap();
            let policy = PrivacyPolicy {
                honor_aliases: true,
                entity_privacy: true,
                owner_only: OwnerOnlyForm::Fn,
                ..Default::default()
            };
            hidden_by_private_provenance(&*read, row, &policy).unwrap()
        };
        assert!(hidden(&fact("alice-example")));
        assert!(hidden(&fact("people/alice-example")));
        assert!(!hidden(&fact("acme-example")));
        // Only the name-key directories cover a bare key; a slugged key is judged by its own page only.
        assert!(!hidden(&fact("bob-example")));
        assert!(!hidden(&fact("notes/bob-example")));
    }

    /// `ownerReadPolicyFragment` and `readPolicyFragment` for an owner bound to `member:alice-example` (`owner_reads_page`):
    /// the owner's lineage test is identity-aware where the every-caller one closes any origin that names readers.
    #[test]
    fn an_owner_bound_to_a_member_reads_the_pages_its_identity_and_rules_open() {
        let store = store();
        let put_as = |slug: &str, page_type: &str, frontmatter: Value| {
            let input: PageInput = serde_json::from_value(json!({
                "type": page_type, "title": slug, "compiled_truth": "body", "frontmatter": frontmatter,
            }))
            .unwrap();
            store
                .put_page(slug, &input, &PutPageOptions::default())
                .unwrap();
        };
        put_as("notes/open", "note", json!({}));
        put_as(
            "notes/alice",
            "note",
            json!({ "readable_by": ["member:alice-example"] }),
        );
        put_as(
            "notes/bob",
            "note",
            json!({ "readable_by": ["member:bob-example"] }),
        );
        put_as("notes/private", "note", json!({ "visibility": "private" }));
        put_as(
            "notes/aliased",
            "note",
            json!({ "confidentiality": "secret" }),
        );
        for (slug, origin) in [
            ("atoms/of-alice", "notes/alice"),
            ("atoms/of-bob", "notes/bob"),
            ("atoms/of-open", "notes/open"),
        ] {
            put_as(
                slug,
                "atom",
                json!({ "visibility": "world", "source_slug": origin }),
            );
        }
        put_as(
            "notes/declares-alice",
            "note",
            json!({ "derived_from": ["notes/alice"] }),
        );
        put_as(
            "notes/declares-bob",
            "note",
            json!({ "derived_from": ["notes/bob.md"] }),
        );
        put_as("notes/filed", "note", json!({}));
        put_as("raw/log", "note", json!({}));
        put_as(
            "atoms/of-filed",
            "atom",
            json!({ "visibility": "world", "source_slug": "notes/filed" }),
        );
        put_as(
            "atoms/of-raw",
            "atom",
            json!({ "visibility": "world", "source_slug": "raw/log" }),
        );
        store.put_access_policy_state("default").unwrap();
        store
            .put_access_rule(rule("filed", "notes/filed", true))
            .unwrap();
        store.put_access_rule(rule("raw", "raw/", false)).unwrap();
        let policy = |satisfied: &[&str], honor_aliases: bool| PrivacyPolicy {
            honor_aliases,
            entity_privacy: true,
            identity: vec!["member:alice-example".into()],
            satisfied_rule_ids: satisfied.iter().map(|s| s.to_string()).collect(),
            owner_only: OwnerOnlyForm::Off,
            ..Default::default()
        };
        let reads = |slug: &str, policy: &PrivacyPolicy| {
            let read = store.read().unwrap();
            let page = read_page(&*read, "default", slug).unwrap().unwrap();
            owner_reads_page(&*read, &page, policy).unwrap()
        };
        let none = policy(&[], true);
        assert!(reads("notes/open", &none));
        // The page's own readers: named, or another member's.
        assert!(reads("notes/alice", &none));
        assert!(!reads("notes/bob", &none));
        assert!(!reads("notes/private", &none));
        // A privacy alias counts unless the operator turned `visibility.honor_aliases` off.
        assert!(!reads("notes/aliased", &none));
        assert!(reads("notes/aliased", &policy(&[], false)));
        // Lineage: the owner's test (`gbrain_access_origin_hidden_for`) closes an origin to a reader its readers do
        // not name, where the every-caller test (`gbrain_access_origin_restricted`) closes any origin that names readers.
        // The member read rule that follows keeps the every-caller test, so a derivative of a page that names readers
        // is not reached by any owner; the owner's own test stands alone when it is judged by itself.
        let identity = ["member:alice-example".to_string()];
        let lineage = |slug: &str, satisfied: &[&str]| {
            let satisfied: Vec<String> = satisfied.iter().map(|s| s.to_string()).collect();
            let read = store.read().unwrap();
            let page = read_page(&*read, "default", slug).unwrap().unwrap();
            let folders = FolderAccess {
                satisfied: &satisfied,
                coverage: &[],
                record: false,
            };
            let by = |owner_read| {
                readers_allowed(&*read, &page, &identity, folders, false, false, owner_read)
                    .unwrap()
            };
            (by(true), by(false))
        };
        assert_eq!(lineage("atoms/of-open", &[]), (true, true));
        assert_eq!(lineage("atoms/of-alice", &[]), (true, false));
        assert_eq!(lineage("atoms/of-bob", &[]), (false, false));
        assert_eq!(lineage("notes/declares-alice", &[]), (true, false));
        assert_eq!(lineage("notes/declares-bob", &[]), (false, false));
        assert_eq!(lineage("atoms/of-filed", &[]), (false, false));
        assert_eq!(lineage("atoms/of-filed", &["default:filed"]), (true, false));
        assert_eq!(lineage("atoms/of-raw", &[]), (true, true));
        assert!(reads("atoms/of-open", &none));
        assert!(!reads("atoms/of-alice", &none));
        assert!(!reads("atoms/of-bob", &none));
        assert!(!reads("notes/declares-alice", &none));
        assert!(!reads("notes/declares-bob", &none));
        // A folder rule keeps its page to a reader that satisfies it, and a rule that covers derived pages
        // keeps its lineage too; a raw-only rule keeps the page but not what derives from it.
        assert!(!reads("notes/filed", &none));
        assert!(reads("notes/filed", &policy(&["default:filed"], true)));
        assert!(!reads("notes/filed", &policy(&["default:other"], true)));
        assert!(!reads("atoms/of-filed", &none));
        // (the member read rule's every-caller lineage still closes it to the owner that satisfies the rule)
        assert!(!reads("atoms/of-filed", &policy(&["default:filed"], true)));
        assert!(!reads("raw/log", &none));
        assert!(reads("atoms/of-raw", &none));
        assert!(reads("raw/log", &policy(&["default:raw"], true)));
        // A pending prefix reads as nobody for the page and for its lineage.
        store
            .put_access_pending_coverage(PendingCoverageRecord {
                source_id: "default".into(),
                prefix: "notes/open".into(),
                reason: "pending".into(),
                revision: None,
                detail: None,
            })
            .unwrap();
        assert!(!reads("notes/open", &none));
        assert!(!reads("atoms/of-open", &none));
        // Inside a caller record the record's coverage is the whole pending test (`coverageSql`), for both rules: a
        // prefix the store holds pending that the record does not name hides the page itself, but not its lineage,
        // which `gbrain_access_pending_covers` reads live.
        let record = |coverage: &[(&str, &str)]| PrivacyPolicy {
            caller_record: true,
            folder_coverage: coverage
                .iter()
                .map(|(source_id, prefix)| FolderCoverage {
                    source_id: source_id.to_string(),
                    prefix: prefix.to_string(),
                })
                .collect(),
            ..policy(&[], true)
        };
        assert!(reads("notes/open", &record(&[])));
        assert!(!reads("atoms/of-open", &record(&[])));
        assert!(!reads("notes/open", &record(&[("default", "notes/")])));
        assert!(reads("notes/alice", &record(&[("default", "other/")])));
        assert!(!reads("notes/alice", &record(&[("default", "")])));
    }

    /// `owner_reads_page` ends with the member-access test of `readPolicyFragment` in the policy's form: the short form
    /// (`open`) fails a page that names readers whatever the identity, and the owner-only forms hide an owner-only page.
    #[test]
    fn the_member_read_rule_of_an_owner_follows_the_policys_form() {
        let store = store();
        let put_as = |slug: &str, frontmatter: Value| {
            let input: PageInput = serde_json::from_value(json!({
                "type": "note", "title": slug, "compiled_truth": "body", "frontmatter": frontmatter,
            }))
            .unwrap();
            store
                .put_page(slug, &input, &PutPageOptions::default())
                .unwrap();
        };
        put_as(
            "notes/alice",
            json!({ "readable_by": ["member:alice-example"] }),
        );
        put_as("notes/open", json!({}));
        let policy = |open: bool, owner_only: OwnerOnlyForm| PrivacyPolicy {
            honor_aliases: true,
            entity_privacy: true,
            identity: vec!["member:alice-example".into()],
            owner_only,
            open,
            ..Default::default()
        };
        let reads = |slug: &str, policy: &PrivacyPolicy| {
            let read = store.read().unwrap();
            let page = read_page(&*read, "default", slug).unwrap().unwrap();
            owner_reads_page(&*read, &page, policy).unwrap()
        };
        assert!(reads("notes/alice", &policy(false, OwnerOnlyForm::Off)));
        assert!(!reads("notes/alice", &policy(true, OwnerOnlyForm::Off)));
        assert!(reads("notes/open", &policy(true, OwnerOnlyForm::Off)));
        // Every page is hidden in the closed form while the brain holds an owner-only source.
        store
            .upsert_source(&crate::sources::SourceInput {
                id: "vault".into(),
                name: Some("vault".into()),
                config: Some(serde_json::from_value(json!({ "owner_only": true })).unwrap()),
                ..Default::default()
            })
            .unwrap();
        assert!(reads("notes/open", &policy(false, OwnerOnlyForm::Fn)));
        assert!(!reads("notes/open", &policy(false, OwnerOnlyForm::Closed)));
        assert!(reads("notes/open", &policy(false, OwnerOnlyForm::Off)));
    }

    /// `provenance_judge` for each page kind (row 32e-b-4): the caller's own member page, another member's page and any other page,
    /// under the lineage case of the first fact form, the plain provenance part of the second, and no lineage at all.
    #[test]
    fn the_provenance_judge_follows_the_lineage_form() {
        let policy = |lineage: Option<bool>, owner_read: bool| PrivacyPolicy {
            identity: vec!["member:dana-example".into()],
            member_page: Some("memory/members/dana-example".into()),
            owner_read,
            provenance_lineage: lineage,
            ..Default::default()
        };
        let own = "memory/members/dana-example";
        let other_member = "memory/members/bob-example";
        let ordinary = "notes/page";
        let identity = ["member:dana-example".to_string()];
        let judged = |p: &PrivacyPolicy, slug: &str| {
            let (who, owner_read) = provenance_judge(p, slug);
            (who.to_vec(), owner_read)
        };
        // The lineage case: own page by its identity with the plain origin rule; another member's page by nobody; the rest by the
        // member's lineage.
        let case = policy(Some(true), true);
        assert_eq!(judged(&case, own), (identity.to_vec(), false));
        assert_eq!(judged(&case, other_member), (Vec::new(), false));
        assert_eq!(judged(&case, ordinary), (identity.to_vec(), true));
        // The second form: the policy's `owner_read` still serves the entity gate, and never the provenance page.
        let plain = policy(Some(false), true);
        assert_eq!(judged(&plain, own), (identity.to_vec(), false));
        assert_eq!(judged(&plain, other_member), (Vec::new(), false));
        assert_eq!(judged(&plain, ordinary), (Vec::new(), false));
        // A policy that does not carry the key judges as it did before: the identity only on its own member page, and the
        // policy's own origin test (the owner read rule of a member page's withdrawal sets it).
        for owner_read in [false, true] {
            let before = policy(None, owner_read);
            assert_eq!(judged(&before, own), (identity.to_vec(), owner_read));
            assert_eq!(judged(&before, other_member), (Vec::new(), owner_read));
            assert_eq!(judged(&before, ordinary), (Vec::new(), owner_read));
        }
    }

    /// A fact read with lineage on (row 32e-b-4): the provenance page of an atom is judged by the member's lineage in the first
    /// form and by the plain policy in the second, another member's page is hidden, the caller's own page is read, and a
    /// labelled-only caller also reads a fact whose provenance page names it, or whose every origin does.
    #[test]
    fn a_member_reads_a_fact_by_its_provenance_page_under_lineage() {
        let store = store();
        let put_as = |slug: &str, page_type: &str, frontmatter: Value| {
            let input: PageInput = serde_json::from_value(json!({
                "type": page_type, "title": slug, "compiled_truth": "body", "timeline": "", "frontmatter": frontmatter,
            }))
            .unwrap();
            store
                .put_page(slug, &input, &PutPageOptions::default())
                .unwrap();
        };
        let world = json!({ "visibility": "world" });
        let with = |extra: Value| {
            let mut base = world.as_object().unwrap().clone();
            base.extend(extra.as_object().unwrap().clone());
            Value::Object(base)
        };
        put_as("open/plain", "note", json!({}));
        put_as(
            "open/origin-dana",
            "note",
            json!({ "readable_by": ["dana-example"] }),
        );
        put_as(
            "open/origin-carol",
            "note",
            json!({ "readable_by": ["carol-example"] }),
        );
        put_as(
            "walk/atom-dana",
            "atom",
            with(json!({ "source_slug": "open/origin-dana" })),
        );
        put_as(
            "walk/atom-carol",
            "atom",
            with(json!({ "source_slug": "open/origin-carol" })),
        );
        put_as(
            "walk/null-mix",
            "note",
            with(json!({ "derived_from": ["open/origin-carol.md", null] })),
        );
        put_as(
            "memory/members/bob-example",
            "note",
            json!({ "readable_by": ["member:bob-example"] }),
        );
        put_as(
            "memory/members/dana-example",
            "note",
            json!({ "readable_by": ["member:dana-example"] }),
        );
        put_as(
            "memory/members/carol-example",
            "note",
            json!({ "readable_by": ["member:carol-example"] }),
        );
        let fact = |slug: &str| FactRecord {
            source_id: "default".into(),
            source_markdown_slug: Some(slug.to_string()),
            ..Default::default()
        };
        let hidden = |policy: &PrivacyPolicy, slug: &str| {
            let read = store.read().unwrap();
            hidden_by_private_provenance(&*read, &fact(slug), policy).unwrap()
        };
        let dana = |form: bool| PrivacyPolicy {
            honor_aliases: true,
            entity_privacy: true,
            identity: vec!["member:dana-example".into()],
            member_page: form.then(|| "memory/members/dana-example".to_string()),
            owner_only: OwnerOnlyForm::Off,
            owner_read: true,
            caller_record: true,
            provenance_lineage: Some(form),
            ..Default::default()
        };
        // Form 1: dana reads the atom her origin names, not the atom of an origin that names carol, not bob's page, and her own page.
        let one = dana(true);
        assert!(!hidden(&one, "open/plain"));
        assert!(!hidden(&one, "walk/atom-dana"));
        assert!(hidden(&one, "walk/atom-carol"));
        assert!(hidden(&one, "walk/null-mix"));
        assert!(hidden(&one, "memory/members/bob-example"));
        assert!(!hidden(&one, "memory/members/dana-example"));
        assert!(hidden(&one, "open/origin-carol"));
        // Form 2: the provenance part is the plain policy, so an atom derived from a page that names readers is hidden too.
        let two = dana(false);
        assert!(!hidden(&two, "open/plain"));
        assert!(hidden(&two, "walk/atom-dana"));
        assert!(hidden(&two, "memory/members/dana-example"));
        // Carol, labelled-only, lineage on: a fact is read on her own page, on a page that names her and on an atom whose origin does;
        // and a fact on a page that names nobody, a derived page with a null origin, or on no page, is not.
        let carol = |form: bool| PrivacyPolicy {
            honor_aliases: true,
            entity_privacy: true,
            identity: vec!["member:carol-example".into()],
            member_page: form.then(|| "memory/members/carol-example".to_string()),
            owner_only: OwnerOnlyForm::Off,
            owner_read: true,
            caller_record: true,
            provenance_lineage: Some(form),
            labelled_only: Some(Box::new(LabelledOnly {
                identity: vec!["member:carol-example".into(), "carol-example".into()],
                satisfied_rule_ids: Vec::new(),
                lineage: true,
                member: Some("carol-example".into()),
            })),
            ..Default::default()
        };
        let c = carol(true);
        assert!(!hidden(&c, "memory/members/carol-example"));
        assert!(!hidden(&c, "open/origin-carol"));
        assert!(!hidden(&c, "walk/atom-carol"));
        assert!(hidden(&c, "open/plain"));
        assert!(hidden(&c, "walk/null-mix"));
        assert!(hidden(&c, "walk/atom-dana"));
        assert!(
            hidden(&c, "nowhere/page"),
            "no page names the caller, so the labelled conjunct fails"
        );
        // The labelled lineage arm needs the flag: without it only the caller's own page is read.
        let mut off = carol(true);
        off.labelled_only.as_mut().unwrap().lineage = false;
        assert!(!hidden(&off, "memory/members/carol-example"));
        assert!(hidden(&off, "open/origin-carol"));
        assert!(hidden(&off, "walk/atom-carol"));
    }

    /// `privateProvenanceFilterUnderPolicy` for the owner's lineage read (`owner_lineage`): a provenance page that is not
    /// a member page is judged by the owner's identity under the owner read rule, so its own `readable_by` page and a
    /// page derived from it are served while a page derived from another member's origin stays hidden; member pages keep
    /// the ordinary test. Without `owner_lineage` the non-member page is judged with no identity.
    #[test]
    fn the_owner_lineage_policy_judges_a_non_member_provenance_page_as_the_owner() {
        let store = crate::test_support::store();
        let put = |slug: &str, frontmatter: Value| {
            let input: crate::pages::PageInput = serde_json::from_value(json!({
                "type": "note", "title": slug, "compiled_truth": "body", "timeline": "", "frontmatter": frontmatter,
            }))
            .unwrap();
            store.put_page(slug, &input, &Default::default()).unwrap();
        };
        put("notes/open", json!({}));
        put(
            "notes/owner-origin",
            json!({ "readable_by": ["member:owner-example"] }),
        );
        put(
            "notes/bob-origin",
            json!({ "readable_by": ["member:bob-example"] }),
        );
        put(
            "notes/from-owner",
            json!({ "derived_from": ["notes/owner-origin"] }),
        );
        put(
            "notes/from-bob",
            json!({ "derived_from": ["notes/bob-origin.md"] }),
        );
        put(
            "memory/members/bob-example",
            json!({ "readable_by": ["member:bob-example"] }),
        );
        let fact = |slug: &str| FactRecord {
            source_id: "default".into(),
            entity_slug: Some("people/subject-example".into()),
            source_markdown_slug: Some(slug.into()),
            visibility: "world".into(),
            ..Default::default()
        };
        let hidden = |slug: &str, owner_lineage: bool| {
            let read = store.read().unwrap();
            let policy = PrivacyPolicy {
                identity: vec!["member:owner-example".into()],
                member_page: Some("memory/members/owner-example".into()),
                provenance_privacy_off: true,
                owner_read: true,
                owner_lineage,
                owner_only: OwnerOnlyForm::Off,
                ..Default::default()
            };
            hidden_by_provenance_page(&*read, &fact(slug), &policy, true).unwrap()
        };
        assert!(!hidden("notes/open", true));
        assert!(!hidden("notes/owner-origin", true));
        assert!(!hidden("notes/from-owner", true));
        assert!(hidden("notes/bob-origin", true));
        assert!(hidden("notes/from-bob", true));
        assert!(hidden("memory/members/bob-example", true));
        // The form before the lineage flag judged the owner's own origin with no identity: it hid it.
        assert!(hidden("notes/owner-origin", false));
        assert!(!hidden("notes/open", false));
    }

    /// A page with `frontmatter` stored at `slug` (the audience tests need pages that name readers).
    fn put_page_sess(slug: &str) -> String {
        format!("put_page:{slug}")
    }
    fn p_priv_ex() -> String {
        put_page_sess("people/private-example")
    }
    fn p_bob_mem() -> String {
        put_page_sess("memory/members/bob-example")
    }
    fn p_priv_13() -> String {
        put_page_sess("people/private-p13")
    }
    fn p_reused_19() -> String {
        put_page_sess("notes/reused-pub-p19")
    }
    fn p_reused_20m() -> String {
        put_page_sess("notes/reused-pub-p20-mem")
    }
    fn p_reused_20p() -> String {
        put_page_sess("notes/reused-pub-p20-purged")
    }

    fn put_fm(store: &Store, slug: &str, frontmatter: Value) {
        let input: PageInput = serde_json::from_value(json!({
            "type": "note", "title": slug, "compiled_truth": "body", "timeline": "", "frontmatter": frontmatter,
        }))
        .unwrap();
        store
            .put_page(slug, &input, &PutPageOptions::default())
            .unwrap();
    }

    const ALICE: &str = "member:alice-example";
    const BOB: &str = "member:bob-example";

    fn audience_policy(members: &[&[&str]]) -> PrivacyPolicy {
        PrivacyPolicy {
            honor_aliases: true,
            entity_privacy: true,
            owner_only: OwnerOnlyForm::Fn,
            audience: members
                .iter()
                .map(|m| m.iter().map(|id| id.to_string()).collect())
                .collect(),
            ..Default::default()
        }
    }

    fn single_policy(identity: &[&str]) -> PrivacyPolicy {
        PrivacyPolicy {
            honor_aliases: true,
            entity_privacy: true,
            owner_only: OwnerOnlyForm::Fn,
            identity: identity.iter().map(|id| id.to_string()).collect(),
            ..Default::default()
        }
    }

    /// GBRA-231 with GST-2490: an audience never takes the owner lineage read, as `lineageReads` gives lineage
    /// only to a single identity. A provenance page that only one member may read stays hidden from the
    /// audience, even when the policy also carries that member's identity and the owner lineage flag.
    #[test]
    fn audience_never_inherits_owner_lineage() {
        let store = store();
        put_fm(
            &store,
            "notes/alice-only",
            json!({ "readable_by": [ALICE] }),
        );
        let fact = FactRecord {
            source_id: "default".into(),
            entity_slug: Some("people/subject-example".into()),
            source_markdown_slug: Some("notes/alice-only".into()),
            visibility: "world".into(),
            ..Default::default()
        };
        let policy = PrivacyPolicy {
            identity: vec![ALICE.into()],
            owner_lineage: true,
            ..audience_policy(&[&[ALICE], &[BOB]])
        };
        let read = store.read().unwrap();
        assert!(hidden_by_provenance_page(&*read, &fact, &policy, true).unwrap());
    }

    /// GBRA-231: an audience reads a page only when the page's readers meet every member of it
    /// (`accessAllowedForAllSql`), and never a page that any one member may not read.
    #[test]
    fn an_audience_reads_a_page_only_when_every_member_may() {
        let store = store();
        let pages = [
            ("notes/open", json!({})),
            ("notes/both", json!({ "readable_by": [ALICE, BOB] })),
            ("notes/alice-only", json!({ "readable_by": [ALICE] })),
            ("notes/bob-only", json!({ "readable_by": [BOB] })),
            (
                "notes/other-only",
                json!({ "readable_by": ["member:carol-example"] }),
            ),
            ("notes/private", json!({ "visibility": "private" })),
            ("notes/nobody", json!({ "readable_by": [] })),
        ];
        for (slug, frontmatter) in &pages {
            put_fm(&store, slug, frontmatter.clone());
        }
        let read = store.read().unwrap();
        let hidden = |slug: &str, policy: &PrivacyPolicy| {
            let page = read_page(&*read, "default", slug).unwrap().unwrap();
            page_hidden(&*read, &page, policy).unwrap()
        };
        let audience = audience_policy(&[&[ALICE], &[BOB]]);
        let alice = single_policy(&[ALICE]);
        let bob = single_policy(&[BOB]);
        assert!(!hidden("notes/open", &audience));
        assert!(!hidden("notes/both", &audience));
        for slug in [
            "notes/alice-only",
            "notes/bob-only",
            "notes/other-only",
            "notes/private",
            "notes/nobody",
        ] {
            assert!(
                hidden(slug, &audience),
                "{slug} must stay hidden from the audience"
            );
        }
        // Each member alone reads its own page, the audience reads neither.
        assert!(!hidden("notes/alice-only", &alice) && hidden("notes/alice-only", &audience));
        assert!(!hidden("notes/bob-only", &bob) && hidden("notes/bob-only", &audience));
        // The no-leak property: a page that any one member may not read is never read by the audience.
        for (slug, _) in &pages {
            let by_any_member_hidden = hidden(slug, &alice) || hidden(slug, &bob);
            if by_any_member_hidden {
                assert!(hidden(slug, &audience), "{slug} leaked to the audience");
            }
        }
        // An entry that is empty (an invalid identity, or a guest) meets no readers: only an unrestricted page passes.
        let guest = audience_policy(&[&[ALICE], &[]]);
        assert!(!hidden("notes/open", &guest));
        for slug in ["notes/both", "notes/alice-only", "notes/bob-only"] {
            assert!(hidden(slug, &guest), "{slug} must stay hidden from a guest");
        }
        // No audience: the single identity decides, as before.
        assert!(!hidden("notes/both", &alice) && !hidden("notes/alice-only", &alice));
        // An identity beside an audience is ANDed in: the policy is never wider than either.
        let both = PrivacyPolicy {
            identity: vec![ALICE.to_string()],
            ..audience_policy(&[&[ALICE], &[BOB]])
        };
        assert!(!hidden("notes/both", &both) && hidden("notes/bob-only", &both));
        // The short form (`open`) hides every page that names readers, whatever the identities.
        let open = PrivacyPolicy {
            open: true,
            ..audience_policy(&[&[ALICE], &[BOB]])
        };
        assert!(!hidden("notes/open", &open) && hidden("notes/both", &open));
    }

    /// The folder rules an audience satisfies are the policy's `satisfiedRuleIds`, for every entry.
    #[test]
    fn an_audience_reads_a_page_under_a_folder_rule_only_when_it_satisfies_it() {
        let store = store();
        put_fm(&store, "private/diary", json!({}));
        store.put_access_policy_state("default").unwrap();
        store
            .put_access_rule(rule("private", "private/", true))
            .unwrap();
        let read = store.read().unwrap();
        let page = read_page(&*read, "default", "private/diary")
            .unwrap()
            .unwrap();
        let hidden = |satisfied: &[&str]| {
            let policy = PrivacyPolicy {
                satisfied_rule_ids: satisfied.iter().map(|id| id.to_string()).collect(),
                ..audience_policy(&[&[ALICE], &[BOB]])
            };
            page_hidden(&*read, &page, &policy).unwrap()
        };
        assert!(hidden(&[]));
        assert!(!hidden(&["default:private"]));
    }

    /// The fact gate for an audience: its entity page is judged by the audience (every member must read it), its provenance page by
    /// the empty identity, as `privateProvenanceFilterUnderPolicy` does, and a labelled-only audience with no member reads no fact.
    #[test]
    fn an_audience_reads_a_fact_only_when_every_member_may_read_its_pages() {
        let store = store();
        put_fm(
            &store,
            "people/shared-example",
            json!({ "readable_by": [ALICE, BOB] }),
        );
        put_fm(
            &store,
            "people/alice-example",
            json!({ "readable_by": [ALICE] }),
        );
        put_fm(&store, "people/open-example", json!({}));
        put_fm(&store, "notes/open", json!({}));
        put_fm(
            &store,
            "memory/members/alice-example",
            json!({ "readable_by": [ALICE] }),
        );
        put_fm(
            &store,
            "notes/named",
            json!({ "readable_by": [ALICE, BOB] }),
        );
        let fact = |entity: &str, source: &str| FactRecord {
            source_id: "default".into(),
            entity_slug: Some(entity.into()),
            source_markdown_slug: Some(source.into()),
            visibility: "world".into(),
            ..Default::default()
        };
        let read = store.read().unwrap();
        let hidden = |row: &FactRecord, policy: &PrivacyPolicy| {
            hidden_by_private_provenance(&*read, row, policy).unwrap()
        };
        let audience = audience_policy(&[&[ALICE], &[BOB]]);
        let alice = single_policy(&[ALICE]);
        // An entity page both members may read, and one only one of them may read.
        assert!(!hidden(
            &fact("people/shared-example", "notes/open"),
            &audience
        ));
        assert!(!hidden(
            &fact("people/open-example", "notes/open"),
            &audience
        ));
        assert!(hidden(
            &fact("people/alice-example", "notes/open"),
            &audience
        ));
        assert!(!hidden(&fact("people/alice-example", "notes/open"), &alice));
        // A provenance page that names readers is judged by the empty identity: hidden from the audience, as from a member
        // that is not on its own member page.
        assert!(hidden(
            &fact("people/open-example", "notes/named"),
            &audience
        ));
        assert!(hidden(&fact("people/open-example", "notes/named"), &alice));
        // An audience that also carries one member's grants (its identity, its own member page, lineage) still judges the
        // provenance page by the empty identity: Alice's own restricted page opens a fact to Alice, never to Alice and Bob.
        let own = fact("people/open-example", "memory/members/alice-example");
        let alice_own = PrivacyPolicy {
            member_page: Some("memory/members/alice-example".into()),
            ..single_policy(&[ALICE])
        };
        assert!(!hidden(&own, &alice_own));
        for lineage in [None, Some(false), Some(true)] {
            let mixed = PrivacyPolicy {
                identity: vec![ALICE.into()],
                member_page: Some("memory/members/alice-example".into()),
                provenance_lineage: lineage,
                owner_read: true,
                ..audience_policy(&[&[ALICE], &[BOB]])
            };
            assert!(hidden(&own, &mixed), "{lineage:?}");
            assert!(!hidden(&fact("people/open-example", "notes/open"), &mixed));
        }
        // A labelled-only audience has no member whose own page a fact may sit on: no fact passes.
        let labelled = PrivacyPolicy {
            labelled_only: Some(Box::new(LabelledOnly {
                identity: vec![ALICE.into(), BOB.into()],
                ..Default::default()
            })),
            ..audience_policy(&[&[ALICE], &[BOB]])
        };
        for row in [
            fact("people/open-example", "notes/open"),
            fact("people/shared-example", "notes/named"),
        ] {
            assert!(hidden(&row, &labelled));
        }
    }

    /// The `audience` setting reads in camelCase, like the rest of the policy, and a misspelling is refused.
    #[test]
    fn the_audience_setting_reads_as_sent_and_a_misspelling_is_refused() {
        let policy: PrivacyPolicy = serde_json::from_value(json!({
            "honorAliases": true, "entityPrivacy": true, "audience": [[ALICE], [BOB, "group:team-a"]],
        }))
        .unwrap();
        assert_eq!(policy.audience.len(), 2);
        assert!(policy.identity.is_empty());
        let none: PrivacyPolicy =
            serde_json::from_value(json!({ "honorAliases": true, "entityPrivacy": true })).unwrap();
        assert!(none.audience.is_empty());
        assert!(
            serde_json::from_value::<PrivacyPolicy>(json!({
                "honorAliases": true, "entityPrivacy": true, "audiences": [[ALICE]],
            }))
            .is_err()
        );
    }

    #[test]
    fn legacy_provenance_slug_folder_rule_and_derivation_inputs_hide_fanned_facts() {
        run_legacy_provenance_slug_folder_rule_and_derivation_inputs_checks();
    }

    #[inline(never)]
    fn run_legacy_provenance_slug_folder_rule_and_derivation_inputs_checks() {
        let store = store();
        put_fm(&store, "people/target-example", json!({}));
        put_fm(&store, "notes/public-example", json!({}));
        put_fm(
            &store,
            "notes/private-origin",
            json!({ "visibility": "private" }),
        );
        put_fm(
            &store,
            "notes/di-restricted",
            json!({ "visibility": "private" }),
        );
        let di_origin_id = read_page(&*store.read().unwrap(), "default", "notes/di-restricted")
            .unwrap()
            .unwrap()
            .id;
        store.put_access_policy_state("default").unwrap();
        store
            .put_access_rule(rule("restricted", "restricted/", true))
            .unwrap();

        let make_row =
            |id: u64, source: &str, session: Option<&str>, ctx: Option<&str>| FactRecord {
                id,
                source_id: "default".into(),
                entity_slug: Some("people/target-example".into()),
                source_markdown_slug: Some("people/target-example".into()),
                visibility: "world".into(),
                source: source.into(),
                source_session: session.map(str::to_string),
                context: ctx.map(str::to_string),
                ..Default::default()
            };

        let control = make_row(
            1,
            "mcp:put_page",
            Some("put_page:notes/public-example"),
            Some("notes/public-example"),
        );
        let priv_session = make_row(
            2,
            "mcp:put_page",
            Some("put_page:notes/private-origin"),
            None,
        );
        let priv_context = make_row(
            3,
            "sync:import",
            None,
            Some("notes/private-origin.md extra"),
        );
        let ruled_missing = make_row(
            4,
            "mcp:put_page",
            Some("put_page:restricted/purged-origin"),
            None,
        );
        let di_row = make_row(5, "extraction", Some("sess-1"), None);
        store
            .record_derivation_inputs(&crate::generations::DerivationInputsArgs {
                derived: crate::facts::purge::DerivationRef {
                    table: "facts".into(),
                    id: "5".into(),
                },
                source_id: Some("default".into()),
                inputs: vec![crate::facts::purge::DerivationRef {
                    table: "pages".into(),
                    id: di_origin_id.to_string(),
                }],
            })
            .unwrap();

        let policy = PrivacyPolicy {
            honor_aliases: true,
            entity_privacy: true,
            ..Default::default()
        };
        let read = store.read().unwrap();
        assert!(!hidden_by_private_provenance(&*read, &control, &policy).unwrap());
        assert!(hidden_by_private_provenance(&*read, &priv_session, &policy).unwrap());
        assert!(hidden_by_private_provenance(&*read, &priv_context, &policy).unwrap());
        assert!(hidden_by_private_provenance(&*read, &ruled_missing, &policy).unwrap());
        assert!(hidden_by_private_provenance(&*read, &di_row, &policy).unwrap());

        // owner_read: true with owner_lineage: true and empty satisfied_rule_ids must still hide
        // purged folder-ruled origins (owner_read is opt-in OFF, not ownerReadsRestricted).
        let owner_policy = PrivacyPolicy {
            honor_aliases: true,
            entity_privacy: true,
            owner_read: true,
            owner_lineage: true,
            owner_only: OwnerOnlyForm::Off,
            identity: vec!["member:owner-example".into()],
            ..Default::default()
        };
        assert!(hidden_by_private_provenance(&*read, &ruled_missing, &owner_policy).unwrap());

        // Satisfying the covering folder rule allows the owner lineage read, unless caller_record
        // folder_coverage marks the prefix pending.
        let mut owner_satisfied = owner_policy.clone();
        owner_satisfied.satisfied_rule_ids = vec!["default:restricted".into()];
        assert!(!hidden_by_private_provenance(&*read, &ruled_missing, &owner_satisfied).unwrap());
        owner_satisfied.caller_record = true;
        owner_satisfied.folder_coverage = vec![FolderCoverage {
            source_id: "default".into(),
            prefix: "restricted/".into(),
        }];
        assert!(hidden_by_private_provenance(&*read, &ruled_missing, &owner_satisfied).unwrap());

        // Empty put_page:/sync: stays None (does not fall through to context; facts_repair parity);
        // leading tab is not stripped (btrim space-only parity).
        let empty_sess = make_row(
            6,
            "mcp:put_page",
            Some("put_page:"),
            Some("notes/private-origin.md"),
        );
        assert_eq!(fact_provenance_slug(&empty_sess), None);
        let tab_ctx = make_row(7, "mcp:put_page", None, Some("\tnotes/private-origin"));
        assert_eq!(
            fact_provenance_slug(&tab_ctx).as_deref(),
            Some("\tnotes/private-origin")
        );
        let dot_md = make_row(8, "mcp:put_page", Some("put_page:.md"), None);
        assert_eq!(fact_provenance_slug(&dot_md), None);
    }

    #[test]
    fn rust_store_eligibility_hides_withdrawn_and_suppressed_provenance_facts() {
        run_rust_store_eligibility_checks();
    }

    #[inline(never)]
    fn run_rust_store_eligibility_checks() {
        let store = store();
        put_fm(&store, "people/target-example", json!({}));
        put_fm(&store, "notes/public-example", json!({}));
        put_fm(
            &store,
            "notes/quarantined-origin",
            json!({ "quarantine": true }),
        );
        put_fm(&store, "notes/deleted-origin", json!({}));
        store
            .soft_delete_page("notes/deleted-origin", Some("default"))
            .unwrap();

        let insert = |fact: &str, sess: &str| {
            let args: crate::facts::InsertFactArgs = serde_json::from_value(json!({
                "sourceId": "default",
                "input": {
                    "entity_slug": "people/target-example",
                    "fact": fact,
                    "source": "mcp:put_page",
                    "source_session": sess,
                    "visibility": "world",
                },
            }))
            .unwrap();
            store.insert_fact(&args).unwrap()
        };
        insert("RUST_CONTROL_VISIBLE_1", "put_page:notes/public-example");
        insert("RUST_WITHDRAWN_HIDDEN_2", "put_page:notes/public-example");
        insert(
            "RUST_QUARANTINED_HIDDEN_3",
            "put_page:notes/quarantined-origin",
        );
        insert("RUST_DELETED_HIDDEN_4", "put_page:notes/deleted-origin");

        // Record withdrawal AFTER insert so the row remains active in facts (pre-fix legacy shape)
        store
            .insert_fact_withdrawal(
                "default",
                "world",
                "RUST_WITHDRAWN_HIDDEN_2",
                "people/target-example",
                None,
            )
            .unwrap();

        let q_no_elig: crate::facts::FactQuery = serde_json::from_value(json!({
            "sourceId": "default",
            "entitySlug": "people/target-example",
            "activeOnly": true,
            "limit": 50,
        }))
        .unwrap();
        let listed_no_elig =
            serde_json::to_string(&store.list_facts_by_entity(&q_no_elig).unwrap()).unwrap();
        assert!(listed_no_elig.contains("RUST_CONTROL_VISIBLE_1"));
        assert!(!listed_no_elig.contains("RUST_WITHDRAWN_HIDDEN_2"));
        assert!(!listed_no_elig.contains("RUST_DELETED_HIDDEN_4"));

        let q: crate::facts::FactQuery = serde_json::from_value(json!({
            "sourceId": "default",
            "entitySlug": "people/target-example",
            "activeOnly": true,
            "eligible": true,
            "limit": 50,
        }))
        .unwrap();
        let listed = serde_json::to_string(&store.list_facts_by_entity(&q).unwrap()).unwrap();
        assert!(listed.contains("RUST_CONTROL_VISIBLE_1"));
        assert!(!listed.contains("RUST_WITHDRAWN_HIDDEN_2"));
        assert!(!listed.contains("RUST_QUARANTINED_HIDDEN_3"));
        assert!(!listed.contains("RUST_DELETED_HIDDEN_4"));

        assert_eq!(store.count_unconsolidated_facts("default").unwrap(), 1);
        let health = store.get_facts_health("default").unwrap();
        assert_eq!(health["total_active"], 1);
        assert_eq!(health["total_expired"], 3);

        // Pass 2 parity checks: brief_reads, memory_mutation_reads, question_reads
        let listed_rows = store
            .list_facts_by_entity(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "entitySlug": "people/target-example",
                    "activeOnly": false,
                    "limit": 50,
                }))
                .unwrap(),
            )
            .unwrap();
        let all_ids: Vec<u64> = listed_rows
            .iter()
            .map(|r| r["id"].as_u64().unwrap())
            .collect();
        let brief_elig: crate::cli_reads::reflex_reads::BriefEligibility =
            serde_json::from_value(json!({})).unwrap();
        let brief_rows = store
            .read_brief_world_facts(&all_ids, None, &brief_elig)
            .unwrap();
        assert_eq!(brief_rows.len(), 1);
        assert_eq!(brief_rows[0].fact, "RUST_CONTROL_VISIBLE_1");

        for row_val in &listed_rows {
            let fid = row_val["id"].as_i64().unwrap();
            let text = row_val["fact"].as_str().unwrap();
            let req: crate::memory_mutation_reads::FactReadableQuery =
                serde_json::from_value(json!({
                    "sourceId": "default",
                    "id": fid,
                    "anyVisibility": true,
                    "widen": {},
                    "suppressFlagged": false,
                }))
                .unwrap();
            let readable = store.fact_readable_under(&req).unwrap();
            assert_eq!(readable, text == "RUST_CONTROL_VISIBLE_1", "fact {text}");
        }

        let q_ev = serde_json::to_string(
            &store
                .list_question_evidence_facts("default", &["people/target-example".to_string()])
                .unwrap(),
        )
        .unwrap();
        assert!(q_ev.contains("RUST_CONTROL_VISIBLE_1"));
        assert!(!q_ev.contains("RUST_WITHDRAWN_HIDDEN_2"));
        assert!(!q_ev.contains("RUST_QUARANTINED_HIDDEN_3"));
        assert!(!q_ev.contains("RUST_DELETED_HIDDEN_4"));
    }

    #[test]
    fn purged_member_origin_open_policy_audience_and_readers_sourced_parity() {
        run_purged_member_origin_parity_checks();
    }

    #[inline(never)]
    fn run_purged_member_origin_parity_checks() {
        let store = store();
        put_fm(&store, "people/target-example", json!({}));
        put_fm(&store, "notes/public-example", json!({}));
        put_fm(
            &store,
            "notes/restricted-readers",
            json!({ "readable_by": ["member:alice"] }),
        );
        let rr_id = read_page(
            &*store.read().unwrap(),
            "default",
            "notes/restricted-readers",
        )
        .unwrap()
        .unwrap()
        .id;

        // No folder rule on memory/members/: purged memory/members/<other> MUST still be hidden!
        let other_member_fact = FactRecord {
            id: 501,
            source_id: "default".into(),
            entity_slug: Some("people/target-example".into()),
            source_markdown_slug: Some("people/target-example".into()),
            visibility: "world".into(),
            source: "mcp:put_page".into(),
            source_session: Some("put_page:memory/members/alice".into()),
            ..Default::default()
        };
        let bob_policy = PrivacyPolicy {
            honor_aliases: true,
            entity_privacy: true,
            identity: vec!["member:bob".into()],
            member_page: Some("memory/members/bob".into()),
            owner_only: OwnerOnlyForm::Off,
            ..Default::default()
        };
        assert!(
            hidden_by_private_provenance(&*store.read().unwrap(), &other_member_fact, &bob_policy)
                .unwrap()
        );

        // Stale open: true policy with restrictions_present MUST still hide purged folder-ruled origin!
        store.put_access_policy_state("default").unwrap();
        store.put_access_rule(rule("sec", "secret/", true)).unwrap();
        let purged_folder = FactRecord {
            id: 502,
            source_id: "default".into(),
            entity_slug: Some("people/target-example".into()),
            source_markdown_slug: Some("people/target-example".into()),
            visibility: "world".into(),
            source: "mcp:put_page".into(),
            source_session: Some("put_page:secret/purged-doc".into()),
            ..Default::default()
        };
        let stale_open = PrivacyPolicy {
            honor_aliases: true,
            entity_privacy: true,
            open: true,
            owner_only: OwnerOnlyForm::Off,
            ..Default::default()
        };
        assert!(
            hidden_by_private_provenance(&*store.read().unwrap(), &purged_folder, &stale_open)
                .unwrap()
        );

        // Shared-agent audience policy MUST NOT inherit satisfied_rule_ids from provenance_lineage/member_page!
        let aud_policy = PrivacyPolicy {
            honor_aliases: true,
            entity_privacy: true,
            identity: vec!["member:alice".into()],
            member_page: Some("memory/members/alice".into()),
            audience: vec![vec!["member:alice".into()], vec!["member:bob".into()]],
            provenance_lineage: Some(true),
            satisfied_rule_ids: vec!["default:sec".into()],
            owner_only: OwnerOnlyForm::Off,
            ..Default::default()
        };
        assert!(
            hidden_by_private_provenance(&*store.read().unwrap(), &purged_folder, &aud_policy)
                .unwrap()
        );
        assert!(
            hidden_by_private_provenance(&*store.read().unwrap(), &other_member_fact, &aud_policy)
                .unwrap()
        );

        // is_readers_sourced_fact catches provenance slug, derivation_inputs, and purged restricted origins
        let prov_rr = FactRecord {
            id: 503,
            source_id: "default".into(),
            entity_slug: Some("people/target-example".into()),
            source_markdown_slug: Some("people/target-example".into()),
            visibility: "world".into(),
            source: "mcp:put_page".into(),
            source_session: Some("put_page:notes/restricted-readers".into()),
            ..Default::default()
        };
        let di_rr = FactRecord {
            id: 504,
            source_id: "default".into(),
            entity_slug: Some("people/target-example".into()),
            source_markdown_slug: Some("people/target-example".into()),
            visibility: "world".into(),
            source: "extraction".into(),
            source_session: Some("sess-di".into()),
            ..Default::default()
        };
        store
            .record_derivation_inputs(&crate::generations::DerivationInputsArgs {
                derived: crate::facts::purge::DerivationRef {
                    table: "facts".into(),
                    id: "504".into(),
                },
                source_id: Some("default".into()),
                inputs: vec![crate::facts::purge::DerivationRef {
                    table: "pages".into(),
                    id: rr_id.to_string(),
                }],
            })
            .unwrap();
        let read = store.read().unwrap();
        assert!(is_readers_sourced_fact(&*read, &prov_rr).unwrap());
        assert!(is_readers_sourced_fact(&*read, &di_rr).unwrap());
        assert!(is_readers_sourced_fact(&*read, &purged_folder).unwrap());
        assert!(is_readers_sourced_fact(&*read, &other_member_fact).unwrap());
        drop(read);

        // Purged holding slug under memory/members/ or folder rule is hidden even with no source_session.
        let purged_holding = FactRecord {
            id: 505,
            source_id: "default".into(),
            entity_slug: Some("people/target-example".into()),
            source_markdown_slug: Some("memory/members/purged-other".into()),
            visibility: "world".into(),
            source: "cli:remember".into(),
            ..Default::default()
        };
        let read = store.read().unwrap();
        assert!(hidden_by_private_provenance(&*read, &purged_holding, &stale_open).unwrap());
        assert!(is_readers_sourced_fact(&*read, &purged_holding).unwrap());
        drop(read);

        // Renamed origin (slug_aliases) is followed for privacy, quarantine, deletion, and rederive.
        put_fm(
            &store,
            "notes/renamed-quarantined",
            json!({ "quarantine": true }),
        );
        store
            .record_rename_alias(
                "default",
                "notes/old-restricted",
                "notes/restricted-readers",
            )
            .unwrap();
        store
            .record_rename_alias(
                "default",
                "notes/old-quarantined",
                "notes/renamed-quarantined",
            )
            .unwrap();
        let renamed_rr = FactRecord {
            id: 506,
            source_id: "default".into(),
            entity_slug: Some("people/target-example".into()),
            source_markdown_slug: Some("people/target-example".into()),
            visibility: "world".into(),
            source: "mcp:put_page".into(),
            source_session: Some("put_page:notes/old-restricted".into()),
            ..Default::default()
        };
        let renamed_q = FactRecord {
            id: 507,
            source_id: "default".into(),
            entity_slug: Some("people/target-example".into()),
            source_markdown_slug: Some("people/target-example".into()),
            visibility: "world".into(),
            source: "mcp:put_page".into(),
            source_session: Some("put_page:notes/old-quarantined".into()),
            ..Default::default()
        };
        let read = store.read().unwrap();
        assert!(hidden_by_private_provenance(&*read, &renamed_rr, &stale_open).unwrap());
        assert!(is_readers_sourced_fact(&*read, &renamed_rr).unwrap());
        assert!(crate::facts::hidden_by_quarantine(&*read, &renamed_q).unwrap());
        drop(read);

        // hidden_by_withdrawal preserves already-expired historical rows; list_active_facts_for_entity hides withdrawn rows.
        let active_wd_id = store
            .insert_fact(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "input": {
                        "entity_slug": "people/target-example",
                        "fact": "RUST_PASS3_WITHDRAWN_FACT",
                        "source": "mcp:put_page",
                        "visibility": "world",
                    },
                }))
                .unwrap(),
            )
            .unwrap();
        let ctrl_id = store
            .insert_fact(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "input": {
                        "entity_slug": "people/target-example",
                        "fact": "RUST_PASS3_CONTROL_FACT",
                        "source": "mcp:put_page",
                        "visibility": "world",
                    },
                }))
                .unwrap(),
            )
            .unwrap();
        let _ = (active_wd_id, ctrl_id);
        store
            .insert_fact_withdrawal(
                "default",
                "world",
                "RUST_PASS3_WITHDRAWN_FACT",
                "people/target-example",
                None,
            )
            .unwrap();
        let expired_wd = FactRecord {
            id: 508,
            source_id: "default".into(),
            entity_slug: Some("people/target-example".into()),
            visibility: "world".into(),
            fact: "RUST_PASS3_WITHDRAWN_FACT".into(),
            expired_at_us: Some(1_000_000),
            ..Default::default()
        };
        let mut ledger = crate::trust::withdrawals::LedgerCache::default();
        assert!(
            !crate::facts::hidden_by_withdrawal(&*store.read().unwrap(), &expired_wd, &mut ledger)
                .unwrap()
        );
        let cycle_rows = store
            .list_active_facts_for_entity(&crate::facts::cycle::EntityFactsQuery {
                source_id: "default".into(),
                entity_slug: "people/target-example".into(),
                limit: 20.0,
            })
            .unwrap();
        let cycle_texts: Vec<&str> = cycle_rows
            .iter()
            .filter_map(|v| v.get("fact").and_then(|f| f.as_str()))
            .collect();
        assert!(cycle_texts.contains(&"RUST_PASS3_CONTROL_FACT"));
        assert!(!cycle_texts.contains(&"RUST_PASS3_WITHDRAWN_FACT"));
    }

    #[test]
    fn fact_origin_allowed_on_target_opt_fails_closed_and_enforces_non_private_target() {
        run_fact_origin_allowed_on_target_opt_checks();
    }

    #[inline(never)]
    fn run_fact_origin_allowed_on_target_opt_checks() {
        let store = crate::test_support::store();
        let oo_src: crate::sources::SourceInput =
            serde_json::from_value(json!({ "id": "secret-oo", "config": { "owner_only": true } }))
                .unwrap();
        store.upsert_source(&oo_src).unwrap();
        let put_in = |source_id: &str, slug: &str, fm: Value| {
            let input: PageInput = serde_json::from_value(json!({
                "type": "person", "title": slug, "compiled_truth": "body", "timeline": "", "frontmatter": fm,
            }))
            .unwrap();
            let options = PutPageOptions {
                source_id: Some(source_id.to_string()),
                ..Default::default()
            };
            store.put_page(slug, &input, &options).unwrap();
        };
        put_in("default", "people/plain-example", json!({}));
        put_in(
            "default",
            "people/private-example",
            json!({ "visibility": "private" }),
        );
        put_in("secret-oo", "people/oo-example", json!({}));
        let (plain_target, priv_target, oo_target) = ((), (), ());
        let oo_fact_id = store
            .insert_fact(
                &serde_json::from_value(json!({
                    "sourceId": "secret-oo",
                    "input": {
                        "entity_slug": "people/oo-example",
                        "source_markdown_slug": "people/oo-example",
                        "fact": "OWNER_ONLY_SECRET_CLAIM",
                        "source": "mcp:put_page",
                        "visibility": "world",
                    },
                }))
                .unwrap(),
            )
            .unwrap();
        let priv_self_fact_id = store
            .insert_fact(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "input": {
                        "entity_slug": "people/private-example",
                        "source_markdown_slug": "people/private-example",
                        "fact": "PRIVATE_SELF_WORLD_LEGACY_CLAIM",
                        "source": "mcp:put_page",
                        "visibility": "world",
                    },
                }))
                .unwrap(),
            )
            .unwrap();
        let purged_member_fact = FactRecord {
            id: 999_001,
            source_id: "default".into(),
            entity_slug: Some("memory/members/alice-example".into()),
            source_markdown_slug: Some("memory/members/alice-example".into()),
            visibility: "world".into(),
            fact: "PURGED_MEMBER_FACT".into(),
            ..Default::default()
        };

        let read = store.read().unwrap();
        let plain_page = read_page(&*read, "default", "people/plain-example")
            .unwrap()
            .unwrap();
        let priv_page = read_page(&*read, "default", "people/private-example")
            .unwrap()
            .unwrap();
        let oo_page = read_page(&*read, "secret-oo", "people/oo-example")
            .unwrap()
            .unwrap();
        let oo_fact = crate::facts::read_fact(&*read, oo_fact_id["id"].as_u64().unwrap())
            .unwrap()
            .unwrap();
        let priv_self_fact =
            crate::facts::read_fact(&*read, priv_self_fact_id["id"].as_u64().unwrap())
                .unwrap()
                .unwrap();
        let _ = (plain_target, priv_target, oo_target);
        let mut oo_cache = OwnerOnlyCache::default();

        // Owner-only fact allowed on same-source owner-only target in Fn mode, denied on plain target and in Closed mode.
        assert!(
            fact_origin_allowed_on_target_opt(
                &*read,
                &oo_fact,
                Some(&oo_page),
                None,
                crate::owner_only::OwnerOnlyForm::Fn,
                true,
                &mut oo_cache,
            )
            .unwrap()
        );
        assert!(
            !fact_origin_allowed_on_target_opt(
                &*read,
                &oo_fact,
                Some(&plain_page),
                None,
                crate::owner_only::OwnerOnlyForm::Fn,
                true,
                &mut oo_cache,
            )
            .unwrap()
        );
        assert!(
            !fact_origin_allowed_on_target_opt(
                &*read,
                &oo_fact,
                Some(&plain_page),
                None,
                crate::owner_only::OwnerOnlyForm::Closed,
                false,
                &mut oo_cache,
            )
            .unwrap()
        );
        assert!(
            !fact_origin_allowed_on_target_opt(
                &*read,
                &oo_fact,
                Some(&oo_page),
                None,
                crate::owner_only::OwnerOnlyForm::Closed,
                false,
                &mut oo_cache,
            )
            .unwrap()
        );

        // Private self-origin world fact: allowed when require_target_non_private=false, blocked when true.
        assert!(
            fact_origin_allowed_on_target_opt(
                &*read,
                &priv_self_fact,
                Some(&priv_page),
                None,
                crate::owner_only::OwnerOnlyForm::Fn,
                false,
                &mut oo_cache,
            )
            .unwrap()
        );
        assert!(
            !fact_origin_allowed_on_target_opt(
                &*read,
                &priv_self_fact,
                Some(&priv_page),
                None,
                crate::owner_only::OwnerOnlyForm::Fn,
                true,
                &mut oo_cache,
            )
            .unwrap()
        );

        // Purged member page stays closed on a source-level target (target=None, prospective_slug=None).
        assert!(
            !fact_origin_allowed_on_target_opt(
                &*read,
                &purged_member_fact,
                None,
                None,
                crate::owner_only::OwnerOnlyForm::Fn,
                true,
                &mut oo_cache,
            )
            .unwrap()
        );
        drop(read);

        // Global closure mark must NOT turn a plain target into an owner-only target.
        store
            .write(|tx| crate::owner_only_marks::seed_global_mark(tx, "shadow_closure"))
            .unwrap();
        let read2 = store.read().unwrap();
        let mut oo_cache2 = OwnerOnlyCache::default();
        assert!(
            !fact_origin_allowed_on_target_opt(
                &*read2,
                &oo_fact,
                Some(&plain_page),
                None,
                crate::owner_only::OwnerOnlyForm::Fn,
                false,
                &mut oo_cache2,
            )
            .unwrap()
        );
        drop(read2);

        // read_remote_forget_tier & read_forget_target hide withdrawn facts for remote callers while local CLI still reads them.
        let wd_fact = store
            .insert_fact(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "input": {
                        "entity_slug": "people/plain-example",
                        "fact": "RUST_P10_WITHDRAWN_FORGET_TARGET",
                        "source": "mcp:put_page",
                        "visibility": "world",
                    },
                }))
                .unwrap(),
            )
            .unwrap();
        let wd_id = wd_fact["id"].as_i64().unwrap();
        store
            .insert_fact_withdrawal(
                "default",
                "world",
                "RUST_P10_WITHDRAWN_FORGET_TARGET",
                "people/plain-example",
                None,
            )
            .unwrap();
        assert_eq!(
            store
                .read_remote_forget_tier(&crate::memory_mutation_reads::RemoteForgetTierQuery {
                    fact_id: wd_id,
                    source_id: "default".into(),
                    remote_floor: None,
                })
                .unwrap(),
            None
        );
        assert_eq!(
            store
                .read_forget_target(&crate::memory_mutation_reads::ForgetTargetQuery {
                    id: wd_id,
                    source_id: "default".into(),
                    world_only: true,
                    remote_floor: None,
                    own_page: None,
                    require_eligible: false,
                })
                .unwrap(),
            None
        );
        assert_eq!(
            store
                .read_forget_target(&crate::memory_mutation_reads::ForgetTargetQuery {
                    id: wd_id,
                    source_id: "default".into(),
                    world_only: false,
                    remote_floor: None,
                    own_page: None,
                    require_eligible: true,
                })
                .unwrap(),
            None
        );
        assert!(
            store
                .read_forget_target(&crate::memory_mutation_reads::ForgetTargetQuery {
                    id: wd_id,
                    source_id: "default".into(),
                    world_only: false,
                    remote_floor: None,
                    own_page: None,
                    require_eligible: false,
                })
                .unwrap()
                .is_some()
        );

        // Pass 11: own_page read_forget_target hides withdrawn legacy private fact; owner_reaches_fact blocks fanned private origin.
        put_in(
            "default",
            "memory/members/alice-example",
            json!({ "readable_by": ["member:alice-example"] }),
        );
        let mem_wd = store
            .insert_fact(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "input": {
                        "entity_slug": "memory/members/alice-example",
                        "source_markdown_slug": "memory/members/alice-example",
                        "fact": "RUST_P11_MEMBER_WITHDRAWN",
                        "source": "mcp:remember",
                        "visibility": "private",
                    },
                }))
                .unwrap(),
            )
            .unwrap();
        let mem_wd_id = mem_wd["id"].as_i64().unwrap();
        store
            .insert_fact_withdrawal(
                "default",
                "private",
                "RUST_P11_MEMBER_WITHDRAWN",
                "memory/members/alice-example",
                None,
            )
            .unwrap();
        assert_eq!(
            store
                .read_forget_target(&crate::memory_mutation_reads::ForgetTargetQuery {
                    id: mem_wd_id,
                    source_id: "default".into(),
                    world_only: true,
                    remote_floor: None,
                    own_page: Some(crate::memory_mutation_reads::OwnPage {
                        slug: "memory/members/alice-example".into(),
                        reader: "member:alice-example".into(),
                        policy: None,
                    }),
                    require_eligible: true,
                })
                .unwrap(),
            None
        );

        let fanned_priv = store
            .insert_fact(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "input": {
                        "entity_slug": "people/plain-example",
                        "source_markdown_slug": "people/plain-example",
                        "fact": "RUST_P11_FANNED_PRIV_ORIGIN",
                        "source": "mcp:put_page",
                        "source_session": p_priv_ex(),
                        "visibility": "world",
                    },
                }))
                .unwrap(),
            )
            .unwrap();
        let fanned_priv_id = fanned_priv["id"].as_i64().unwrap();
        assert!(
            !store
                .owner_reaches_fact(&crate::memory_mutation_reads::OwnerReachQuery {
                    id: fanned_priv_id,
                    source_id: "default".into(),
                    policy: Some(PrivacyPolicy {
                        honor_aliases: true,
                        entity_privacy: true,
                        identity: vec!["member:alice-example".into()],
                        ..Default::default()
                    }),
                })
                .unwrap()
        );
    }

    #[test]
    fn pass12_rust_store_parity_guards() {
        run_pass12_rust_store_parity_guards();
    }

    #[inline(never)]
    fn run_pass12_rust_store_parity_guards() {
        let store = crate::test_support::store();
        let put_in = |source_id: &str, slug: &str, fm: Value| {
            let input: PageInput = serde_json::from_value(json!({
                "type": "person", "title": slug, "compiled_truth": "body", "timeline": "", "frontmatter": fm,
            }))
            .unwrap();
            let options = PutPageOptions {
                source_id: Some(source_id.to_string()),
                ..Default::default()
            };
            store.put_page(slug, &input, &options).unwrap();
        };
        put_in("default", "people/plain-example", json!({}));
        put_in(
            "default",
            "people/private-example",
            json!({ "visibility": "private" }),
        );
        put_in(
            "default",
            "memory/members/alice-example",
            json!({ "readable_by": ["member:alice-example"] }),
        );

        // (a) read_replacement_target hides soft-deleted origin even without exclude_private
        put_in(
            "default",
            "people/del-p12-rust",
            json!({ "visibility": "world" }),
        );
        let del_rep_id = store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [{
                        "entity_slug": "people/del-p12-rust",
                        "source_markdown_slug": "people/del-p12-rust",
                        "fact": "RUST_P12_DEL_REPLACE",
                        "source": "mcp:remember",
                        "visibility": "world",
                    }],
                }))
                .unwrap(),
            )
            .unwrap()["ids"][0]
            .as_i64()
            .unwrap();
        store
            .soft_delete_page("people/del-p12-rust", Some("default"))
            .unwrap();
        assert_eq!(
            store
                .read_replacement_target(
                    &serde_json::from_value(json!({
                        "targetId": del_rep_id,
                        "sourceId": "default",
                        "ownPage": null,
                        "lock": false,
                    }))
                    .unwrap()
                )
                .unwrap(),
            None
        );

        // (b) read_forget_target own_page blocks cross-member/private provenance and private entity_slug, while admitting clean own-page fact
        put_in(
            "default",
            "memory/members/bob-example",
            json!({ "readable_by": ["member:bob-example"] }),
        );
        let mem_ids = store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [
                        {
                            "entity_slug": "people/plain-example",
                            "source_markdown_slug": "memory/members/alice-example",
                            "fact": "RUST_P12_MEM_CROSS_ORIGIN",
                            "source": "mcp:put_page",
                            "source_session": p_bob_mem(),
                            "visibility": "private",
                        },
                        {
                            "entity_slug": "people/private-example",
                            "source_markdown_slug": "memory/members/alice-example",
                            "fact": "RUST_P12_MEM_PRIV_ENTITY",
                            "source": "mcp:remember",
                            "visibility": "private",
                        },
                        {
                            "entity_slug": "people/plain-example",
                            "source_markdown_slug": "memory/members/alice-example",
                            "fact": "RUST_P12_MEM_CLEAN_OWN",
                            "source": "mcp:remember",
                            "visibility": "private",
                        },
                    ],
                }))
                .unwrap(),
            )
            .unwrap();
        let own_q = |id: i64| crate::memory_mutation_reads::ForgetTargetQuery {
            id,
            source_id: "default".into(),
            world_only: true,
            remote_floor: None,
            own_page: Some(crate::memory_mutation_reads::OwnPage {
                slug: "memory/members/alice-example".into(),
                reader: "member:alice-example".into(),
                policy: None,
            }),
            require_eligible: true,
        };
        assert_eq!(
            store
                .read_forget_target(&own_q(mem_ids["ids"][0].as_i64().unwrap()))
                .unwrap(),
            None
        );
        assert!(
            store
                .read_forget_target(&own_q(mem_ids["ids"][1].as_i64().unwrap()))
                .unwrap()
                .is_some()
        );
        assert!(
            store
                .read_forget_target(&own_q(mem_ids["ids"][2].as_i64().unwrap()))
                .unwrap()
                .is_some()
        );

        // (c) list_restated_private_copies keeps hold when only world copy is on a readable_by page
        put_in(
            "default",
            "people/reader-only-p12",
            json!({ "readable_by": ["member:alice-example"] }),
        );
        let _r_ids = store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [
                        {
                            "entity_slug": "people/reader-only-p12",
                            "source_markdown_slug": "people/reader-only-p12",
                            "fact": "RUST_P12_READER_ONLY_CLAIM",
                            "source": "manual",
                            "visibility": "private",
                        },
                        {
                            "entity_slug": "people/reader-only-p12",
                            "source_markdown_slug": "people/reader-only-p12",
                            "fact": "RUST_P12_READER_ONLY_CLAIM",
                            "source": "manual",
                            "visibility": "world",
                        },
                    ],
                }))
                .unwrap(),
            )
            .unwrap();
        let restated = store
            .list_restated_private_copies(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "claim": "RUST_P12_READER_ONLY_CLAIM",
                    "entity": "people/reader-only-p12",
                    "writer": "external_untrusted",
                }))
                .unwrap(),
            )
            .unwrap();
        assert_eq!(restated.len(), 1);

        // (d) list_facts_for_page excludes unfenced rows with restricted origins on an absent target page while preserving clean absent-page legacy rows (facts_cycle parity), and list_unfenced_fact_rows excludes withdrawn rows
        let orphan_ids: Vec<i64> = store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [
                        {
                            "entity_slug": "people/no-such-page-p12",
                            "source_markdown_slug": "people/no-such-page-p12",
                            "fact": "RUST_P12_ORPHAN_CLEAN_UNFENCED",
                            "source": "mcp:remember",
                            "visibility": "world",
                        },
                        {
                            "entity_slug": "people/no-such-page-p12",
                            "source_markdown_slug": "people/no-such-page-p12",
                            "fact": "RUST_P12_ORPHAN_RESTRICTED_UNFENCED",
                            "source": "mcp:put_page",
                            "source_session": "put_page:memory/members/bob-example",
                            "visibility": "world",
                        },
                    ],
                }))
                .unwrap(),
            )
            .unwrap()["ids"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_i64().unwrap())
            .collect();
        let page_rows = store
            .list_facts_for_page(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "slug": "people/no-such-page-p12",
                }))
                .unwrap(),
            )
            .unwrap();
        assert!(page_rows.iter().any(|r| r["id"] == json!(orphan_ids[0])));
        assert!(!page_rows.iter().any(|r| r["id"] == json!(orphan_ids[1])));

        let wd_unf = store
            .insert_fact(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "input": {
                        "entity_slug": "people/plain-example",
                        "fact": "RUST_P12_WITHDRAWN_UNFENCED",
                        "source": "mcp:remember",
                        "visibility": "world",
                    },
                }))
                .unwrap(),
            )
            .unwrap();
        store
            .insert_fact_withdrawal(
                "default",
                "world",
                "RUST_P12_WITHDRAWN_UNFENCED",
                "people/plain-example",
                None,
            )
            .unwrap();
        let unf_rows = store
            .list_unfenced_fact_rows(
                &serde_json::from_value(json!({ "sourceId": "default" })).unwrap(),
            )
            .unwrap();
        assert!(!unf_rows.iter().any(|r| r["id"] == wd_unf["id"]));

        // (e) has_hidden_fact_copy returns true for non-withdrawn copy on soft-deleted page, false once withdrawn
        let unlinked_p12 = store
            .insert_fact(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "input": {
                        "entity_slug": null,
                        "fact": "RUST_P12_DEL_REPLACE",
                        "source": "manual",
                        "visibility": "world",
                    },
                }))
                .unwrap(),
            )
            .unwrap();
        let unlinked_p12_id = unlinked_p12["id"].as_i64().unwrap();
        assert!(
            store
                .has_hidden_fact_copy(&serde_json::from_value(json!({
                    "id": unlinked_p12_id,
                    "sourceId": "default",
                    "remoteFloor": { "honorAliases": true, "restricted": true, "ownerOnly": "fn" },
                })).unwrap())
                .unwrap()
        );
        store
            .insert_fact_withdrawal(
                "default",
                "world",
                "RUST_P12_DEL_REPLACE",
                "people/del-p12-rust",
                None,
            )
            .unwrap();
        assert!(
            !store
                .has_hidden_fact_copy(&serde_json::from_value(json!({
                    "id": unlinked_p12_id,
                    "sourceId": "default",
                    "remoteFloor": { "honorAliases": true, "restricted": true, "ownerOnly": "fn" },
                })).unwrap())
                .unwrap()
        );
    }

    #[test]
    fn pass13_rust_store_parity_guards() {
        run_pass13_rust_store_parity_guards();
    }

    #[inline(never)]
    fn run_pass13_rust_store_parity_guards() {
        let store = crate::test_support::store();
        let put_in = |source_id: &str, slug: &str, fm: Value| {
            let input: PageInput = serde_json::from_value(json!({
                "type": "person", "title": slug, "compiled_truth": "body", "timeline": "", "frontmatter": fm,
            }))
            .unwrap();
            let options = PutPageOptions {
                source_id: Some(source_id.to_string()),
                ..Default::default()
            };
            store.put_page(slug, &input, &options).unwrap();
        };
        put_in("default", "people/plain-p13", json!({}));
        put_in(
            "default",
            "people/private-p13",
            json!({ "visibility": "private" }),
        );
        put_in(
            "default",
            "people/bob-only-p13",
            json!({ "visibility": "world", "readable_by": ["member:bob-example"] }),
        );
        put_in(
            "default",
            "memory/members/alice-example",
            json!({ "readable_by": ["member:alice-example"] }),
        );
        put_in(
            "default",
            "memory/members/bob-example",
            json!({ "readable_by": ["member:bob-example"] }),
        );

        // (1) read_forget_target own_page: blocks world entity restricted by readable_by; allows owner on visibility:private entity
        let ids = store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [
                        {
                            "entity_slug": "people/bob-only-p13",
                            "source_markdown_slug": "memory/members/alice-example",
                            "fact": "RUST_P13_BOB_ONLY_ENTITY",
                            "source": "mcp:remember",
                            "visibility": "private",
                        },
                        {
                            "entity_slug": "people/private-p13",
                            "source_markdown_slug": "memory/members/alice-example",
                            "fact": "RUST_P13_OWNER_PRIV_ENTITY",
                            "source": "mcp:remember",
                            "visibility": "private",
                        },
                        {
                            "entity_slug": "people/plain-p13",
                            "source_markdown_slug": "memory/members/alice-example",
                            "fact": "RUST_P13_CROSS_ORIGIN",
                            "source": "mcp:put_page",
                            "source_session": p_bob_mem(),
                            "visibility": "private",
                        },
                        {
                            "entity_slug": "people/plain-p13",
                            "source_markdown_slug": "memory/members/alice-example",
                            "fact": "RUST_P13_CLEAN_OWN",
                            "source": "mcp:remember",
                            "visibility": "private",
                        },
                    ],
                }))
                .unwrap(),
            )
            .unwrap();
        let bob_ent_id = ids["ids"][0].as_i64().unwrap();
        let priv_ent_id = ids["ids"][1].as_i64().unwrap();
        let cross_id = ids["ids"][2].as_i64().unwrap();
        let clean_id = ids["ids"][3].as_i64().unwrap();

        assert!(
            store
                .read_forget_target(&crate::memory_mutation_reads::ForgetTargetQuery {
                    id: bob_ent_id,
                    source_id: "default".into(),
                    world_only: true,
                    remote_floor: None,
                    own_page: Some(crate::memory_mutation_reads::OwnPage {
                        slug: "memory/members/alice-example".into(),
                        reader: "member:alice-example".into(),
                        policy: None,
                    }),
                    require_eligible: true,
                })
                .unwrap()
                .is_some()
        );
        let owner_policy = PrivacyPolicy {
            honor_aliases: true,
            entity_privacy: false,
            identity: vec!["member:alice-example".into()],
            owner_only: crate::owner_only::OwnerOnlyForm::Off,
            ..PrivacyPolicy::default()
        };
        assert!(
            store
                .read_forget_target(&crate::memory_mutation_reads::ForgetTargetQuery {
                    id: priv_ent_id,
                    source_id: "default".into(),
                    world_only: true,
                    remote_floor: None,
                    own_page: Some(crate::memory_mutation_reads::OwnPage {
                        slug: "memory/members/alice-example".into(),
                        reader: "member:alice-example".into(),
                        policy: Some(owner_policy),
                    }),
                    require_eligible: true,
                })
                .unwrap()
                .is_some()
        );

        // (2) read_replacement_target own_page blocks private/bob-only entity_slug, admits clean own-page fact
        let rep_q = |id: i64| {
            serde_json::from_value(json!({
            "targetId": id,
            "sourceId": "default",
            "excludePrivate": { "honorAliases": true, "entityPrivacy": false, "provenanceOnly": true, "ownerOnly": "fn" },
            "ownPage": "memory/members/alice-example",
            "lock": false,
        })).unwrap()
        };
        assert_eq!(
            store.read_replacement_target(&rep_q(bob_ent_id)).unwrap(),
            None
        );
        assert_eq!(
            store.read_replacement_target(&rep_q(priv_ent_id)).unwrap(),
            None
        );
        assert_eq!(
            store.read_replacement_target(&rep_q(cross_id)).unwrap(),
            None
        );
        assert!(
            store
                .read_replacement_target(&rep_q(clean_id))
                .unwrap()
                .is_some()
        );

        // (3) read_own_member_fact_ids + VisibilityWidening::member_admits allow own private facts about private/bob-only entities (matching SQL ownMemberFactIds and read_forget_target) while blocking cross-origin and withdrawn
        let wd_own = store
            .insert_fact(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "input": {
                        "entity_slug": "people/plain-p13",
                        "source_markdown_slug": "memory/members/alice-example",
                        "fact": "RUST_P13_WITHDRAWN_OWN",
                        "source": "mcp:remember",
                        "visibility": "private",
                    },
                }))
                .unwrap(),
            )
            .unwrap()["id"]
            .as_i64()
            .unwrap();
        store
            .insert_fact_withdrawal(
                "default",
                "private",
                "RUST_P13_WITHDRAWN_OWN",
                "memory/members/alice-example",
                None,
            )
            .unwrap();
        let own_ids = store
            .read_own_member_fact_ids(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "ids": [bob_ent_id, priv_ent_id, cross_id, wd_own, clean_id],
                    "member": "alice-example",
                    "memberPagePolicy": {
                        "honorAliases": true,
                        "entityPrivacy": true,
                        "identity": ["member:alice-example"],
                        "ownerOnly": "fn",
                    },
                }))
                .unwrap(),
            )
            .unwrap();
        assert_eq!(
            own_ids,
            vec![
                json!({ "id": bob_ent_id }),
                json!({ "id": priv_ent_id }),
                json!({ "id": clean_id }),
            ]
        );

        // (4) list_readers_sourced_fact_ids excludes entity-less fact derived from visibility:private page
        let entityless_priv = store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [{
                        "entity_slug": null,
                        "source_markdown_slug": null,
                        "fact": "RUST_P13_ENTITYLESS_PRIV_ORIGIN",
                        "source": "mcp:put_page",
                        "source_session": p_priv_13(),
                        "visibility": "world",
                    }],
                }))
                .unwrap(),
            )
            .unwrap()["ids"][0]
            .as_i64()
            .unwrap();
        let rs_ids = store
            .list_readers_sourced_fact_ids(&[entityless_priv])
            .unwrap();
        assert_eq!(rs_ids, vec![json!({ "id": entityless_priv })]);

        // (5) list_trusted_private_copies keeps widening hold when existing world copy on public page has private/restricted entity_slug
        let trust_names =
            ["gbrain.write_trust_tier", "gbrain.write_trust_promotion"].map(String::from);
        store
            .apply_write_trust(
                &trust_names,
                &[
                    "operator_curated".to_string(),
                    "operator_curated".to_string(),
                ],
            )
            .unwrap();
        let _w_ids = store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [
                        {
                            "entity_slug": "people/plain-p13",
                            "source_markdown_slug": "people/plain-p13",
                            "fact": "RUST_P13_RESTRICTED_ENTITY_WORLD",
                            "source": "manual",
                            "visibility": "private",
                        },
                        {
                            "entity_slug": "people/private-p13",
                            "source_markdown_slug": "people/plain-p13",
                            "fact": "RUST_P13_RESTRICTED_ENTITY_WORLD",
                            "source": "manual",
                            "visibility": "world",
                        },
                    ],
                }))
                .unwrap(),
            )
            .unwrap();
        let ctx = crate::facts::FenceContext {
            writer: Some("agent_written".into()),
            opened: Vec::new(),
        };
        let trusted = store
            .list_trusted_private_copies(
                "default",
                "people/plain-p13",
                &json!([{ "row_num": 1, "fact": "RUST_P13_RESTRICTED_ENTITY_WORLD", "entity": "people/plain-p13" }]).to_string(),
                &ctx,
            )
            .unwrap();
        assert_eq!(trusted.len(), 1);

        // (6) read_member_page_withdrawal hides withdrawn fact whose provenance is private source_session
        let wd_priv_prov = store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [{
                        "entity_slug": "people/plain-p13",
                        "source_markdown_slug": "people/plain-p13",
                        "fact": "RUST_P13_WITHDRAWN_PRIV_SESSION",
                        "source": "mcp:put_page",
                        "source_session": p_priv_13(),
                        "visibility": "world",
                    }],
                }))
                .unwrap(),
            )
            .unwrap()["ids"][0]
            .as_i64()
            .unwrap();
        store
            .expire_fact_superseded(
                &serde_json::from_value(json!({
                    "factId": wd_priv_prov,
                    "validUntil": null,
                }))
                .unwrap(),
            )
            .unwrap();
        store
            .insert_fact_withdrawal(
                "default",
                "world",
                "RUST_P13_WITHDRAWN_PRIV_SESSION",
                "people/plain-p13",
                None,
            )
            .unwrap();
        assert_eq!(
            store
                .read_member_page_withdrawal(
                    &serde_json::from_value(json!({
                        "sourceId": "default",
                        "visibility": "world",
                        "fact": "RUST_P13_WITHDRAWN_PRIV_SESSION",
                        "entitySlug": "people/plain-p13",
                        "page": "memory/members/alice-example",
                        "owner": false,
                        "policy": {
                            "honorAliases": true,
                            "entityPrivacy": true,
                            "identity": ["member:alice-example"],
                            "ownerOnly": "fn",
                        },
                        "denyOtherPages": false,
                    }))
                    .unwrap()
                )
                .unwrap(),
            None
        );

        // (7) Pass 14: read_member_page_withdrawal hides live other-member origin even when readable_by names caller
        put_in(
            "default",
            "memory/members/bob-p14",
            json!({ "readable_by": ["member:bob-p14", "member:alice-example"] }),
        );
        let wd_live_other_mem = store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [{
                        "entity_slug": "people/plain-p13",
                        "source_markdown_slug": "memory/members/bob-p14",
                        "fact": "RUST_P14_LIVE_OTHER_MEMBER_ORIGIN",
                        "source": "manual",
                        "visibility": "world",
                    }],
                }))
                .unwrap(),
            )
            .unwrap()["ids"][0]
            .as_i64()
            .unwrap();
        store
            .expire_fact_superseded(
                &serde_json::from_value(json!({ "factId": wd_live_other_mem, "validUntil": null }))
                    .unwrap(),
            )
            .unwrap();
        store
            .insert_fact_withdrawal(
                "default",
                "world",
                "RUST_P14_LIVE_OTHER_MEMBER_ORIGIN",
                "people/plain-p13",
                None,
            )
            .unwrap();
        assert_eq!(
            store
                .read_member_page_withdrawal(
                    &serde_json::from_value(json!({
                        "sourceId": "default",
                        "visibility": "world",
                        "fact": "RUST_P14_LIVE_OTHER_MEMBER_ORIGIN",
                        "entitySlug": "people/plain-p13",
                        "page": "memory/members/alice-example",
                        "owner": false,
                        "policy": {
                            "honorAliases": true,
                            "entityPrivacy": true,
                            "identity": ["member:alice-example"],
                            "ownerOnly": "fn",
                        },
                        "denyOtherPages": false,
                    }))
                    .unwrap()
                )
                .unwrap(),
            None
        );

        // (8) Pass 14: non-ownPage read_forget_target & read_remote_forget_tier hide world fact whose entity_slug is visibility:private
        let world_priv_ent = store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [{
                        "entity_slug": "people/private-p13",
                        "source_markdown_slug": "people/plain-p13",
                        "fact": "RUST_P14_WORLD_PRIVATE_ENTITY",
                        "source": "manual",
                        "visibility": "world",
                    }],
                }))
                .unwrap(),
            )
            .unwrap()["ids"][0]
            .as_i64()
            .unwrap();
        assert_eq!(
            store
                .read_forget_target(&serde_json::from_value(json!({
                    "id": world_priv_ent,
                    "sourceId": "default",
                    "worldOnly": true,
                    "remoteFloor": { "honorAliases": true, "restricted": true, "ownerOnly": "fn" },
                })).unwrap())
                .unwrap(),
            None
        );
        assert_eq!(
            store
                .read_remote_forget_tier(&serde_json::from_value(json!({
                    "factId": world_priv_ent,
                    "sourceId": "default",
                    "remoteFloor": { "honorAliases": true, "restricted": true, "ownerOnly": "fn" },
                })).unwrap())
                .unwrap(),
            None
        );

        // (9) Pass 14: list_restated_private_copies keeps guard when world copy targets bare name-key matching private people/<name>
        store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [
                        {
                            "entity_slug": "private-p13",
                            "source_markdown_slug": "people/plain-p13",
                            "fact": "RUST_P14_BARE_NAMEKEY_CLAIM",
                            "source": "manual",
                            "visibility": "private",
                        },
                        {
                            "entity_slug": "private-p13",
                            "source_markdown_slug": "people/plain-p13",
                            "fact": "RUST_P14_BARE_NAMEKEY_CLAIM",
                            "source": "manual",
                            "visibility": "world",
                        },
                    ],
                }))
                .unwrap(),
            )
            .unwrap();
        let restated_bare = store
            .list_restated_private_copies(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "claim": "RUST_P14_BARE_NAMEKEY_CLAIM",
                    "entity": "private-p13",
                    "writer": "agent_written",
                }))
                .unwrap(),
            )
            .unwrap();
        assert_eq!(restated_bare.len(), 1);

        // (10) Pass 18: held_cells does not release privacy hold when sibling world row has restricted/private origin
        store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [
                        {
                            "entity_slug": "people/plain-p13",
                            "source_markdown_slug": "people/plain-p13",
                            "fact": "RUST_P18_HELD_CLAIM",
                            "source": "manual",
                            "visibility": "private",
                            "row_num": 50,
                        },
                        {
                            "entity_slug": "people/plain-p13",
                            "source_markdown_slug": "people/plain-p13",
                            "fact": "RUST_P18_HELD_CLAIM",
                            "source": "mcp:put_page",
                            "source_session": p_priv_13(),
                            "visibility": "world",
                            "row_num": 51,
                        },
                    ],
                }))
                .unwrap(),
            )
            .unwrap();
        let held_cells = store
            .list_held_fence_cells(
                &serde_json::from_value(json!({
                    "keys": [{
                        "sourceId": "default",
                        "slug": "people/plain-p13",
                        "rowNum": 51,
                        "claim": "RUST_P18_HELD_CLAIM",
                        "partial": false,
                    }],
                    "member": null,
                    "grantSources": [],
                }))
                .unwrap(),
            )
            .unwrap();
        assert_eq!(held_cells.len(), 1);

        // (11) Pass 18: private fact whose private origin is recorded only in derivation_inputs stays held under private_facts grant
        let priv_page_id = {
            let r = store.read().unwrap();
            crate::pages::read_page(&*r, "default", "people/private-p13")
                .unwrap()
                .unwrap()
                .id
        };
        let di_priv_fact_id = store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [{
                        "entity_slug": "people/plain-p13",
                        "source_markdown_slug": "people/plain-p13",
                        "fact": "RUST_P18_DI_ONLY_PRIVATE",
                        "source": "manual",
                        "visibility": "private",
                        "row_num": 52,
                    }],
                }))
                .unwrap(),
            )
            .unwrap()["ids"][0]
            .as_i64()
            .unwrap();
        store
            .record_derivation_inputs(
                &serde_json::from_value(json!({
                    "derived": { "table": "facts", "id": di_priv_fact_id.to_string() },
                    "inputs": [{ "table": "pages", "id": priv_page_id.to_string() }],
                }))
                .unwrap(),
            )
            .unwrap();
        let held_di = store
            .list_held_fence_cells(
                &serde_json::from_value(json!({
                    "keys": [{
                        "sourceId": "default",
                        "slug": "people/plain-p13",
                        "rowNum": 52,
                        "claim": "RUST_P18_DI_ONLY_PRIVATE",
                        "partial": false,
                    }],
                    "member": null,
                    "grantSources": ["default"],
                }))
                .unwrap(),
            )
            .unwrap();
        assert_eq!(held_di.len(), 1);

        // (12) Pass 19: private fact whose origin was renamed to a private page (and old slug reused as public) stays held under private_facts grant
        put_in(
            "default",
            "notes/reused-pub-p19",
            json!({ "visibility": "world" }),
        );
        store
            .record_rename_alias("default", "notes/reused-pub-p19", "people/private-p13")
            .unwrap();
        store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [{
                        "entity_slug": "people/plain-p13",
                        "source_markdown_slug": "people/plain-p13",
                        "fact": "RUST_P19_RENAMED_ORIGIN_PRIVATE",
                        "source": "mcp:put_page",
                        "source_session": p_reused_19(),
                        "visibility": "private",
                        "row_num": 53,
                    }],
                }))
                .unwrap(),
            )
            .unwrap();
        let held_rn = store
            .list_held_fence_cells(
                &serde_json::from_value(json!({
                    "keys": [{
                        "sourceId": "default",
                        "slug": "people/plain-p13",
                        "rowNum": 53,
                        "claim": "RUST_P19_RENAMED_ORIGIN_PRIVATE",
                        "partial": false,
                    }],
                    "member": null,
                    "grantSources": ["default"],
                }))
                .unwrap(),
            )
            .unwrap();
        assert_eq!(held_rn.len(), 1);

        // (13) Pass 20: absent member or non-member renamed origin target with reused public slug fails closed in held_cells & open_facts_scans
        put_in(
            "default",
            "notes/reused-pub-p20-mem",
            json!({ "visibility": "world" }),
        );
        put_in(
            "default",
            "notes/reused-pub-p20-purged",
            json!({ "visibility": "world" }),
        );
        store
            .record_rename_alias(
                "default",
                "notes/reused-pub-p20-mem",
                "memory/members/absent-bob-p20",
            )
            .unwrap();
        store
            .record_rename_alias(
                "default",
                "notes/reused-pub-p20-purged",
                "notes/absent-purged-target-p20",
            )
            .unwrap();
        let p20_ids = store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [
                        {
                            "entity_slug": "people/plain-p13",
                            "source_markdown_slug": "people/plain-p13",
                            "fact": "RUST_P20_RENAMED_ABSENT_MEMBER",
                            "source": "mcp:put_page",
                            "source_session": p_reused_20m(),
                            "visibility": "private",
                            "row_num": 54,
                        },
                        {
                            "entity_slug": "people/plain-p13",
                            "source_markdown_slug": "people/plain-p13",
                            "fact": "RUST_P20_RENAMED_ABSENT_PURGED",
                            "source": "mcp:put_page",
                            "source_session": p_reused_20p(),
                            "visibility": "private",
                            "row_num": 55,
                        },
                    ],
                }))
                .unwrap(),
            )
            .unwrap()["ids"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_i64().unwrap())
            .collect::<Vec<_>>();
        let held_p20 = store
            .list_held_fence_cells(
                &serde_json::from_value(json!({
                    "keys": [
                        {
                            "sourceId": "default",
                            "slug": "people/plain-p13",
                            "rowNum": 54,
                            "claim": "RUST_P20_RENAMED_ABSENT_MEMBER",
                            "partial": false,
                        },
                        {
                            "sourceId": "default",
                            "slug": "people/plain-p13",
                            "rowNum": 55,
                            "claim": "RUST_P20_RENAMED_ABSENT_PURGED",
                            "partial": false,
                        },
                    ],
                    "member": null,
                    "grantSources": ["default"],
                }))
                .unwrap(),
            )
            .unwrap();
        assert_eq!(held_p20.len(), 2);
        let open_reasons = store
            .count_open_fact_reasons(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "createdBefore": "2099-01-01T00:00:00Z",
                    "ids": p20_ids,
                }))
                .unwrap(),
            )
            .unwrap();
        assert_eq!(
            open_reasons,
            vec![json!({ "cls": "fenced", "reason": "provenance_private", "n": 2 })]
        );

        // (14) Pass 21/23: numeric & source:slug derivation_inputs pointing to restricted pages hide facts across all guards while live public & dangling numeric edges pass (part5-lineage-closed-direct parity)
        put_in(
            "default",
            "notes/restricted-di-p21",
            json!({ "visibility": "world", "readable_by": ["member:bob-example"] }),
        );
        let (plain_page_id, restr_di_page_id) = {
            let r = store.read().unwrap();
            (
                read_page(&*r, "default", "people/plain-p13")
                    .unwrap()
                    .unwrap()
                    .id,
                read_page(&*r, "default", "notes/restricted-di-p21")
                    .unwrap()
                    .unwrap()
                    .id,
            )
        };
        let p21_di_ids = store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [
                        {
                            "entity_slug": "people/plain-p13",
                            "source_markdown_slug": "people/plain-p13",
                            "fact": "RUST_P21_RESTRICTED_NUM_DI_PAGE",
                            "source": "manual",
                            "visibility": "world",
                        },
                        {
                            "entity_slug": "people/plain-p13",
                            "source_markdown_slug": "people/plain-p13",
                            "fact": "RUST_P23_RESTRICTED_SLUG_DI_PAGE",
                            "source": "manual",
                            "visibility": "world",
                        },
                        {
                            "entity_slug": "people/plain-p13",
                            "source_markdown_slug": "people/plain-p13",
                            "fact": "RUST_P21_DANGLING_NUM_DI_PAGE",
                            "source": "manual",
                            "visibility": "world",
                        },
                        {
                            "entity_slug": "people/plain-p13",
                            "source_markdown_slug": "people/plain-p13",
                            "fact": "RUST_P23_CLEAN_NUM_DI_PAGE",
                            "source": "manual",
                            "visibility": "world",
                        },
                        {
                            "entity_slug": "people/plain-p13",
                            "source_markdown_slug": "people/plain-p13",
                            "fact": "RUST_P23_CLEAN_SLUG_DI_PAGE",
                            "source": "manual",
                            "visibility": "world",
                        },
                    ],
                }))
                .unwrap(),
            )
            .unwrap()["ids"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_i64().unwrap())
            .collect::<Vec<_>>();
        let bad_di_ids = &p21_di_ids[0..2];
        let clean_di_ids = &p21_di_ids[2..5];
        for (fid, input_id) in [
            (p21_di_ids[0], restr_di_page_id.to_string()),
            (p21_di_ids[1], "default:notes/restricted-di-p21".to_string()),
            (p21_di_ids[2], "999999999".to_string()),
            (p21_di_ids[3], plain_page_id.to_string()),
            (p21_di_ids[4], "default:people/plain-p13".to_string()),
        ] {
            store
                .record_derivation_inputs(
                    &serde_json::from_value(json!({
                        "derived": { "table": "facts", "id": fid.to_string() },
                        "inputs": [{ "table": "pages", "id": input_id }],
                    }))
                    .unwrap(),
                )
                .unwrap();
        }
        let alice_reach_pol = PrivacyPolicy {
            honor_aliases: true,
            entity_privacy: true,
            identity: vec!["member:alice-example".into()],
            ..PrivacyPolicy::default()
        };
        let read = store.read().unwrap();
        let plain_target = read_page(&*read, "default", "people/plain-p13")
            .unwrap()
            .unwrap();
        let oo_sources = crate::owner_only::OwnerOnlySources::read(&*read).unwrap();
        let mut oo_cache = OwnerOnlyCache::default();
        let floor_pol = PrivacyPolicy::default();
        for fid in bad_di_ids {
            let frow = crate::facts::read_fact(&*read, *fid as u64)
                .unwrap()
                .unwrap();
            assert!(
                hidden_by_provenance_page_with(&*read, &frow, &floor_pol, true, &oo_sources)
                    .unwrap()
            );
            assert!(is_readers_sourced_fact(&*read, &frow).unwrap());
            assert!(
                !fact_origin_allowed_on_target_opt(
                    &*read,
                    &frow,
                    Some(&plain_target),
                    None,
                    floor_pol.owner_only,
                    false,
                    &mut oo_cache
                )
                .unwrap()
            );
            assert!(
                hidden_for_member_withdrawal(
                    &*read,
                    &frow,
                    "memory/members/alice-example",
                    false,
                    false,
                    &alice_reach_pol,
                    &mut oo_cache
                )
                .unwrap()
            );
        }
        for fid in clean_di_ids {
            let frow = crate::facts::read_fact(&*read, *fid as u64)
                .unwrap()
                .unwrap();
            assert!(
                !hidden_by_provenance_page_with(&*read, &frow, &floor_pol, true, &oo_sources)
                    .unwrap()
            );
            assert!(!is_readers_sourced_fact(&*read, &frow).unwrap());
            assert!(
                fact_origin_allowed_on_target_opt(
                    &*read,
                    &frow,
                    Some(&plain_target),
                    None,
                    floor_pol.owner_only,
                    false,
                    &mut oo_cache
                )
                .unwrap()
            );
            assert!(
                !hidden_for_member_withdrawal(
                    &*read,
                    &frow,
                    "memory/members/alice-example",
                    false,
                    false,
                    &alice_reach_pol,
                    &mut oo_cache
                )
                .unwrap()
            );
        }
        drop(read);
        let rs_p21 = store.list_readers_sourced_fact_ids(&p21_di_ids).unwrap();
        assert_eq!(rs_p21.len(), 2);
        for fid in bad_di_ids {
            assert!(
                !store
                    .owner_reaches_fact(&crate::memory_mutation_reads::OwnerReachQuery {
                        id: *fid,
                        source_id: "default".into(),
                        policy: Some(alice_reach_pol.clone()),
                    })
                    .unwrap()
            );
        }
        for fid in clean_di_ids {
            assert!(
                store
                    .owner_reaches_fact(&crate::memory_mutation_reads::OwnerReachQuery {
                        id: *fid,
                        source_id: "default".into(),
                        policy: Some(alice_reach_pol.clone()),
                    })
                    .unwrap()
            );
        }

        // (15) Pass 24: fact_hidden_by_rederive resolves source_id:slug derivation_inputs,
        //      count_legacy_facts_pending excludes active withdrawn facts,
        //      and list_readers_sourced_fact_ids flags missing-target entity facts while preserving plain entityless rows
        put_in(
            "default",
            "notes/nr-p24-rust",
            json!({ "visibility": "world" }),
        );
        let nr_p24_page_id = {
            let r = store.read().unwrap();
            read_page(&*r, "default", "notes/nr-p24-rust")
                .unwrap()
                .unwrap()
                .id
        };
        store
            .mark_needs_rederive(&crate::generations::needs_rederive::MarkRederiveArgs {
                table: "pages".into(),
                ids: vec![nr_p24_page_id.to_string()],
                source_id: Some("default".into()),
                request_id: None,
                reason: "test_p24".into(),
                hidden_now: vec![],
            })
            .unwrap();
        let nr_slug_fact_id = store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [{
                        "entity_slug": "people/plain-p13",
                        "source_markdown_slug": "people/plain-p13",
                        "fact": "RUST_P24_SLUG_DI_REDERIVE",
                        "source": "manual",
                        "visibility": "world",
                    }],
                }))
                .unwrap(),
            )
            .unwrap()["ids"][0]
            .as_i64()
            .unwrap();
        store
            .record_derivation_inputs(
                &serde_json::from_value(json!({
                    "derived": { "table": "facts", "id": nr_slug_fact_id.to_string() },
                    "inputs": [{ "table": "pages", "id": "default:notes/nr-p24-rust" }],
                }))
                .unwrap(),
            )
            .unwrap();
        {
            let r = store.read().unwrap();
            let nr_row = crate::facts::read_fact(&*r, nr_slug_fact_id as u64)
                .unwrap()
                .unwrap();
            assert!(crate::facts::hidden_by_rederive(&*r, &nr_row).unwrap());
        }
        let p24_target_ids: Vec<i64> = store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [
                        {
                            "entity_slug": null,
                            "source_markdown_slug": "people/plain-p13",
                            "fact": "RUST_P24_PLAIN_ENTITYLESS",
                            "source": "manual",
                            "visibility": "world",
                        },
                        {
                            "entity_slug": "people/missing-target-p24",
                            "source_markdown_slug": "people/plain-p13",
                            "fact": "RUST_P24_MISSING_ENTITY_TARGET",
                            "source": "manual",
                            "visibility": "world",
                        },
                    ],
                }))
                .unwrap(),
            )
            .unwrap()["ids"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_i64().unwrap())
            .collect();
        assert_eq!(
            store
                .list_readers_sourced_fact_ids(&p24_target_ids)
                .unwrap(),
            vec![json!({ "id": p24_target_ids[1] })]
        );
        let src_with_path: crate::sources::SourceInput = serde_json::from_value(json!({
            "id": "p24-checkout",
            "local_path": "/tmp/p24-checkout",
        }))
        .unwrap();
        store.upsert_source(&src_with_path).unwrap();
        put_in(
            "p24-checkout",
            "people/pending-p24",
            json!({ "visibility": "world" }),
        );
        store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "p24-checkout",
                    "rows": [
                        {
                            "entity_slug": "people/pending-p24",
                            "source_markdown_slug": null,
                            "fact": "RUST_P24_PENDING_CLEAN",
                            "source": "manual",
                            "visibility": "world",
                        },
                        {
                            "entity_slug": "people/pending-p24",
                            "source_markdown_slug": null,
                            "fact": "RUST_P24_PENDING_WITHDRAWN",
                            "source": "manual",
                            "visibility": "world",
                        },
                    ],
                }))
                .unwrap(),
            )
            .unwrap();
        store
            .insert_fact_withdrawal(
                "p24-checkout",
                "world",
                "RUST_P24_PENDING_WITHDRAWN",
                "people/pending-p24",
                None,
            )
            .unwrap();
        let pending_counts = store.count_legacy_facts_pending("p24-checkout").unwrap();
        assert_eq!(
            pending_counts,
            vec![json!({ "entity_slug": "people/pending-p24", "n": 1 })]
        );

        // (16) Pass 25: non-member ownPage never bypasses caller own_page_policy or reader-restricted page guards in read_replacement_target
        put_in(
            "default",
            "notes/p25-reader-only",
            json!({ "visibility": "world", "readable_by": ["member:bob-example"] }),
        );
        let p25_ids = store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [
                        {
                            "entity_slug": null,
                            "source_markdown_slug": "notes/p25-reader-only",
                            "fact": "RUST_P25_READER_ONLY_NONMEMBER_OWN",
                            "source": "manual",
                            "visibility": "world",
                        },
                        {
                            "entity_slug": null,
                            "source_markdown_slug": "people/private-p13",
                            "fact": "RUST_P25_PRIV_NONMEMBER_OWN",
                            "source": "manual",
                            "visibility": "world",
                        },
                    ],
                }))
                .unwrap(),
            )
            .unwrap()["ids"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_i64().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(
            store
                .read_replacement_target(&serde_json::from_value(json!({
                    "targetId": p25_ids[0],
                    "sourceId": "default",
                    "excludePrivate": { "honorAliases": true, "entityPrivacy": false, "provenanceOnly": true, "ownerOnly": "fn" },
                    "ownPage": "notes/p25-reader-only",
                    "lock": false,
                })).unwrap())
                .unwrap(),
            None
        );
        assert_eq!(
            store
                .read_replacement_target(&serde_json::from_value(json!({
                    "targetId": p25_ids[1],
                    "sourceId": "default",
                    "excludePrivate": { "honorAliases": true, "entityPrivacy": false, "provenanceOnly": true, "ownerOnly": "fn" },
                    "ownPage": "people/private-p13",
                    "ownPagePolicy": { "honorAliases": true, "entityPrivacy": true, "identity": ["member:alice-example"], "ownerOnly": "fn" },
                    "lock": false,
                })).unwrap())
                .unwrap(),
            None
        );

        // Pass 27 regressions:
        // (1) list_facts_for_page excludes unfenced rows on an absent member slug (matching SQL factOriginAllowedOnSlugSql(..., false))
        let p27_absent_mem_id = store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [{
                        "entity_slug": "people/plain-p13",
                        "source_markdown_slug": "memory/members/bob-absent-p27",
                        "fact": "RUST_P27_ABSENT_MEMBER_UNFENCED",
                        "source": "mcp:remember",
                        "visibility": "world",
                    }],
                }))
                .unwrap(),
            )
            .unwrap()["ids"][0]
            .as_i64()
            .unwrap();
        let absent_mem_rows = store
            .list_facts_for_page(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "slug": "memory/members/bob-absent-p27",
                }))
                .unwrap(),
            )
            .unwrap();
        assert!(
            !absent_mem_rows
                .iter()
                .any(|r| r["id"] == json!(p27_absent_mem_id))
        );

        // (2) list_supersessions gates quarantine strictly on eligible=true (matching FactQuery::admits and SQL eligibilityClause)
        put_in(
            "default",
            "notes/quarantined-p27",
            json!({ "visibility": "world", "quarantine": { "reason": "test" } }),
        );
        let p27_q_old = store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [{
                        "entity_slug": "people/plain-p13",
                        "source_markdown_slug": "notes/quarantined-p27",
                        "fact": "RUST_P27_QUARANTINED_SUP_OLD",
                        "source": "manual",
                        "visibility": "world",
                    }],
                }))
                .unwrap(),
            )
            .unwrap()["ids"][0]
            .as_i64()
            .unwrap();
        let p27_q_new = store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [{
                        "entity_slug": "people/plain-p13",
                        "source_markdown_slug": "people/plain-p13",
                        "fact": "RUST_P27_QUARANTINED_SUP_NEW",
                        "source": "manual",
                        "visibility": "world",
                    }],
                }))
                .unwrap(),
            )
            .unwrap()["ids"][0]
            .as_i64()
            .unwrap();
        store
            .expire_fact(
                &serde_json::from_value(json!({
                    "id": p27_q_old,
                    "supersededBy": p27_q_new,
                }))
                .unwrap(),
            )
            .unwrap();
        let sup_no_elig = store
            .list_supersessions(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "limit": 50,
                    "eligible": false,
                }))
                .unwrap(),
            )
            .unwrap();
        assert!(sup_no_elig.iter().any(|r| r["id"] == json!(p27_q_old)));
        let sup_elig = store
            .list_supersessions(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "limit": 50,
                    "eligible": true,
                }))
                .unwrap(),
            )
            .unwrap();
        assert!(!sup_elig.iter().any(|r| r["id"] == json!(p27_q_old)));

        // Pass 28 regressions:
        // (1) read_member_page_withdrawal with deny_other_pages=true blocks held fact whose uncreated entity sits under an unsatisfied folder rule
        store.put_access_policy_state("default").unwrap();
        store
            .put_access_rule(rule("p28-secret", "restricted-p28/", true))
            .unwrap();
        let p28_held_id = store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [{
                        "entity_slug": "restricted-p28/uncreated",
                        "source_markdown_slug": "memory/unattributed",
                        "fact": "RUST_P28_DENY_OTHER_PAGES_HELD_RULED",
                        "source": "manual",
                        "visibility": "world",
                    }],
                }))
                .unwrap(),
            )
            .unwrap()["ids"][0]
            .as_i64()
            .unwrap();
        store
            .expire_fact(&serde_json::from_value(json!({ "id": p28_held_id })).unwrap())
            .unwrap();
        store
            .insert_fact_withdrawal(
                "default",
                "world",
                "RUST_P28_DENY_OTHER_PAGES_HELD_RULED",
                "restricted-p28/uncreated",
                None,
            )
            .unwrap();
        assert_eq!(
            store
                .read_member_page_withdrawal(
                    &serde_json::from_value(json!({
                        "sourceId": "default",
                        "visibility": "world",
                        "fact": "RUST_P28_DENY_OTHER_PAGES_HELD_RULED",
                        "entitySlug": "restricted-p28/uncreated",
                        "page": "memory/members/alice-example",
                        "owner": true,
                        "policy": {
                            "honorAliases": true,
                            "entityPrivacy": true,
                            "ownerOnly": "fn",
                        },
                        "denyOtherPages": true,
                    }))
                    .unwrap()
                )
                .unwrap(),
            None
        );

        // (2) owner_reaches_fact blocks held fact whose uncreated entity sits under an unsatisfied folder rule
        assert!(
            !store
                .owner_reaches_fact(
                    &serde_json::from_value(json!({
                        "id": p28_held_id,
                        "sourceId": "default",
                        "policy": {
                            "honorAliases": true,
                            "entityPrivacy": true,
                            "identity": ["member:alice-example"],
                            "ownerOnly": "fn",
                        },
                    }))
                    .unwrap()
                )
                .unwrap()
        );

        // (3) Pass 30: widening guard keeps protecting private facts even when withdrawn or on a soft-deleted page
        let p30_slug = "notes/rust-p30-softdel";
        put_in("default", p30_slug, json!({}));
        let trust_names =
            ["gbrain.write_trust_tier", "gbrain.write_trust_promotion"].map(String::from);
        store
            .apply_write_trust(
                &trust_names,
                &[
                    "operator_curated".to_string(),
                    "operator_curated".to_string(),
                ],
            )
            .unwrap();
        store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [
                        {
                            "entity_slug": "people/plain-p30",
                            "source_markdown_slug": p30_slug,
                            "fact": "RUST_P30_SOFTDEL_PRIVATE_WIDEN_GUARD",
                            "source": "manual",
                            "visibility": "private",
                        },
                    ],
                }))
                .unwrap(),
            )
            .unwrap();
        store.soft_delete_page(p30_slug, Some("default")).unwrap();
        store
            .insert_fact_withdrawal(
                "default",
                "private",
                "RUST_P30_SOFTDEL_PRIVATE_WIDEN_GUARD",
                "people/plain-p30",
                None,
            )
            .unwrap();
        let p30_restated = store
            .list_restated_private_copies(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "claim": "RUST_P30_SOFTDEL_PRIVATE_WIDEN_GUARD",
                    "entity": "people/plain-p30",
                    "writer": "agent_written",
                }))
                .unwrap(),
            )
            .unwrap();
        assert_eq!(p30_restated.len(), 1);
        let p30_ctx = crate::facts::FenceContext {
            writer: Some("agent_written".into()),
            opened: Vec::new(),
        };
        let p30_trusted = store
            .list_trusted_private_copies(
                "default",
                "people/plain-p30",
                &json!([{
                    "row_num": 1,
                    "fact": "RUST_P30_SOFTDEL_PRIVATE_WIDEN_GUARD",
                    "entity": "people/plain-p30",
                }])
                .to_string(),
                &p30_ctx,
            )
            .unwrap();
        assert_eq!(p30_trusted.len(), 1);
    }

    #[test]
    fn fact_origin_allowed_on_target_excludes_retired_rules_from_reader_subset_fallback() {
        run_retired_folder_rule_target_checks();
    }

    #[inline(never)]
    fn run_retired_folder_rule_target_checks() {
        let store = store();
        store.put_access_policy_state("default").unwrap();
        store
            .apply_access_rule_changes(
                "default",
                &serde_json::from_value(json!({
                    "remove": [],
                    "insert": [
                        {
                            "rule_id": "live-rule",
                            "prefix": "live/",
                            "readable_by": ["member:alice-example"],
                            "covers_derived": true,
                        },
                        {
                            "rule_id": "old-rule",
                            "prefix": "old/",
                            "readable_by": ["member:alice-example"],
                            "covers_derived": true,
                        },
                        {
                            "rule_id": "raw-rule",
                            "prefix": "raw/",
                            "readable_by": ["member:alice-example"],
                            "covers_derived": false,
                        },
                    ],
                    "pending": [],
                    "revision": 1,
                    "actor": "test",
                }))
                .unwrap(),
            )
            .unwrap();
        let put_page = |slug: &str| {
            let input: PageInput = serde_json::from_value(json!({
                "type": "note",
                "title": slug,
                "compiled_truth": "body",
                "timeline": "",
                "frontmatter": {},
            }))
            .unwrap();
            store
                .put_page(
                    slug,
                    &input,
                    &PutPageOptions {
                        source_id: Some("default".into()),
                        ..Default::default()
                    },
                )
                .unwrap();
        };
        put_page("live/origin");
        put_page("live/target");
        put_page("old/origin");
        put_page("old/target");
        put_page("raw/target");

        let inserted = store
            .insert_facts(
                &serde_json::from_value(json!({
                    "sourceId": "default",
                    "rows": [
                        {
                            "entity_slug": "people/plain-retired-test",
                            "source_markdown_slug": "live/origin",
                            "fact": "LIVE_RULE_FACT",
                            "source": "manual",
                            "visibility": "world",
                        },
                        {
                            "entity_slug": "people/plain-retired-test",
                            "source_markdown_slug": "old/origin",
                            "fact": "OLD_RULE_FACT",
                            "source": "manual",
                            "visibility": "world",
                        },
                    ],
                }))
                .unwrap(),
            )
            .unwrap();
        let live_fact_id = inserted["ids"][0].as_u64().unwrap();
        let old_fact_id = inserted["ids"][1].as_u64().unwrap();

        // Retire old-rule without restamping old/origin or old/target so both retain kept stamp default:old-rule.
        store
            .apply_access_rule_changes(
                "default",
                &serde_json::from_value(json!({
                    "remove": ["old-rule"],
                    "insert": [],
                    "pending": [],
                    "revision": 2,
                    "actor": "test",
                }))
                .unwrap(),
            )
            .unwrap();

        let read = store.read().unwrap();
        let live_target = read_page(&*read, "default", "live/target")
            .unwrap()
            .unwrap();
        let old_target = read_page(&*read, "default", "old/target").unwrap().unwrap();
        let live_fact = super::super::read_fact(&*read, live_fact_id)
            .unwrap()
            .unwrap();
        let old_fact = super::super::read_fact(&*read, old_fact_id)
            .unwrap()
            .unwrap();
        assert_eq!(
            live_fact.source_markdown_slug.as_deref(),
            Some("live/origin")
        );
        assert_eq!(old_fact.source_markdown_slug.as_deref(), Some("old/origin"));
        assert_eq!(
            retired_rules(&*read, "default", old_target.id)
                .unwrap()
                .len(),
            1
        );
        let mut oo = OwnerOnlyCache::default();
        let form = OwnerOnlyForm::Fn;

        // (1) Target stamped with only a retired rule must deny a fact from a live folder-ruled origin
        //     (retired stub's empty readable_by must not vacuously satisfy live origin's reader subset).
        assert!(
            !fact_origin_allowed_on_target_full(
                &*read,
                &live_fact,
                Some(&old_target),
                None,
                form,
                false,
                false,
                &mut oo,
            )
            .unwrap()
        );

        // (2) Origin stamped with a retired rule must be denied on a target with only a different live rule.
        assert!(
            !fact_origin_allowed_on_target_full(
                &*read,
                &old_fact,
                Some(&live_target),
                None,
                form,
                false,
                false,
                &mut oo,
            )
            .unwrap()
        );

        // (3) Origin and target sharing the exact same retired rule ID remain allowed.
        assert!(
            fact_origin_allowed_on_target_full(
                &*read,
                &old_fact,
                Some(&old_target),
                None,
                form,
                false,
                false,
                &mut oo,
            )
            .unwrap()
        );

        // (4) Origin under a covers_derived=true folder rule must NOT downgrade onto a
        //     covers_derived=false target rule even when readable_by is identical.
        let raw_target = read_page(&*read, "default", "raw/target").unwrap().unwrap();
        assert!(
            !fact_origin_allowed_on_target_full(
                &*read,
                &live_fact,
                Some(&raw_target),
                None,
                form,
                false,
                false,
                &mut oo,
            )
            .unwrap()
        );
    }
}
