#![forbid(unsafe_code)]

pub mod corpus;
pub mod gate3_rpo_rto;
pub mod scale782k;
pub mod scale_gate1;
pub mod sr1;
pub mod sr2;
pub mod sr3;
pub mod sr4;

use std::io;
use std::path::Path;

pub struct Rng64(pub u64);

impl Rng64 {
    pub fn new(seed: u64) -> Self {
        Self(if seed == 0 { 0x9E37_79B9_7F4A_7C15 } else { seed })
    }
    #[inline]
    pub fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    #[inline]
    pub fn next_usize(&mut self, bound: usize) -> usize {
        (self.next_u64() as usize) % bound
    }
    #[inline]
    pub fn next_f64(&mut self) -> f64 {
        ((self.next_u64() >> 11) as f64) / ((1_u64 << 53) as f64)
    }
    /// Box-Muller standard normal N(0, 1).
    pub fn next_normal(&mut self) -> f64 {
        let u1 = self.next_f64().max(1e-12);
        let u2 = self.next_f64();
        (-2.0 * u1.ln()).sqrt() * (std::f64::consts::TAU * u2).cos()
    }
}

pub fn percentile(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((p / 100.0) * (sorted.len() - 1) as f64).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

pub fn latency_summary(samples_ms: &mut [f64]) -> (f64, f64, f64, f64) {
    if samples_ms.is_empty() {
        return (0.0, 0.0, 0.0, 0.0);
    }
    samples_ms.sort_by(|a, b| a.total_cmp(b));
    (
        percentile(samples_ms, 50.0),
        percentile(samples_ms, 95.0),
        percentile(samples_ms, 99.0),
        *samples_ms.last().unwrap(),
    )
}

/// Reads current process PSS & RSS in MiB from `/proc/self/smaps_rollup` (fallback `/proc/self/status`).
pub fn read_process_pss_rss_mib() -> (f64, f64) {
    let mut pss_kb = 0_u64;
    let mut rss_kb = 0_u64;
    if let Ok(txt) = std::fs::read_to_string("/proc/self/smaps_rollup") {
        for line in txt.lines() {
            if let Some(rest) = line.strip_prefix("Pss:") {
                if let Some(v) = rest.split_whitespace().next().and_then(|s| s.parse::<u64>().ok()) {
                    pss_kb = v;
                }
            } else if let Some(rest) = line.strip_prefix("Rss:")
                && let Some(v) = rest.split_whitespace().next().and_then(|s| s.parse::<u64>().ok()) {
                    rss_kb = v;
                }
        }
    }
    if rss_kb == 0 {
        if let Ok(txt) = std::fs::read_to_string("/proc/self/status") {
            for line in txt.lines() {
                if let Some(rest) = line.strip_prefix("VmRSS:")
                    && let Some(v) = rest.split_whitespace().next().and_then(|s| s.parse::<u64>().ok()) {
                        rss_kb = v;
                    }
            }
        }
        pss_kb = rss_kb;
    }
    (pss_kb as f64 / 1024.0, rss_kb as f64 / 1024.0)
}

/// Reads `/proc/self/io` `write_bytes` (actual storage write bytes from this process).
pub fn read_proc_write_bytes() -> u64 {
    if let Ok(txt) = std::fs::read_to_string("/proc/self/io") {
        for line in txt.lines() {
            if let Some(rest) = line.strip_prefix("write_bytes:")
                && let Ok(v) = rest.trim().parse::<u64>() {
                    return v;
                }
        }
    }
    0
}

/// Reads sectors written (field 7, 1-based) from `/sys/block/<dev>/stat` -> bytes (`* 512`).
pub fn read_block_dev_write_bytes(dev: &str) -> io::Result<u64> {
    let path = format!("/sys/block/{dev}/stat");
    let txt = std::fs::read_to_string(&path)?;
    let fields: Vec<&str> = txt.split_whitespace().collect();
    if fields.len() < 7 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("unexpected /sys/block/{dev}/stat format"),
        ));
    }
    let sectors: u64 = fields[6]
        .parse()
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("{e}")))?;
    Ok(sectors * 512)
}

/// Calls Linux `sync` command to drain OS dirty pages to block device cleanly between measurement windows.
pub fn os_sync_filesystems() {
    let _ = std::process::Command::new("sync").status();
}

pub fn hardware_fingerprint() -> String {
    let cpus = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);
    let mut mem_mib = 0_u64;
    if let Ok(txt) = std::fs::read_to_string("/proc/meminfo") {
        for line in txt.lines() {
            if let Some(rest) = line.strip_prefix("MemTotal:")
                && let Some(kb) = rest.split_whitespace().next().and_then(|s| s.parse::<u64>().ok()) {
                    mem_mib = kb / 1024;
                }
        }
    }
    let uname = std::process::Command::new("uname")
        .arg("-r")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| "linux".into());
    format!("linux-{uname}-x86_64-{cpus}vcpu-{mem_mib}MiB-ext4")
}

pub fn cgroup_limits_string() -> String {
    let cg_rel = std::fs::read_to_string("/proc/self/cgroup")
        .ok()
        .and_then(|s| s.lines().next().and_then(|l| l.split(':').nth(2)).map(|p| p.to_string()))
        .unwrap_or_default();
    let base = format!("/sys/fs/cgroup{}", cg_rel);
    let mem_max = std::fs::read_to_string(format!("{base}/memory.max"))
        .unwrap_or_else(|_| "unknown".into())
        .trim()
        .to_string();
    let cpu_max = std::fs::read_to_string(format!("{base}/cpu.max"))
        .unwrap_or_else(|_| "unknown".into())
        .trim()
        .to_string();
    format!("cgroup={cg_rel}; memory.max={mem_max}; cpu.max={cpu_max}")
}

pub fn dir_total_bytes(dir: &Path) -> u64 {
    let mut total = 0_u64;
    if let Ok(rd) = std::fs::read_dir(dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() {
                total += dir_total_bytes(&p);
            } else if let Ok(m) = entry.metadata() {
                total += m.len();
            }
        }
    }
    total
}

/// Recursively scans every single byte of every file under `dir` for any occurrence of `needle`.
/// Returns `(files_scanned, total_bytes_scanned, hits)`.
pub fn raw_disk_byte_audit(dir: &Path, needle: &[u8]) -> io::Result<(usize, u64, Vec<String>)> {
    let mut files = 0_usize;
    let mut total_bytes = 0_u64;
    let mut hits = Vec::new();
    scan_dir_rec(dir, needle, &mut files, &mut total_bytes, &mut hits)?;
    Ok((files, total_bytes, hits))
}

fn scan_dir_rec(
    dir: &Path,
    needle: &[u8],
    files: &mut usize,
    total_bytes: &mut u64,
    hits: &mut Vec<String>,
) -> io::Result<()> {
    if !dir.exists() {
        return Ok(());
    }
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let p = entry.path();
        if p.is_dir() {
            scan_dir_rec(&p, needle, files, total_bytes, hits)?;
        } else {
            let data = std::fs::read(&p)?;
            *files += 1;
            *total_bytes += data.len() as u64;
            if !needle.is_empty() && data.windows(needle.len()).any(|w| w == needle) {
                hits.push(p.to_string_lossy().into_owned());
            }
        }
    }
    Ok(())
}
