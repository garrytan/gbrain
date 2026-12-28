//! Multi-space vector descriptors and exact `f64`-accumulated cosine similarity.
//!
//! Enforces strict separation across embedding spaces (`1536`-dim text,
//! `1024`-dim multimodal/image, `facts.embedding`, `f32` vs `halfvec`) so
//! vectors from incompatible models or dimensions are never mixed.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::errors::KernelError;
use crate::primitives::SafeText;

/// Maximum supported embedding dimension.
pub const MAX_VECTOR_DIMS: u32 = 8_192;

/// Canonical vector column identity inside `GBrain`'s schema.
#[derive(
    Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema,
)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum VectorColumn {
    /// Text chunk embedding (`content_chunks.embedding`, default `1536`-dim).
    ContentChunkEmbedding,
    /// Image embedding (`content_chunks.image_embedding`, default `1024`-dim).
    ImageEmbedding,
    /// Multimodal embedding (`content_chunks.multimodal_embedding`, default `1024`-dim).
    MultimodalEmbedding,
    /// Fact embedding (`facts.embedding`).
    FactEmbedding,
}

/// Storage element precision of a vector space.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema,
)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum VectorElementType {
    /// Full IEEE-754 single-precision float (`vector(D)`).
    F32,
    /// Half-precision 16-bit float (`halfvec(D)`).
    HalfVecF16,
    /// Per-vector symmetric 8-bit scalar quantization.
    Sq8,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
struct RawVectorSpace {
    space_id: SafeText,
    column: VectorColumn,
    model: SafeText,
    dims: u32,
    element_type: VectorElementType,
}

/// Multi-space vector descriptor keyed by `(space_id, column, model, dims, element_type)`.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct VectorSpace {
    /// Stable logical space identifier.
    pub space_id: SafeText,
    /// Logical column this space indexes.
    pub column: VectorColumn,
    /// Embedding model name (e.g., `text-embedding-3-large`, `voyage-multimodal-3`).
    pub model: SafeText,
    /// Exact vector dimensionality (`1..=8192`).
    pub dims: u32,
    /// Element storage precision.
    pub element_type: VectorElementType,
}

impl<'de> Deserialize<'de> for VectorSpace {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = RawVectorSpace::deserialize(deserializer)?;
        let space = Self {
            space_id: raw.space_id,
            column: raw.column,
            model: raw.model,
            dims: raw.dims,
            element_type: raw.element_type,
        };
        space.validate().map_err(serde::de::Error::custom)?;
        Ok(space)
    }
}

impl VectorSpace {
    /// Constructs and validates a `VectorSpace`.
    pub fn new(
        space_id: impl Into<String>,
        column: VectorColumn,
        model: impl Into<String>,
        dims: u32,
        element_type: VectorElementType,
    ) -> Result<Self, KernelError> {
        let space = Self {
            space_id: SafeText::new(space_id)?,
            column,
            model: SafeText::new(model)?,
            dims,
            element_type,
        };
        space.validate()?;
        Ok(space)
    }

    /// Canonical `1536`-dim default text embedding space matching `src/schema.sql:363,730`.
    pub fn default_text_1536() -> Self {
        Self {
            space_id: SafeText::new("text_1536_f32").expect("static safe text"),
            column: VectorColumn::ContentChunkEmbedding,
            model: SafeText::new("text-embedding-3-large").expect("static safe text"),
            dims: 1536,
            element_type: VectorElementType::F32,
        }
    }

    /// Canonical `1024`-dim multimodal/image embedding space matching `src/schema.sql:403,406`.
    pub fn default_multimodal_1024() -> Self {
        Self {
            space_id: SafeText::new("multimodal_1024_f32").expect("static safe text"),
            column: VectorColumn::MultimodalEmbedding,
            model: SafeText::new("voyage-multimodal-3").expect("static safe text"),
            dims: 1024,
            element_type: VectorElementType::F32,
        }
    }

    /// Validates that this space descriptor itself has valid non-zero bounds.
    pub fn validate(&self) -> Result<(), KernelError> {
        if self.space_id.as_str().trim().is_empty() {
            return Err(KernelError::invalid_argument(
                "space_id",
                "vector space_id must be non-empty",
            ));
        }
        if self.model.as_str().trim().is_empty() {
            return Err(KernelError::invalid_argument(
                "model",
                "vector model must be non-empty",
            ));
        }
        if self.dims == 0 || self.dims > MAX_VECTOR_DIMS {
            return Err(KernelError::invalid_argument(
                "dims",
                "vector dims must be within 1..=8192",
            ));
        }
        Ok(())
    }

    /// Refuses cross-model, cross-column, or cross-dimension vector comparisons.
    pub fn assert_compatible(&self, other: &Self) -> Result<(), KernelError> {
        if self != other {
            return Err(KernelError::invalid_argument(
                "vector_space",
                format!(
                    "incompatible vector spaces: {} ({}, {}d) vs {} ({}, {}d)",
                    self.space_id, self.model, self.dims, other.space_id, other.model, other.dims
                ),
            ));
        }
        Ok(())
    }
}

/// Deterministic `f64`-accumulated cosine similarity validated against `space.dims`.
///
/// Rejects dimension mismatches, non-finite elements, and zero-norm vectors.
pub fn exact_cosine_f64(lhs: &[f32], rhs: &[f32], space: &VectorSpace) -> Result<f64, KernelError> {
    space.validate()?;
    let expected = space.dims as usize;
    if lhs.len() != expected || rhs.len() != expected {
        return Err(KernelError::invalid_argument(
            "vector",
            format!(
                "vector length mismatch for {}: expected {}, got ({}, {})",
                space.space_id,
                expected,
                lhs.len(),
                rhs.len()
            ),
        ));
    }

    let mut dot = 0.0_f64;
    let mut norm_a = 0.0_f64;
    let mut norm_b = 0.0_f64;
    for (&a, &b) in lhs.iter().zip(rhs.iter()) {
        if !a.is_finite() || !b.is_finite() {
            return Err(KernelError::non_finite_float("vector"));
        }
        let af = f64::from(a);
        let bf = f64::from(b);
        dot += af * bf;
        norm_a += af * af;
        norm_b += bf * bf;
    }

    let denom = norm_a.sqrt() * norm_b.sqrt();
    if denom == 0.0 || !denom.is_finite() {
        return Err(KernelError::invalid_argument(
            "vector",
            "zero-norm vector has undefined cosine similarity",
        ));
    }
    Ok((dot / denom).clamp(-1.0, 1.0))
}
