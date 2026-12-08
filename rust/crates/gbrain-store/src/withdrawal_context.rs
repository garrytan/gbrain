//! Persisted fingerprint semantics shared by seed transport and withdrawal reads.

use crate::error::{Result, SHADOW_RESEED_REQUIRED, StoreError};
use crate::kv::KvRead;
use crate::{get_json, keys};
use serde::Deserialize;

/// The seed manifest metadata key. Kept here so withdrawal reads do not depend on seed internals.
pub(crate) const MANIFEST_KEY: &str = "shadow_seed";
pub(crate) const NATIVE_V1: &str = "native-v1";
pub(crate) const EN_US_V1: &str = "en-us-v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SeedFingerprintContext {
    Native,
    EnUs,
}

impl SeedFingerprintContext {
    pub(crate) fn parse(value: &str) -> Result<Self> {
        match value {
            NATIVE_V1 => Ok(Self::Native),
            EN_US_V1 => Ok(Self::EnUs),
            _ => Err(StoreError::invalid(format!(
                "shadow_seed: unsupported fingerprint context {value:?}; expected {NATIVE_V1:?} or {EN_US_V1:?}"
            ))),
        }
    }

    pub(crate) fn version(self) -> &'static str {
        match self {
            Self::Native => NATIVE_V1,
            Self::EnUs => EN_US_V1,
        }
    }
}

#[derive(Deserialize)]
struct ManifestContext {
    seed_id: String,
    #[serde(default)]
    fingerprint_context: Option<String>,
}

#[derive(Deserialize)]
struct FormatNumber {
    format_version: u32,
}

/// An unseeded store is native. A seeded store missing validated metadata, or a store at a seeded
/// format number with no seed record at all, refuses without mutation.
pub(crate) fn context(read: &dyn KvRead) -> Result<SeedFingerprintContext> {
    let manifest = get_json::<ManifestContext>(read, &keys::meta(MANIFEST_KEY))?;
    let Some(manifest) = manifest else {
        let format = get_json::<FormatNumber>(read, &keys::meta("format"))?;
        if format.is_some_and(|f| crate::format::is_seeded(f.format_version)) {
            return Err(reseed_required("(no seed record)", "missing"));
        }
        return Ok(SeedFingerprintContext::Native);
    };
    let Some(value) = manifest.fingerprint_context.as_deref() else {
        return Err(reseed_required(&manifest.seed_id, "missing"));
    };
    SeedFingerprintContext::parse(value).map_err(|_| reseed_required(&manifest.seed_id, value))
}

pub(crate) fn reseed_required(seed_id: &str, found: &str) -> StoreError {
    StoreError::new(
        SHADOW_RESEED_REQUIRED,
        format!(
            "shadow_reseed_required: seed {seed_id:?} has fingerprint context {found:?}, which this store cannot validate. Nothing was read or changed, except that a record file a crash left open first gets redb's own recovery, which rewrites its housekeeping pages. For a shadow store, confirm the primary is authoritative, then run gbrain engine shadow reseed --plan and the --yes --expect <plan_hash> step it prints; this keeps the old copy under retired/. For a backup, keep the archive unchanged and make a new backup after a verified non-destructive reseed; do not delete an authoritative Rust brain. See rust/docs/store/seed.md#shadow_reseed_required"
        ),
    )
}
