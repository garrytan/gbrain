//! Phantom-typed safe identifiers and validated primitives for `gbrain-next`.

use std::borrow::Cow;
use std::cmp::Ordering;
use std::fmt;
use std::hash::{Hash, Hasher};
use std::marker::PhantomData;

use schemars::{JsonSchema, Schema, SchemaGenerator, json_schema};
use serde::{Deserialize, Deserializer, Serialize, Serializer, de};

use crate::errors::KernelError;

/// Maximum exact unsigned integer representable across JSON/IEEE-754 boundaries (2^53 - 1).
pub const MAX_SAFE_INT: u64 = (1_u64 << 53) - 1;
/// Maximum exact signed integer representable across JSON/IEEE-754 boundaries.
pub const MAX_SAFE_I64: i64 = (1_i64 << 53) - 1;
/// Minimum exact signed integer representable across JSON/IEEE-754 boundaries.
pub const MIN_SAFE_I64: i64 = -MAX_SAFE_I64;

/// Phantom marker for a page identifier.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct PageTag;
/// Phantom marker for a chunk identifier.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ChunkTag;
/// Phantom marker for a fact identifier.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct FactTag;
/// Phantom marker for a link identifier.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct LinkTag;

/// Phantom-typed positive identifier validated to 1..=2^53 - 1.
///
/// Swapping distinct identifier kinds is rejected at compile time:
///
/// ```compile_fail
/// use gbrain_next_domain::{ChunkId, PageId};
/// fn takes_chunk(_id: ChunkId) {}
/// takes_chunk(PageId::new(42).unwrap());
/// ```
pub struct SafeId<Tag> {
    raw: u64,
    _marker: PhantomData<fn() -> Tag>,
}

impl<Tag> Clone for SafeId<Tag> {
    fn clone(&self) -> Self {
        *self
    }
}
impl<Tag> Copy for SafeId<Tag> {}
impl<Tag> PartialEq for SafeId<Tag> {
    fn eq(&self, other: &Self) -> bool {
        self.raw == other.raw
    }
}
impl<Tag> Eq for SafeId<Tag> {}
impl<Tag> PartialOrd for SafeId<Tag> {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl<Tag> Ord for SafeId<Tag> {
    fn cmp(&self, other: &Self) -> Ordering {
        self.raw.cmp(&other.raw)
    }
}
impl<Tag> Hash for SafeId<Tag> {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.raw.hash(state);
    }
}
impl<Tag> fmt::Debug for SafeId<Tag> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_tuple("SafeId").field(&self.raw).finish()
    }
}
impl<Tag> fmt::Display for SafeId<Tag> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.raw)
    }
}

impl<Tag> SafeId<Tag> {
    /// Constructs a validated positive identifier in `1..=MAX_SAFE_INT`.
    pub fn new(raw: u64) -> Result<Self, KernelError> {
        if raw == 0 {
            return Err(KernelError::invalid_argument(
                "id",
                "identifier must be >= 1",
            ));
        }
        if raw > MAX_SAFE_INT {
            return Err(KernelError::safe_integer_overflow("id", raw));
        }
        Ok(Self {
            raw,
            _marker: PhantomData,
        })
    }

    /// Returns the validated underlying integer.
    pub const fn get(self) -> u64 {
        self.raw
    }
}

impl<Tag> Serialize for SafeId<Tag> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_u64(self.raw)
    }
}
impl<'de, Tag> Deserialize<'de> for SafeId<Tag> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Self::new(u64::deserialize(d)?).map_err(de::Error::custom)
    }
}
impl<Tag: 'static> JsonSchema for SafeId<Tag> {
    fn schema_name() -> Cow<'static, str> {
        Cow::Borrowed("SafeId")
    }
    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        json_schema!({ "type": "integer", "minimum": 1, "maximum": MAX_SAFE_INT })
    }
}

/// Strongly typed page identifier.
pub type PageId = SafeId<PageTag>;
/// Strongly typed chunk identifier.
pub type ChunkId = SafeId<ChunkTag>;
/// Strongly typed fact identifier.
pub type FactId = SafeId<FactTag>;
/// Strongly typed link identifier.
pub type LinkId = SafeId<LinkTag>;

/// Non-negative integer validated to 0..=2^53 - 1.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct SafeU64(u64);

impl SafeU64 {
    /// Constructs a validated `SafeU64`.
    pub fn new(value: u64) -> Result<Self, KernelError> {
        if value > MAX_SAFE_INT {
            return Err(KernelError::safe_integer_overflow("value", value));
        }
        Ok(Self(value))
    }
    /// Returns the underlying integer.
    pub const fn get(self) -> u64 {
        self.0
    }
}
impl<'de> Deserialize<'de> for SafeU64 {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Self::new(u64::deserialize(d)?).map_err(de::Error::custom)
    }
}
impl JsonSchema for SafeU64 {
    fn schema_name() -> Cow<'static, str> {
        Cow::Borrowed("SafeU64")
    }
    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        json_schema!({ "type": "integer", "minimum": 0, "maximum": MAX_SAFE_INT })
    }
}

/// UTC timestamp in microseconds since the Unix epoch within IEEE-754 safe bounds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct TimestampUs(i64);

impl TimestampUs {
    /// Constructs a validated UTC microsecond timestamp.
    pub fn new(micros: i64) -> Result<Self, KernelError> {
        if !(MIN_SAFE_I64..=MAX_SAFE_I64).contains(&micros) {
            return Err(KernelError::invalid_argument(
                "timestamp_us",
                "timestamp exceeds safe integer range",
            ));
        }
        Ok(Self(micros))
    }
    /// Constructs a timestamp from Unix seconds.
    pub fn from_secs(secs: i64) -> Result<Self, KernelError> {
        secs.checked_mul(1_000_000)
            .ok_or_else(|| KernelError::invalid_argument("timestamp_us", "seconds overflow"))
            .and_then(Self::new)
    }
    /// Returns UTC microseconds since Unix epoch.
    pub const fn get(self) -> i64 {
        self.0
    }
}
impl<'de> Deserialize<'de> for TimestampUs {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Self::new(i64::deserialize(d)?).map_err(de::Error::custom)
    }
}
impl JsonSchema for TimestampUs {
    fn schema_name() -> Cow<'static, str> {
        Cow::Borrowed("TimestampUs")
    }
    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        json_schema!({ "type": "integer", "minimum": MIN_SAFE_I64, "maximum": MAX_SAFE_I64 })
    }
}

/// Finite weight validated to [0.0, 1.0].
#[derive(Debug, Clone, Copy, PartialEq, PartialOrd, Serialize)]
#[serde(transparent)]
pub struct UnitWeight(f32);

impl UnitWeight {
    /// Constructs a validated finite weight in [0.0, 1.0].
    pub fn new(value: f32) -> Result<Self, KernelError> {
        if !value.is_finite() {
            return Err(KernelError::non_finite_float("unit_weight"));
        }
        if !(0.0..=1.0).contains(&value) {
            return Err(KernelError::invalid_argument(
                "unit_weight",
                "weight must be in [0.0, 1.0]",
            ));
        }
        Ok(Self(value))
    }
    /// Returns the underlying f32.
    pub const fn get(self) -> f32 {
        self.0
    }
}
impl<'de> Deserialize<'de> for UnitWeight {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Self::new(f32::deserialize(d)?).map_err(de::Error::custom)
    }
}
impl JsonSchema for UnitWeight {
    fn schema_name() -> Cow<'static, str> {
        Cow::Borrowed("UnitWeight")
    }
    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        json_schema!({ "type": "number", "minimum": 0.0, "maximum": 1.0 })
    }
}

macro_rules! validated_string_newtype {
    (
        $(#[$meta:meta])*
        pub struct $name:ident,
        field = $field:literal,
        validator = $validator:expr,
        err = $err:literal,
        schema = $schema:tt
    ) => {
        $(#[$meta])*
        #[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
        #[serde(transparent)]
        pub struct $name(String);

        impl $name {
            /// Constructs a validated value, rejecting NUL bytes and invalid grammar.
            pub fn new(raw: impl Into<String>) -> Result<Self, KernelError> {
                let s = raw.into();
                if s.as_bytes().contains(&0) {
                    return Err(KernelError::null_byte_forbidden($field));
                }
                let check: fn(&str) -> bool = $validator;
                if !check(&s) {
                    return Err(KernelError::invalid_argument($field, $err));
                }
                Ok(Self(s))
            }

            /// Returns the underlying string slice.
            pub fn as_str(&self) -> &str { &self.0 }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { f.write_str(&self.0) }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                Self::new(String::deserialize(d)?).map_err(de::Error::custom)
            }
        }

        impl JsonSchema for $name {
            fn schema_name() -> Cow<'static, str> { Cow::Borrowed(stringify!($name)) }
            fn json_schema(_: &mut SchemaGenerator) -> Schema { json_schema!($schema) }
        }
    };
}

validated_string_newtype!(
    /// NUL-free UTF-8 string.
    pub struct SafeText,
    field = "text",
    validator = |_| true,
    err = "must be valid NUL-free UTF-8",
    schema = { "type": "string" }
);

validated_string_newtype!(
    /// Validated source namespace matching live `SOURCE_ID_RE`: `^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$`.
    pub struct SourceNamespace,
    field = "source_id",
    validator = is_valid_source_id,
    err = "must match ^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$",
    schema = { "type": "string", "minLength": 1, "maxLength": 32, "pattern": "^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$" }
);

impl SourceNamespace {
    /// Returns whether raw satisfies `SOURCE_ID_RE` (rejects `__all__`, `__none__`, underscores).
    pub fn is_valid(raw: &str) -> bool {
        is_valid_source_id(raw)
    }
}

validated_string_newtype!(
    /// Validated page slug (non-empty, trimmed, NUL-free, no `..` traversal).
    pub struct PageSlug,
    field = "slug",
    validator = is_valid_slug,
    err = "must be a normalized non-empty slug without path traversal",
    schema = { "type": "string", "minLength": 1, "maxLength": 512 }
);

validated_string_newtype!(
    /// Validated member or group id matching live `ACCESS_ID_RE`: `^[a-z0-9][a-z0-9._-]{0,63}$`.
    pub struct MemberId,
    field = "member_id",
    validator = is_valid_access_id,
    err = "must match ^[a-z0-9][a-z0-9._-]{0,63}$",
    schema = { "type": "string", "minLength": 1, "maxLength": 64, "pattern": "^[a-z0-9][a-z0-9._-]{0,63}$" }
);

impl MemberId {
    /// Returns whether raw satisfies `ACCESS_ID_RE`.
    pub fn is_valid_access_id(raw: &str) -> bool {
        is_valid_access_id(raw)
    }
}

validated_string_newtype!(
    /// Normalized access principal (`member:<id>` or `group:<id>`) matching `principals.ts`.
    pub struct Principal,
    field = "principal",
    validator = is_strict_principal,
    err = "must be normalized member:<id> or group:<id>",
    schema = { "type": "string", "pattern": "^(member|group):[a-z0-9][a-z0-9._-]{0,63}$" }
);

impl Principal {
    /// Strict constructor requiring an already-normalized `member:<id>` or `group:<id>`.
    pub fn parse_strict(raw: impl Into<String>) -> Result<Self, KernelError> {
        Self::new(raw)
    }

    /// Normalizes a raw principal string matching `normalizePrincipal()` in `principals.ts`.
    pub fn normalize(raw: &str) -> Option<Self> {
        let lowered = raw.trim_matches(' ').to_ascii_lowercase();
        if let Some(group) = lowered.strip_prefix("group:") {
            return is_valid_access_id(group).then_some(Self(lowered));
        }
        let id = lowered.strip_prefix("member:").unwrap_or(&lowered);
        is_valid_access_id(id).then(|| Self(format!("member:{id}")))
    }

    /// Returns the member id if this is a `member:<id>` principal.
    pub fn member_id(&self) -> Option<&str> {
        self.0.strip_prefix("member:")
    }
}

validated_string_newtype!(
    /// Source-qualified folder rule id matching `validQualifiedRuleId` (`<source>:<rule_id>`).
    pub struct QualifiedRuleId,
    field = "qualified_rule_id",
    validator = is_valid_qualified_rule_id,
    err = "must match <source>:<rule_id>",
    schema = { "type": "string", "pattern": "^[a-z0-9][a-z0-9_-]{0,31}:[a-z0-9][a-z0-9._-]{0,63}$" }
);

impl QualifiedRuleId {
    /// Returns whether raw satisfies `validQualifiedRuleId`.
    pub fn is_valid(raw: &str) -> bool {
        is_valid_qualified_rule_id(raw)
    }
}

validated_string_newtype!(
    /// Required idempotency key for mutating operations (1..=128 trimmed non-NUL chars).
    pub struct RequestId,
    field = "request_id",
    validator = |s| !s.is_empty() && s.len() <= 128 && s.trim() == s,
    err = "must be 1..=128 trimmed non-NUL characters",
    schema = { "type": "string", "minLength": 1, "maxLength": 128 }
);

/// Non-empty vector guaranteed to contain at least one element.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct NonEmptyVec<T>(Vec<T>);

impl<T> NonEmptyVec<T> {
    /// Constructs a `NonEmptyVec` from a non-empty `Vec<T>`.
    pub fn new(items: Vec<T>) -> Result<Self, KernelError> {
        if items.is_empty() {
            return Err(KernelError::invalid_argument(
                "items",
                "expected at least one element",
            ));
        }
        Ok(Self(items))
    }
    /// Constructs a single-element `NonEmptyVec`.
    pub fn singleton(item: T) -> Self {
        Self(vec![item])
    }
    /// Returns a slice of all items.
    pub fn as_slice(&self) -> &[T] {
        &self.0
    }
    /// Consumes the wrapper and returns the underlying `Vec<T>`.
    pub fn into_vec(self) -> Vec<T> {
        self.0
    }
}
impl<'de, T: Deserialize<'de>> Deserialize<'de> for NonEmptyVec<T> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Self::new(Vec::<T>::deserialize(d)?).map_err(de::Error::custom)
    }
}
impl<T: JsonSchema> JsonSchema for NonEmptyVec<T> {
    fn schema_name() -> Cow<'static, str> {
        Cow::Owned(format!("NonEmptyVec_{}", T::schema_name()))
    }
    fn json_schema(generator: &mut SchemaGenerator) -> Schema {
        let item_schema = generator.subschema_for::<T>();
        json_schema!({ "type": "array", "minItems": 1, "items": item_schema })
    }
}

/// Unforgeable 128-bit CSPRNG transaction token serialized as 32 lowercase hex chars.
///
/// Raw tuple construction is rejected at compile time:
///
/// ```compile_fail
/// use gbrain_next_domain::TxToken;
/// let _forged = TxToken([0_u8; 16]);
/// ```
#[derive(Clone, Copy)]
pub struct TxToken([u8; 16]);

impl TxToken {
    /// Constructs a `TxToken` from 16 CSPRNG bytes, rejecting all-zero tokens.
    pub fn from_random_bytes(bytes: [u8; 16]) -> Result<Self, KernelError> {
        if bytes.iter().all(|&b| b == 0) {
            return Err(KernelError::invalid_argument(
                "tx_token",
                "zero transaction token is forbidden",
            ));
        }
        Ok(Self(bytes))
    }

    /// Parses a 32-character lowercase hex transaction token.
    pub fn parse_hex(raw: &str) -> Result<Self, KernelError> {
        let bytes = raw.as_bytes();
        if bytes.len() != 32 {
            return Err(KernelError::invalid_argument(
                "tx_token",
                "expected 32 lowercase hex characters",
            ));
        }
        let mut out = [0_u8; 16];
        for (i, chunk) in bytes.as_chunks::<2>().0.iter().enumerate() {
            out[i] = (decode_lower_hex(chunk[0])? << 4) | decode_lower_hex(chunk[1])?;
        }
        Self::from_random_bytes(out)
    }

    /// Constant-time comparison preventing timing side-channels.
    pub fn ct_eq(&self, other: &Self) -> bool {
        let diff = self
            .0
            .iter()
            .zip(other.0.iter())
            .fold(0_u8, |acc, (&a, &b)| acc | std::hint::black_box(a ^ b));
        std::hint::black_box(diff) == 0
    }

    /// Encodes the token as 32 lowercase hex characters.
    pub fn to_hex(&self) -> String {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut out = String::with_capacity(32);
        for &byte in &self.0 {
            out.push(HEX[(byte >> 4) as usize] as char);
            out.push(HEX[(byte & 0x0f) as usize] as char);
        }
        out
    }
}

impl PartialEq for TxToken {
    fn eq(&self, other: &Self) -> bool {
        self.ct_eq(other)
    }
}
impl Eq for TxToken {}
impl fmt::Debug for TxToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("TxToken(<redacted>)")
    }
}
impl fmt::Display for TxToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_hex())
    }
}
impl Serialize for TxToken {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_hex())
    }
}
impl<'de> Deserialize<'de> for TxToken {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Self::parse_hex(&String::deserialize(d)?).map_err(de::Error::custom)
    }
}
impl JsonSchema for TxToken {
    fn schema_name() -> Cow<'static, str> {
        Cow::Borrowed("TxToken")
    }
    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        json_schema!({ "type": "string", "minLength": 32, "maxLength": 32, "pattern": "^[0-9a-f]{32}$" })
    }
}

/// Validated folder rule prefix matching live `validPrefix` in `folder-rules.ts`.
pub fn is_valid_folder_prefix(prefix: &str) -> bool {
    if prefix.is_empty() || prefix.len() > 512 || prefix.contains("..") {
        return false;
    }
    let body = prefix.strip_suffix('/').unwrap_or(prefix);
    !body.is_empty() && body.split('/').all(is_valid_access_segment)
}

const fn is_lower_alnum(b: u8) -> bool {
    b.is_ascii_lowercase() || b.is_ascii_digit()
}

fn is_valid_source_id(raw: &str) -> bool {
    let b = raw.as_bytes();
    !b.is_empty()
        && b.len() <= 32
        && is_lower_alnum(b[0])
        && is_lower_alnum(b[b.len() - 1])
        && b.iter().all(|&c| is_lower_alnum(c) || c == b'-')
}

fn is_valid_slug(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 512
        && s.trim() == s
        && !s.starts_with('/')
        && !s.ends_with('/')
        && !s.contains("//")
        && !s.contains('\\')
        && s.chars().all(|c| !c.is_control() && !c.is_uppercase())
        && s.split('/')
            .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

fn is_valid_access_segment(raw: &str) -> bool {
    let b = raw.as_bytes();
    !b.is_empty()
        && is_lower_alnum(b[0])
        && b.iter()
            .all(|&c| is_lower_alnum(c) || c == b'.' || c == b'_' || c == b'-')
}

fn is_valid_access_id(raw: &str) -> bool {
    raw.len() <= 64 && is_valid_access_segment(raw)
}

fn is_strict_principal(raw: &str) -> bool {
    raw.strip_prefix("member:")
        .or_else(|| raw.strip_prefix("group:"))
        .is_some_and(is_valid_access_id)
}

fn is_valid_qualified_rule_id(raw: &str) -> bool {
    let Some((src, rule)) = raw.split_once(':') else {
        return false;
    };
    let b = src.as_bytes();
    !b.is_empty()
        && b.len() <= 32
        && is_lower_alnum(b[0])
        && b.iter()
            .all(|&c| is_lower_alnum(c) || c == b'_' || c == b'-')
        && is_valid_access_id(rule)
}

fn decode_lower_hex(b: u8) -> Result<u8, KernelError> {
    match b {
        b'0'..=b'9' => Ok(b - b'0'),
        b'a'..=b'f' => Ok(b - b'a' + 10),
        _ => Err(KernelError::invalid_argument(
            "tx_token",
            "expected lowercase hex character",
        )),
    }
}
