#![forbid(unsafe_code)]

pub mod cpu_quota;
pub mod engine;
pub mod fp16;
pub mod fp16_store;
pub mod ivfpq;

pub use cpu_quota::{bounded_scan_threads, detect_effective_vcpus};
pub use engine::{L0VectorEntry, VectorEngine, VectorHit, VectorSearchOptions, VectorSearchResult};
pub use fp16::{DIM, dot_fp16_bytes_f32, dot_fp16_bytes_f64, encode_f32_slice_to_fp16, f16_to_f32, f32_to_f16};
pub use fp16_store::{Fp16DirEntry, NonResidentFp16Store};
pub use ivfpq::{IvfPqBuildConfig, PartitionedIvfPqIndex};
