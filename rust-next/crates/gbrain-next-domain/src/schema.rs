//! Canonical `schemars` JSON Schema generation and deterministic FNV-1a 64-bit
//! schema fingerprinting for zero-drift contract handshakes.

use std::collections::BTreeMap;
use std::sync::OnceLock;

use schemars::{JsonSchema, schema_for};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::access::{WireAccessScope, WireCallerAccess};
use crate::completeness::{CompletenessReport, PredicateState};
use crate::errors::{AgentErrorMapping, KernelError};
use crate::protocol::{AbiInfo, KernelCommand, KernelResponse, WireEnvelope};
use crate::vectors::VectorSpace;

/// FNV-1a 64-bit offset basis.
const FNV1A_64_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
/// FNV-1a 64-bit prime.
const FNV1A_64_PRIME: u64 = 0x0000_0100_0000_01b3;

/// Pinned golden FNV-1a 64-bit hex digest of `canonical_wire_schema_json()`.
///
/// Any field rename, addition, removal, or type change on `KernelCommand`,
/// `KernelResponse`, `WireAccessScope`, `WireCallerAccess`, `KernelError`,
/// `AbiInfo`, `VectorSpace`, `CompletenessReport`, or `PredicateState`
/// changes this digest and fails both the golden schema test and runtime handshakes.
pub const EXPECTED_SCHEMA_FINGERPRINT_FNV1A: &str = "8c1b932886f69af4";

/// Root composite type anchoring every wire-visible schema definition.
#[derive(Debug, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct WireContractSchema {
    /// Inbound command union.
    pub command: KernelCommand,
    /// Outbound response union.
    pub response: KernelResponse,
    /// Top-level wire envelope.
    pub envelope: WireEnvelope,
    /// Untrusted wire access scope.
    pub access_scope: WireAccessScope,
    /// Simplified fail-closed caller access record.
    pub caller_access: WireCallerAccess,
    /// Typed kernel error enum.
    pub error: KernelError,
    /// Canonical `error-registry.ts` error mapping.
    pub error_mapping: AgentErrorMapping,
    /// ABI handshake payload.
    pub abi_info: AbiInfo,
    /// Multi-space vector descriptor.
    pub vector_space: VectorSpace,
    /// Two-axis completeness report.
    pub completeness_report: CompletenessReport,
    /// Four-valued predicate state.
    pub predicate_state: PredicateState,
}

/// Compile-time / `const fn` FNV-1a 64-bit hash.
pub const fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash = FNV1A_64_OFFSET;
    let mut i = 0;
    while i < bytes.len() {
        hash ^= bytes[i] as u64;
        hash = hash.wrapping_mul(FNV1A_64_PRIME);
        i += 1;
    }
    hash
}

/// Formats a 64-bit FNV-1a hash as 16 lowercase hexadecimal characters.
pub fn fnv1a_64_hex(bytes: &[u8]) -> String {
    format!("{:016x}", fnv1a_64(bytes))
}

/// Recursively sorts all JSON object keys lexicographically and produces compact
/// canonical JSON bytes so schema digests are identical across platforms and runs.
pub fn canonicalize_json(value: &Value) -> String {
    let mut out = String::new();
    write_canonical_json(value, &mut out);
    out
}

fn write_canonical_json(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => out.push_str(&n.to_string()),
        Value::String(s) => {
            out.push_str(&serde_json::to_string(s).expect("string json serialization cannot fail"));
        }
        Value::Array(items) => {
            out.push('[');
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_canonical_json(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let sorted: BTreeMap<&str, &Value> = map.iter().map(|(k, v)| (k.as_str(), v)).collect();
            out.push('{');
            for (idx, (k, v)) in sorted.into_iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(
                    &serde_json::to_string(k).expect("key json serialization cannot fail"),
                );
                out.push(':');
                write_canonical_json(v, out);
            }
            out.push('}');
        }
    }
}

/// Generates the canonical sorted-key JSON Schema string for `WireContractSchema`.
pub fn canonical_wire_schema_json() -> String {
    let schema = schema_for!(WireContractSchema);
    let value = serde_json::to_value(&schema).expect("schemars Schema serializes to Value");
    canonicalize_json(&value)
}

/// Computes and memoizes the 16-hex-char FNV-1a digest of the canonical wire JSON Schema.
pub fn wire_schema_fingerprint() -> &'static str {
    static DIGEST: OnceLock<String> = OnceLock::new();
    DIGEST
        .get_or_init(|| {
            let canonical = canonical_wire_schema_json();
            fnv1a_64_hex(canonical.as_bytes())
        })
        .as_str()
}
