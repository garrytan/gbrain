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

pub(crate) fn sync_file_strict(file: &std::fs::File) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        rustix::fs::fcntl_fullfsync(file).map_err(std::io::Error::from)
    }
    #[cfg(not(target_os = "macos"))]
    {
        file.sync_data()
    }
}

pub(crate) fn sync_dir_strict(dir: &std::path::Path) -> std::io::Result<()> {
    let f = std::fs::File::open(dir)?;
    #[cfg(target_os = "macos")]
    {
        rustix::fs::fcntl_fullfsync(&f).map_err(std::io::Error::from)
    }
    #[cfg(not(target_os = "macos"))]
    {
        f.sync_all()
    }
}
