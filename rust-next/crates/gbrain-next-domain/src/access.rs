//! Fail-closed `CallerAccess` privacy lattice and compile-time trust-ceiling guards
//! for the M0 standalone foundation.
//!
//! Remote privacy and member-access restrictions are unconditionally enforced (no
//! operator relaxation hatches or speculative multi-tenant server flags exist in M0).
//! Every field on `RemotePolicy`, `WireCallerAccess`, and `WireAccessScope` has a
//! direct compiler-checked consumer and negative test.

use std::collections::HashMap;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::errors::KernelError;
use crate::primitives::{
    MemberId, NonEmptyVec, PageSlug, Principal, QualifiedRuleId, SafeText, SourceNamespace,
    is_valid_folder_prefix,
};

/// Prefix for a member's own memory page (`src/core/access/principals.ts`).
pub const MEMBER_PAGE_PREFIX: &str = "memory/members/";

const fn default_true() -> bool {
    true
}

/// Immutable handle-level trust ceiling fixed at `open()`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum HandleTrustCeiling {
    /// Trusted local CLI handle.
    LocalFull,
    /// Untrusted remote/MCP handle (`serve-stdio`): rejects `TrustedLocal`.
    RemoteOnly,
}

/// Capability token proving the handle holds `HandleTrustCeiling::LocalFull`.
///
/// ```compile_fail
/// use gbrain_next_domain::LocalAuthority;
/// let _forged = LocalAuthority { _private: () };
/// ```
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LocalAuthority {
    _private: (),
}

impl LocalAuthority {
    /// Mints a `LocalAuthority` token ONLY when `ceiling == HandleTrustCeiling::LocalFull`.
    pub fn from_ceiling(ceiling: HandleTrustCeiling) -> Result<Self, KernelError> {
        match ceiling {
            HandleTrustCeiling::LocalFull => Ok(Self { _private: () }),
            HandleTrustCeiling::RemoteOnly => Err(KernelError::UnauthorizedScope {
                message: "remote_only handle cannot acquire local trust authority".to_owned(),
            }),
        }
    }
}

/// Type-level capability token proving a handle is strictly `RemoteOnly`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct RemoteOnlyToken {
    _private: (),
}

impl RemoteOnlyToken {
    /// Constructs a `RemoteOnlyToken`.
    pub const fn new() -> Self {
        Self { _private: () }
    }
}

/// Compile-time guard for execution contexts bound strictly to `RemoteOnly`.
///
/// ```compile_fail
/// use gbrain_next_domain::{HandleTrustCeiling, LocalAuthority, LocalScope, RemoteExecutionGuard};
/// let local_auth = LocalAuthority::from_ceiling(HandleTrustCeiling::LocalFull).unwrap();
/// RemoteExecutionGuard::new().authorize(LocalScope::new(&local_auth, false, true));
/// ```
#[derive(Debug, Clone, Copy, Default)]
pub struct RemoteExecutionGuard {
    _marker: RemoteOnlyToken,
}

impl RemoteExecutionGuard {
    /// Creates a new `RemoteOnly` execution guard.
    pub const fn new() -> Self {
        Self {
            _marker: RemoteOnlyToken::new(),
        }
    }
    /// Accepts ONLY a validated `RemoteScope`; local scopes fail to compile here.
    pub fn authorize(&self, scope: RemoteScope) -> AccessScope {
        scope.into_access_scope()
    }
}

/// Strongly typed local-only scope constructible only with `&LocalAuthority`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalScope {
    exclude_private: bool,
    include_deleted: bool,
}

impl LocalScope {
    /// Constructs a local scope using a verified `&LocalAuthority`.
    pub const fn new(
        _authority: &LocalAuthority,
        exclude_private: bool,
        include_deleted: bool,
    ) -> Self {
        Self {
            exclude_private,
            include_deleted,
        }
    }
}

/// Strongly typed remote-only scope enforcing `require_safe_chunks = true` and `include_deleted = false`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteScope {
    caller: Box<CallerAccess>,
    source_filter: Option<NonEmptyVec<SourceNamespace>>,
    policy_capabilities_required: PolicyCaps,
}

impl RemoteScope {
    /// Constructs a validated remote scope from an already-validated `CallerAccess`.
    pub fn new(
        caller: CallerAccess,
        source_filter: Option<NonEmptyVec<SourceNamespace>>,
        policy_capabilities_required: PolicyCaps,
    ) -> Self {
        Self {
            caller: Box::new(caller),
            source_filter,
            policy_capabilities_required,
        }
    }
    /// Converts this `RemoteScope` into a canonical `AccessScope`.
    pub fn into_access_scope(self) -> AccessScope {
        AccessScope {
            caller: TrustCaller::Remote(self.caller),
            source_filter: self.source_filter,
            require_safe_chunks: true,
            policy_capabilities_required: self.policy_capabilities_required,
        }
    }
}

/// Normalized audience entry (`member:<id>`, `group:<g>`, or `guest`).
#[derive(
    Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema,
)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum AudienceEntry {
    /// Named member or group principal.
    Principal(Principal),
    /// Unauthenticated/guest participant (meets no `readable_by` list).
    Guest,
}

/// Pending or invalid folder coverage prefix (`private-visibility.ts:406`).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct FolderCoverage {
    /// Source identifier covered by the narrowing/invalid policy (validated at eval time).
    pub source_id: SafeText,
    /// Empty string hides the entire source; trailing `/` hides folder prefix; else exact slug.
    pub prefix: SafeText,
}

/// Fresh brain-level remote policy snapshot read at request start.
///
/// Defaults are strictly fail-closed (`owner_member: None`, all opt-ins `false`).
/// Every field is actively enforced in `CallerAccess::from_wire`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct RemotePolicy {
    /// Owner member id configured on the brain (required for remote `owner = true`).
    #[serde(default)]
    pub owner_member: Option<MemberId>,
    /// Owner opt-in `access.owner_reads_restricted`.
    #[serde(default)]
    pub owner_reads_restricted: bool,
    /// Operator opt-in `access.members_read_lineage` for single bound non-owner members.
    #[serde(default)]
    pub members_read_lineage: bool,
    /// Multi-member enforcement: when `true`, unbound remote callers are refused.
    #[serde(default)]
    pub enforce_bound_caller: bool,
    /// True when host policy state could not be read; fails closed on unbound callers
    /// and disables all owner, lineage, and private-source privileges.
    #[serde(default)]
    pub serves_unknown: bool,
}

/// Wire `CallerAccess` record validated fail-closed into an immutable `CallerAccess`.
///
/// Every field has an explicit compiler-checked consumer and negative test; remote
/// privacy and member-access restrictions are unconditionally enforced in M0.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct WireCallerAccess {
    /// Single-caller principals (at most one `member:<id>`, plus optional `group:<g>` principals).
    #[serde(default)]
    pub identity: Vec<Principal>,
    /// Asserted shared-agent audience (`Guest` or empty fails closed; >1 triggers intersection).
    #[serde(default)]
    pub audience: Option<Vec<AudienceEntry>>,
    /// Expanded per-audience-entry identities when `audience` has > 1 entry.
    #[serde(default)]
    pub audience_identities: Vec<Vec<Principal>>,
    /// Source-qualified folder-rule ids satisfied by a bound caller.
    #[serde(default)]
    pub satisfied_rule_ids: Vec<QualifiedRuleId>,
    /// Prefixes reading as nobody due to pending narrowing or invalid policy.
    #[serde(default)]
    pub folder_coverage: Vec<FolderCoverage>,
    /// Sources whose private pages a direct single-member grant may read (`GBRA-156`; never facts).
    #[serde(default)]
    pub private_readable_sources: Vec<SourceNamespace>,
    /// Sources whose private facts a direct single-member grant may read (`GBRA-575`).
    #[serde(default)]
    pub private_fact_sources: Vec<SourceNamespace>,
    /// Verified direct owner privilege (requires explicit `remote_policy.owner_member` match,
    /// single `member:` identity, `audience: None`, and `labelled_only: false`).
    #[serde(default)]
    pub owner: bool,
    /// Lineage read permission for derived pages/facts (requires direct single `member:`
    /// identity and explicit `remote_policy` permission).
    #[serde(default)]
    pub lineage: bool,
    /// Owner opt-in to read restricted non-member pages (requires `owner && lineage`
    /// and `remote_policy.owner_reads_restricted`).
    #[serde(default)]
    pub owner_reads_restricted: bool,
    /// Labelled-only grant: caller reads ONLY pages naming it (never on `owner`;
    /// facts require `lineage` except caller's own named `memory/members/<id>` page).
    #[serde(default)]
    pub labelled_only: bool,
    /// Local `--as <member>` read forcing remote read policy on a `LocalFull` handle.
    #[serde(default)]
    pub apply_remote_read_policy: bool,
    /// Fresh brain-level remote policy snapshot read at request start.
    #[serde(default)]
    pub remote_policy: Option<RemotePolicy>,
}

/// Validated, immutable `CallerAccess` record enforcing fail-closed M0 access invariants.
///
/// Mutating fields after validation is rejected at compile time (only read-only `Deref` is exposed):
///
/// ```compile_fail
/// use gbrain_next_domain::CallerAccess;
/// let mut access = CallerAccess::fail_closed_remote();
/// access.owner = true;
/// ```
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CallerAccess(WireCallerAccess);

impl std::ops::Deref for CallerAccess {
    type Target = WireCallerAccess;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl CallerAccess {
    /// Returns the fail-closed default remote `CallerAccess`.
    pub fn fail_closed_remote() -> Self {
        Self::from_wire(WireCallerAccess::default()).expect("default WireCallerAccess is valid")
    }

    /// Validates and normalizes a `WireCallerAccess` record with unconditional fail-closed
    /// remote privacy and member-access enforcement.
    pub fn from_wire(mut wire: WireCallerAccess) -> Result<Self, KernelError> {
        let dedup_identity = dedup_sorted(wire.identity);
        let raw_member_ids: Vec<&str> = dedup_identity
            .iter()
            .filter_map(Principal::member_id)
            .collect();
        if raw_member_ids.len() > 1 {
            return Err(KernelError::UnauthorizedScope {
                message:
                    "single-caller identity cannot contain multiple member principals (OR-union forbidden)"
                        .to_owned(),
            });
        }
        wire.identity = dedup_identity;

        let has_audience = wire.audience.is_some();
        let audience_len = wire.audience.as_ref().map_or(0, Vec::len);
        if audience_len <= 1 && !wire.audience_identities.is_empty() {
            return Err(KernelError::UnauthorizedScope {
                message:
                    "audience_identities must be empty unless audience has more than one entry"
                        .to_owned(),
            });
        }
        if audience_len > 1 && wire.audience_identities.len() != audience_len {
            return Err(KernelError::UnauthorizedScope {
                message:
                    "multi-principal audience requires matching audience_identities cardinality"
                        .to_owned(),
            });
        }

        let has_guest_or_empty_audience = wire.audience.as_ref().is_some_and(|entries| {
            entries.is_empty() || entries.iter().any(|e| matches!(e, AudienceEntry::Guest))
        });
        let multi_audience = audience_len > 1;

        if has_guest_or_empty_audience {
            wire.identity.clear();
            wire.audience_identities.clear();
            wire.satisfied_rule_ids.clear();
        } else if multi_audience {
            wire.identity.clear();
            wire.audience_identities = wire
                .audience_identities
                .into_iter()
                .map(dedup_sorted)
                .collect();
            if let Some(ref entries) = wire.audience {
                for (aud_entry, id_set) in entries.iter().zip(wire.audience_identities.iter()) {
                    if id_set.is_empty() {
                        continue;
                    }
                    if let AudienceEntry::Principal(p) = aud_entry {
                        if let Some(aud_member) = p.member_id() {
                            let member_ids: Vec<&str> =
                                id_set.iter().filter_map(Principal::member_id).collect();
                            if member_ids.len() != 1 || member_ids[0] != aud_member {
                                return Err(KernelError::UnauthorizedScope {
                                    message: "multi-principal audience_identities entry does not match its member audience principal".to_owned(),
                                });
                            }
                        } else if id_set.as_slice() != [p.clone()] {
                            return Err(KernelError::UnauthorizedScope {
                                message: "multi-principal audience_identities entry does not equal its group audience principal".to_owned(),
                            });
                        }
                    }
                }
            }
            let has_bound_audience = !wire.audience_identities.is_empty()
                && wire.audience_identities.iter().all(|id| !id.is_empty());
            wire.satisfied_rule_ids = if has_bound_audience {
                dedup_sorted(wire.satisfied_rule_ids)
            } else {
                Vec::new()
            };
        } else {
            wire.audience_identities.clear();
            wire.satisfied_rule_ids = if wire.identity.is_empty() {
                Vec::new()
            } else {
                dedup_sorted(wire.satisfied_rule_ids)
            };
        }

        let caller_member_ids: Vec<&str> = wire
            .identity
            .iter()
            .filter_map(Principal::member_id)
            .collect();

        if let Some([AudienceEntry::Principal(p)]) = wire.audience.as_deref() {
            if let Some(aud_member) = p.member_id() {
                if caller_member_ids.as_slice() != [aud_member] {
                    return Err(KernelError::UnauthorizedScope {
                        message: "single-member audience must match caller member identity"
                            .to_owned(),
                    });
                }
            } else if wire.identity.as_slice() != [p.clone()] {
                return Err(KernelError::UnauthorizedScope {
                    message:
                        "single-group audience requires identity to equal that group principal"
                            .to_owned(),
                });
            }
        }

        if wire.owner {
            if wire.labelled_only {
                return Err(KernelError::UnauthorizedScope {
                    message: "labelled_only grant cannot be combined with owner privileges"
                        .to_owned(),
                });
            }
            if has_audience {
                return Err(KernelError::UnauthorizedScope {
                    message: "owner privileges cannot be combined with a shared-agent audience"
                        .to_owned(),
                });
            }
            if caller_member_ids.len() != 1 {
                return Err(KernelError::UnauthorizedScope {
                    message: "owner privileges require exactly one member principal in identity"
                        .to_owned(),
                });
            }
            let Some(ref pol) = wire.remote_policy else {
                return Err(KernelError::UnauthorizedScope {
                    message: "owner privileges require an explicit remote_policy snapshot"
                        .to_owned(),
                });
            };
            if pol.serves_unknown {
                return Err(KernelError::UnauthorizedScope {
                    message: "owner privileges refused while remote_policy.serves_unknown is true"
                        .to_owned(),
                });
            }
            match pol.owner_member.as_ref() {
                Some(owner_member) if owner_member.as_str() == caller_member_ids[0] => {}
                None => {
                    return Err(KernelError::UnauthorizedScope {
                        message:
                            "owner privileges refused because remote_policy.owner_member is unset"
                                .to_owned(),
                    });
                }
                Some(_) => {
                    return Err(KernelError::UnauthorizedScope {
                        message: "owner identity does not match remote_policy.owner_member"
                            .to_owned(),
                    });
                }
            }
        }

        let is_direct_single_member = !has_audience && caller_member_ids.len() == 1;
        let policy_serves_unknown = wire
            .remote_policy
            .as_ref()
            .is_some_and(|pol| pol.serves_unknown);

        let policy_allows_lineage = wire
            .remote_policy
            .as_ref()
            .is_some_and(|pol| !pol.serves_unknown && (wire.owner || pol.members_read_lineage));
        wire.lineage = wire.lineage && is_direct_single_member && policy_allows_lineage;

        let policy_allows_owner_restricted = wire
            .remote_policy
            .as_ref()
            .is_some_and(|pol| !pol.serves_unknown && pol.owner_reads_restricted);
        wire.owner_reads_restricted = wire.owner
            && wire.lineage
            && wire.owner_reads_restricted
            && policy_allows_owner_restricted;

        let allow_private_grants =
            is_direct_single_member && !wire.labelled_only && !policy_serves_unknown;
        wire.private_readable_sources = if allow_private_grants {
            dedup_sorted(wire.private_readable_sources)
        } else {
            Vec::new()
        };
        wire.private_fact_sources = if allow_private_grants {
            dedup_sorted(wire.private_fact_sources)
        } else {
            Vec::new()
        };

        if let Some(ref pol) = wire.remote_policy {
            let has_bound_audience = !wire.audience_identities.is_empty()
                && wire.audience_identities.iter().all(|id| !id.is_empty());
            let unbound = wire.identity.is_empty() && !has_bound_audience;
            if unbound && pol.serves_unknown {
                return Err(KernelError::UnauthorizedScope {
                    message:
                        "unbound remote caller refused while remote_policy.serves_unknown is true"
                            .to_owned(),
                });
            }
            if unbound && pol.enforce_bound_caller {
                return Err(KernelError::UnauthorizedScope {
                    message: "unbound remote caller refused while remote_policy.enforce_bound_caller is true"
                        .to_owned(),
                });
            }
        }

        Ok(Self(wire))
    }

    /// Returns the caller's own `memory/members/<id>` slug for a direct single-member lineage read.
    pub fn lineage_own_member_page(&self) -> Option<String> {
        self.lineage
            .then(|| self.identity.iter().find_map(Principal::member_id))
            .flatten()
            .map(|m| format!("{MEMBER_PAGE_PREFIX}{m}"))
    }

    /// Returns every identity that must satisfy `readable_by` (one per audience entry, else own).
    pub fn effective_identities(&self) -> Vec<&[Principal]> {
        if self.audience_identities.is_empty() {
            vec![self.identity.as_slice()]
        } else {
            self.audience_identities.iter().map(Vec::as_slice).collect()
        }
    }
}

/// Policy capability flags required by a scope.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct PolicyCaps {
    /// Multi-principal shared-agent audience intersection.
    #[serde(default)]
    pub audiences: bool,
    /// Source-qualified folder rules.
    #[serde(default)]
    pub folder_rules: bool,
    /// Pending or invalid folder coverage prefixes.
    #[serde(default)]
    pub pending_coverage: bool,
    /// Derived-origin lineage access evaluation.
    #[serde(default)]
    pub lineage: bool,
    /// Owner-only source isolation.
    #[serde(default)]
    pub owner_only: bool,
    /// Labelled-only grant narrowing (`GBRA-108 design 1`).
    #[serde(default)]
    pub labelled_only: bool,
}

impl PolicyCaps {
    /// Returns the complete set of policy capabilities implemented by `gbrain-next-domain`.
    pub const fn all_supported() -> Self {
        Self {
            audiences: true,
            folder_rules: true,
            pending_coverage: true,
            lineage: true,
            owner_only: true,
            labelled_only: true,
        }
    }

    /// Verifies that every required capability bit is supported by the active engine.
    pub fn validate_supported(&self, supported: &Self) -> Result<(), KernelError> {
        for (req, avail, name) in [
            (self.audiences, supported.audiences, "audiences"),
            (self.folder_rules, supported.folder_rules, "folder_rules"),
            (
                self.pending_coverage,
                supported.pending_coverage,
                "pending_coverage",
            ),
            (self.lineage, supported.lineage, "lineage"),
            (self.owner_only, supported.owner_only, "owner_only"),
            (self.labelled_only, supported.labelled_only, "labelled_only"),
        ] {
            if req && !avail {
                return Err(KernelError::CapabilityUnsupported {
                    capability: name.to_owned(),
                    message: format!("required policy capability '{name}' is unsupported"),
                });
            }
        }
        Ok(())
    }
}

/// Canonical caller trust classification inside `AccessScope`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrustCaller {
    /// Local CLI caller holding verified `LocalAuthority`.
    TrustedLocal {
        /// Whether private pages are hidden.
        exclude_private: bool,
        /// Whether soft-deleted pages are included.
        include_deleted: bool,
    },
    /// Untrusted remote/MCP caller carrying the validated `CallerAccess` lattice.
    Remote(Box<CallerAccess>),
}

/// Canonical wire access scope deserialized with fail-closed defaults:
/// omitted `remote` => `true`, omitted `exclude_private` => `true`, unknown fields rejected.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct WireAccessScope {
    /// Defaults to `true` (fail closed) when omitted.
    #[serde(default = "default_true")]
    pub remote: bool,
    /// Defaults to `true` (fail closed) when omitted.
    #[serde(default = "default_true")]
    pub exclude_private: bool,
    /// Defaults to `false` when omitted.
    #[serde(default)]
    pub include_deleted: bool,
    /// Validated `CallerAccess` record.
    #[serde(default)]
    pub caller_access: Option<WireCallerAccess>,
    /// Optional non-empty source namespace filter.
    #[serde(default)]
    pub source_filter: Option<NonEmptyVec<SourceNamespace>>,
    /// Takes holder allow-list — explicitly refused on standalone Direction B (`engine_capability_missing: takes`).
    #[serde(default)]
    pub takes_holders_allow_list: Option<Vec<SafeText>>,
    /// Policy capabilities required by this call.
    #[serde(default)]
    pub policy_capabilities_required: PolicyCaps,
}

impl Default for WireAccessScope {
    fn default() -> Self {
        Self {
            remote: true,
            exclude_private: true,
            include_deleted: false,
            caller_access: None,
            source_filter: None,
            takes_holders_allow_list: None,
            policy_capabilities_required: PolicyCaps::default(),
        }
    }
}

impl WireAccessScope {
    /// Converts untrusted wire JSON into a validated `AccessScope`, enforcing
    /// immutable `HandleTrustCeiling`.
    pub fn into_access_scope(
        self,
        ceiling: HandleTrustCeiling,
    ) -> Result<AccessScope, KernelError> {
        if self.takes_holders_allow_list.is_some() {
            return Err(KernelError::CapabilityUnsupported {
                capability: "takes".to_owned(),
                message: "takes_holders_allow_list is unsupported on standalone Direction B"
                    .to_owned(),
            });
        }
        self.policy_capabilities_required
            .validate_supported(&PolicyCaps::all_supported())?;
        if !self.remote {
            let auth = LocalAuthority::from_ceiling(ceiling)?;
            if let Some(wire_access) = self.caller_access {
                if wire_access.apply_remote_read_policy {
                    if !self.exclude_private {
                        return Err(KernelError::UnauthorizedScope {
                            message: "apply_remote_read_policy cannot set exclude_private=false"
                                .to_owned(),
                        });
                    }
                    if self.include_deleted {
                        return Err(KernelError::UnauthorizedScope {
                            message: "apply_remote_read_policy cannot set include_deleted=true"
                                .to_owned(),
                        });
                    }
                    let validated = CallerAccess::from_wire(wire_access)?;
                    return Ok(AccessScope::remote(
                        validated,
                        self.source_filter,
                        self.policy_capabilities_required,
                    ));
                }
                return Err(KernelError::UnauthorizedScope {
                    message: "caller_access cannot be supplied with remote=false unless apply_remote_read_policy=true".to_owned(),
                });
            }
            return Ok(AccessScope::trusted_local(
                &auth,
                self.exclude_private,
                self.include_deleted,
                self.source_filter,
                self.policy_capabilities_required,
            ));
        }
        if !self.exclude_private {
            return Err(KernelError::UnauthorizedScope {
                message: "remote caller cannot set exclude_private=false".to_owned(),
            });
        }
        if self.include_deleted {
            return Err(KernelError::UnauthorizedScope {
                message: "remote caller cannot set include_deleted=true".to_owned(),
            });
        }
        let validated = CallerAccess::from_wire(self.caller_access.unwrap_or_default())?;
        Ok(AccessScope::remote(
            validated,
            self.source_filter,
            self.policy_capabilities_required,
        ))
    }
}

/// Validated, immutable execution access scope.
///
/// Direct struct construction fails to compile:
/// ```compile_fail
/// use gbrain_next_domain::{AccessScope, PolicyCaps, TrustCaller};
/// let _forged = AccessScope {
///     caller: TrustCaller::TrustedLocal { exclude_private: false, include_deleted: true },
///     source_filter: None,
///     require_safe_chunks: false,
///     policy_capabilities_required: PolicyCaps::default(),
/// };
/// ```
///
/// Passing `RemoteOnlyToken` as `&LocalAuthority` fails to compile:
/// ```compile_fail
/// use gbrain_next_domain::{AccessScope, PolicyCaps, RemoteOnlyToken};
/// let _scope = AccessScope::trusted_local(&RemoteOnlyToken::new(), false, true, None, PolicyCaps::default());
/// ```
///
/// Mutating `require_safe_chunks` on a remote scope fails to compile:
/// ```compile_fail
/// use gbrain_next_domain::{AccessScope, CallerAccess, PolicyCaps};
/// let mut scope = AccessScope::remote(CallerAccess::fail_closed_remote(), None, PolicyCaps::default());
/// scope.require_safe_chunks = false;
/// ```
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessScope {
    caller: TrustCaller,
    source_filter: Option<NonEmptyVec<SourceNamespace>>,
    require_safe_chunks: bool,
    policy_capabilities_required: PolicyCaps,
}

impl AccessScope {
    /// Constructs a `TrustedLocal` scope proving `LocalAuthority`.
    pub fn trusted_local(
        _authority: &LocalAuthority,
        exclude_private: bool,
        include_deleted: bool,
        source_filter: Option<NonEmptyVec<SourceNamespace>>,
        policy_capabilities_required: PolicyCaps,
    ) -> Self {
        Self {
            caller: TrustCaller::TrustedLocal {
                exclude_private,
                include_deleted,
            },
            source_filter,
            require_safe_chunks: false,
            policy_capabilities_required,
        }
    }

    /// Constructs a remote scope (always forces `require_safe_chunks = true`).
    pub fn remote(
        caller: CallerAccess,
        source_filter: Option<NonEmptyVec<SourceNamespace>>,
        policy_capabilities_required: PolicyCaps,
    ) -> Self {
        Self {
            caller: TrustCaller::Remote(Box::new(caller)),
            source_filter,
            require_safe_chunks: true,
            policy_capabilities_required,
        }
    }

    /// Returns the caller trust variant.
    pub fn caller(&self) -> &TrustCaller {
        &self.caller
    }
    /// Returns the optional source namespace filter.
    pub fn source_filter(&self) -> Option<&NonEmptyVec<SourceNamespace>> {
        self.source_filter.as_ref()
    }
    /// Returns whether unsafe chunks must be excluded.
    pub const fn require_safe_chunks(&self) -> bool {
        self.require_safe_chunks
    }
    /// Returns the policy capability flags required by this scope.
    pub const fn policy_capabilities_required(&self) -> PolicyCaps {
        self.policy_capabilities_required
    }
    /// Returns whether this scope represents a remote caller.
    pub const fn is_remote(&self) -> bool {
        matches!(self.caller, TrustCaller::Remote(_))
    }
}

/// Interned handle referencing one policy row inside `PolicySetTable`.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema,
)]
#[serde(transparent)]
pub struct AclRef(pub u32);

/// Reader restriction state matching `normalizeReaders()` in `principals.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum PageReaders {
    /// No `readable_by` key present.
    Unrestricted,
    /// Arbitrary-size normalized allow-list (never 64-bit truncated).
    AllowList(Vec<Principal>),
    /// Present but malformed `readable_by` (`!nobody`): readable by no remote caller.
    Nobody,
}

/// Policy metadata for one indexed page or chunk stored inside `PolicySetTable`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ChunkPolicyMeta {
    /// Owning source namespace.
    pub source_id: SourceNamespace,
    /// Normalized page slug.
    pub slug: PageSlug,
    /// Whether the page has `visibility: private` (or derived private origin).
    pub is_private: bool,
    /// Whether the page is soft-deleted.
    pub is_deleted: bool,
    /// Whether the chunk passed safety classification.
    pub is_safe_chunk: bool,
    /// Whether the page belongs to an `owner_only` source.
    pub owner_only: bool,
    /// Whether this is a derived page (`atom`, `question`, `concept`, `event`, or `derived_from`).
    pub is_derived: bool,
    /// Whether any origin of this derived page restricts general callers.
    pub derived_origin_restricted: bool,
    /// Whether this derived page originates from another member's `memory/members/<other>` page
    /// (never opened by `owner_reads_restricted`, matching `private-visibility.ts:384`).
    pub derived_from_other_member_memory: bool,
    /// Principals for whom EVERY origin of this derived page is readable/labelled under lineage.
    pub derived_origin_labelled_for: Vec<Principal>,
    /// Normalized `readable_by` list (supports >64 principals).
    pub page_readers: PageReaders,
    /// Applied source-qualified folder rule ids covering this page.
    pub folder_rule_ids: Vec<QualifiedRuleId>,
}

impl ChunkPolicyMeta {
    /// Convenience constructor for a safe, non-deleted, unrestricted world page.
    pub fn public_world(source_id: SourceNamespace, slug: PageSlug) -> Self {
        Self {
            source_id,
            slug,
            is_private: false,
            is_deleted: false,
            is_safe_chunk: true,
            owner_only: false,
            is_derived: false,
            derived_origin_restricted: false,
            derived_from_other_member_memory: false,
            derived_origin_labelled_for: Vec::new(),
            page_readers: PageReaders::Unrestricted,
            folder_rule_ids: Vec::new(),
        }
    }

    /// Evaluates the fail-closed page privacy lattice for this policy metadata.
    pub fn allows(&self, scope: &AccessScope) -> bool {
        if let Some(filter) = scope.source_filter()
            && !filter.as_slice().contains(&self.source_id)
        {
            return false;
        }
        match scope.caller() {
            TrustCaller::TrustedLocal {
                exclude_private,
                include_deleted,
            } => (!self.is_deleted || *include_deleted) && (!self.is_private || !*exclude_private),
            TrustCaller::Remote(access) => {
                evaluate_remote_access(self, access, scope.require_safe_chunks())
            }
        }
    }

    /// Evaluates the fail-closed fact privacy lattice (`GBRA-575` / `GST-2089`)
    /// for this policy metadata.
    pub fn allows_fact(&self, scope: &AccessScope) -> bool {
        if let Some(filter) = scope.source_filter()
            && !filter.as_slice().contains(&self.source_id)
        {
            return false;
        }
        match scope.caller() {
            TrustCaller::TrustedLocal {
                exclude_private,
                include_deleted,
            } => (!self.is_deleted || *include_deleted) && (!self.is_private || !*exclude_private),
            TrustCaller::Remote(access) => {
                evaluate_remote_fact_access(self, access, scope.require_safe_chunks())
            }
        }
    }
}

/// Immutable interned ACL side table avoiding 64-bit principal bitmask overflow.
#[derive(Debug, Clone, Default)]
pub struct PolicySetTable {
    entries: Vec<ChunkPolicyMeta>,
    index: HashMap<ChunkPolicyMeta, AclRef>,
}

impl PolicySetTable {
    /// Creates an empty `PolicySetTable`.
    pub fn new() -> Self {
        Self::default()
    }

    /// Interns a policy metadata record in O(1) amortized time and returns its `AclRef`.
    pub fn intern(&mut self, meta: ChunkPolicyMeta) -> Result<AclRef, KernelError> {
        if let Some(&existing) = self.index.get(&meta) {
            return Ok(existing);
        }
        let idx = u32::try_from(self.entries.len()).map_err(|_| {
            KernelError::invalid_argument("acl_ref", "policy table capacity exceeded u32::MAX")
        })?;
        let acl_ref = AclRef(idx);
        self.index.insert(meta.clone(), acl_ref);
        self.entries.push(meta);
        Ok(acl_ref)
    }

    /// Looks up the interned `ChunkPolicyMeta` for `acl_ref`.
    pub fn get(&self, acl_ref: AclRef) -> Option<&ChunkPolicyMeta> {
        self.entries.get(acl_ref.0 as usize)
    }

    /// Returns the number of interned policy rows.
    pub fn len(&self) -> usize {
        self.entries.len()
    }
    /// Returns whether the policy table is empty.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Evaluates the fail-closed page privacy lattice (out-of-bounds => `false`).
    pub fn allows(&self, acl_ref: AclRef, scope: &AccessScope) -> bool {
        self.entries
            .get(acl_ref.0 as usize)
            .is_some_and(|meta| meta.allows(scope))
    }

    /// Evaluates the fail-closed fact privacy lattice (`GBRA-575` / `GST-2089`):
    /// private facts require verified `access.owner` or `access.private_fact_sources`
    /// ONLY — never `private_readable_sources`, and `labelled_only` without `lineage`
    /// is restricted strictly to the caller's own named `memory/members/<id>` page.
    pub fn allows_fact(&self, acl_ref: AclRef, scope: &AccessScope) -> bool {
        self.entries
            .get(acl_ref.0 as usize)
            .is_some_and(|meta| meta.allows_fact(scope))
    }
}

/// Sealed scoped view ensuring callers can only inspect records authorized by an `&AccessScope`.
///
/// ```compile_fail
/// use gbrain_next_domain::{AclRef, PolicySetTable, ScopedView};
/// let table = PolicySetTable::new();
/// let view = ScopedView::new(&table, vec![(AclRef(0), "secret-note")]);
/// let _leaked = view.records;
/// ```
#[derive(Debug)]
pub struct ScopedView<'a, T> {
    policy_table: &'a PolicySetTable,
    records: Vec<(AclRef, T)>,
}

impl<'a, T> ScopedView<'a, T> {
    /// Creates a new sealed view over `(AclRef, T)` records bound to `policy_table`.
    pub fn new(policy_table: &'a PolicySetTable, records: Vec<(AclRef, T)>) -> Self {
        Self {
            policy_table,
            records,
        }
    }

    /// Returns only records authorized under `scope`.
    pub fn iter_authorized<'s>(&'s self, scope: &'s AccessScope) -> impl Iterator<Item = &'s T> {
        self.records
            .iter()
            .filter(move |(acl_ref, _)| self.policy_table.allows(*acl_ref, scope))
            .map(|(_, record)| record)
    }
}

fn evaluate_remote_base(
    meta: &ChunkPolicyMeta,
    access: &CallerAccess,
    require_safe_chunks: bool,
) -> bool {
    if meta.is_deleted
        || (require_safe_chunks && !meta.is_safe_chunk)
        || (meta.owner_only && !access.owner)
    {
        return false;
    }
    if covered_by_pending_or_invalid_coverage(meta, &access.folder_coverage) {
        return false;
    }
    member_access_allows(meta, access)
}

fn evaluate_remote_access(
    meta: &ChunkPolicyMeta,
    access: &CallerAccess,
    require_safe_chunks: bool,
) -> bool {
    if !evaluate_remote_base(meta, access, require_safe_chunks) {
        return false;
    }
    if access.labelled_only && !labelled_only_allows(meta, access) {
        return false;
    }
    if meta.is_private
        && !(access.owner || access.private_readable_sources.contains(&meta.source_id))
    {
        return false;
    }
    true
}

fn evaluate_remote_fact_access(
    meta: &ChunkPolicyMeta,
    access: &CallerAccess,
    require_safe_chunks: bool,
) -> bool {
    if !evaluate_remote_base(meta, access, require_safe_chunks) {
        return false;
    }
    if access.labelled_only && !labelled_only_fact_allows(meta, access) {
        return false;
    }
    if meta.is_private && !(access.owner || access.private_fact_sources.contains(&meta.source_id)) {
        return false;
    }
    true
}

fn covered_by_pending_or_invalid_coverage(
    meta: &ChunkPolicyMeta,
    coverage: &[FolderCoverage],
) -> bool {
    for entry in coverage {
        let (src, prefix) = (entry.source_id.as_str(), entry.prefix.as_str());
        if !SourceNamespace::is_valid(src)
            || (!prefix.is_empty() && !is_valid_folder_prefix(prefix))
        {
            return true;
        }
        let covers = prefix.is_empty()
            || if prefix.ends_with('/') {
                meta.slug.as_str().starts_with(prefix)
            } else {
                meta.slug.as_str() == prefix
            };
        if src == meta.source_id.as_str() && covers {
            return true;
        }
    }
    false
}

fn member_access_allows(meta: &ChunkPolicyMeta, access: &CallerAccess) -> bool {
    if matches!(meta.page_readers, PageReaders::Nobody) {
        return false;
    }
    let own_page = access.lineage_own_member_page();
    let owner_override_allowed = access.owner_reads_restricted
        && !meta.derived_from_other_member_memory
        && own_page.as_deref().is_some_and(|own| {
            !meta.slug.as_str().starts_with(MEMBER_PAGE_PREFIX) || meta.slug.as_str() == own
        });
    if own_page.is_some() {
        let readers_ok = single_identity_meets_readers(&meta.page_readers, &access.identity);
        let rules_ok = meta
            .folder_rule_ids
            .iter()
            .all(|r| access.satisfied_rule_ids.contains(r));
        let page_ok = (readers_ok && rules_ok) || owner_override_allowed;
        let labelled_origin = meta
            .derived_origin_labelled_for
            .iter()
            .any(|p| access.identity.contains(p));
        return page_ok
            && (!meta.derived_from_other_member_memory || labelled_origin)
            && (!meta.is_derived
                || !meta.derived_origin_restricted
                || owner_override_allowed
                || labelled_origin);
    }
    let readers_ok = access
        .effective_identities()
        .iter()
        .all(|id| single_identity_meets_readers(&meta.page_readers, id));
    let rules_ok = meta
        .folder_rule_ids
        .iter()
        .all(|r| access.satisfied_rule_ids.contains(r));
    readers_ok
        && rules_ok
        && !(meta.is_derived && meta.derived_origin_restricted)
        && !meta.derived_from_other_member_memory
}

fn single_identity_meets_readers(readers: &PageReaders, identity: &[Principal]) -> bool {
    match readers {
        PageReaders::Unrestricted => true,
        PageReaders::Nobody => false,
        PageReaders::AllowList(allowed) => allowed.iter().any(|p| identity.contains(p)),
    }
}

fn labelled_only_allows(meta: &ChunkPolicyMeta, access: &CallerAccess) -> bool {
    let named_by_readers = matches!(
        &meta.page_readers,
        PageReaders::AllowList(allowed)
            if access
                .effective_identities()
                .iter()
                .all(|id| !id.is_empty() && allowed.iter().any(|p| id.contains(p)))
    );
    let named_by_rule = meta
        .folder_rule_ids
        .iter()
        .any(|r| access.satisfied_rule_ids.contains(r));
    named_by_readers
        || named_by_rule
        || (access.lineage
            && !access.owner
            && meta.is_derived
            && meta
                .derived_origin_labelled_for
                .iter()
                .any(|p| access.identity.contains(p)))
}

fn labelled_only_fact_allows(meta: &ChunkPolicyMeta, access: &CallerAccess) -> bool {
    let own_member_page_named =
        if access.audience.is_none() && access.audience_identities.is_empty() {
            access
                .identity
                .iter()
                .find_map(Principal::member_id)
                .is_some_and(|m| {
                    let expected_slug = format!("{MEMBER_PAGE_PREFIX}{m}");
                    let expected_principal = format!("member:{m}");
                    meta.slug.as_str() == expected_slug
                        && matches!(
                            &meta.page_readers,
                            PageReaders::AllowList(allowed)
                                if allowed.iter().any(|p| p.as_str() == expected_principal)
                        )
                })
        } else {
            false
        };
    if !access.lineage || access.owner {
        own_member_page_named
    } else {
        own_member_page_named || labelled_only_allows(meta, access)
    }
}

fn dedup_sorted<T: Ord>(mut items: Vec<T>) -> Vec<T> {
    items.sort();
    items.dedup();
    items
}
