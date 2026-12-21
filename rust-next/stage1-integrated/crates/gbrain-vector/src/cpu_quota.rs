#![forbid(unsafe_code)]

use std::path::{Path, PathBuf};

/// Parses a Linux cgroup v2 `cpu.max` file (`"<quota_us> <period_us>"` or `"max <period_us>"`)
/// into a positive integer vCPU cap (floor division, minimum 1). Returns `None` when unlimited
/// (`"max"`) or malformed.
pub fn parse_cgroup_v2_cpu_max(content: &str) -> Option<usize> {
    let mut parts = content.split_whitespace();
    let quota_str = parts.next()?;
    let period_str = parts.next()?;
    if quota_str == "max" {
        return None;
    }
    let quota: u64 = quota_str.parse().ok()?;
    let period: u64 = period_str.parse().ok()?;
    if quota == 0 || period == 0 {
        return None;
    }
    Some(((quota / period).max(1)) as usize)
}

/// Parses Linux cgroup v1 `cpu.cfs_quota_us` and `cpu.cfs_period_us` into a positive integer
/// vCPU cap. Returns `None` when unlimited (`quota <= 0`) or malformed.
pub fn parse_cgroup_v1_quota(quota_str: &str, period_str: &str) -> Option<usize> {
    let quota: i64 = quota_str.trim().parse().ok()?;
    let period: i64 = period_str.trim().parse().ok()?;
    if quota <= 0 || period <= 0 {
        return None;
    }
    Some(((quota / period).max(1)) as usize)
}

/// Pure-safe effective vCPU quota detector combining `available_parallelism` with Linux cgroup
/// v2 `cpu.max` (walking the process's cgroup hierarchy up to `cgroup_root`, covering both
/// container namespaces and bare-metal sub-cgroups) and cgroup v1 fallback.
pub fn detect_effective_vcpus_with_paths(
    avail: usize,
    proc_cgroup: Option<&str>,
    cgroup_root: &Path,
) -> usize {
    let mut best = avail.max(1);

    // Check cgroup v2 unified hierarchy from the process's leaf cgroup up to cgroup_root.
    if let Some(cg_text) = proc_cgroup {
        for line in cg_text.lines() {
            if let Some(rel) = line.strip_prefix("0::") {
                let rel_trimmed = rel.trim().trim_start_matches('/');
                let mut cur: PathBuf = if rel_trimmed.is_empty() {
                    cgroup_root.to_path_buf()
                } else {
                    cgroup_root.join(rel_trimmed)
                };
                loop {
                    if let Ok(content) = std::fs::read_to_string(cur.join("cpu.max"))
                        && let Some(q) = parse_cgroup_v2_cpu_max(&content)
                    {
                        best = best.min(q);
                    }
                    if cur == cgroup_root {
                        break;
                    }
                    match cur.parent() {
                        Some(p) if p.starts_with(cgroup_root) => cur = p.to_path_buf(),
                        _ => break,
                    }
                }
            }
        }
    }

    // Also inspect direct root cpu.max (container cgroup namespace mount).
    if let Ok(content) = std::fs::read_to_string(cgroup_root.join("cpu.max"))
        && let Some(q) = parse_cgroup_v2_cpu_max(&content)
    {
        best = best.min(q);
    }

    // Fallback: cgroup v1 cpu controller quota/period.
    if let (Ok(q_str), Ok(p_str)) = (
        std::fs::read_to_string(cgroup_root.join("cpu/cpu.cfs_quota_us")),
        std::fs::read_to_string(cgroup_root.join("cpu/cpu.cfs_period_us")),
    ) && let Some(q) = parse_cgroup_v1_quota(&q_str, &p_str)
    {
        best = best.min(q);
    }

    best.max(1)
}

/// Detects the effective vCPU quota for the current process in 100% pure-safe Rust.
pub fn detect_effective_vcpus() -> usize {
    let avail = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .max(1);
    let proc_cg = std::fs::read_to_string("/proc/self/cgroup").ok();
    detect_effective_vcpus_with_paths(avail, proc_cg.as_deref(), Path::new("/sys/fs/cgroup"))
}

/// Bounds parallel IVF-PQ scan worker threads strictly to `<= effective_vcpus.saturating_sub(1).max(1)`
/// (and further down under concurrent queries) so concurrent BM25 + IVF-PQ hybrid search never
/// oversubscribes the cgroup vCPU quota.
pub fn bounded_scan_threads(
    effective_vcpus: usize,
    concurrent_searches: usize,
    sibling_threads: usize,
) -> usize {
    let _ = sibling_threads;
    let max_allowed = effective_vcpus.saturating_sub(1).clamp(1, 4);
    if concurrent_searches <= 1 {
        max_allowed
    } else if concurrent_searches == 2 {
        (max_allowed / 2).max(1)
    } else {
        1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cpu_max(quota_us: u64, period_us: u64, newline: bool) -> String {
        if newline {
            format!("{quota_us} {period_us}\n")
        } else {
            format!("{quota_us} {period_us}")
        }
    }

    #[test]
    fn parses_cgroup_v2_cpu_max_variants() {
        assert_eq!(parse_cgroup_v2_cpu_max(&cpu_max(400_000, 100_000, true)), Some(4));
        assert_eq!(parse_cgroup_v2_cpu_max(&cpu_max(200_000, 100_000, false)), Some(2));
        assert_eq!(parse_cgroup_v2_cpu_max(&cpu_max(350_000, 100_000, false)), Some(3));
        assert_eq!(parse_cgroup_v2_cpu_max(&cpu_max(50_000, 100_000, false)), Some(1));
        assert_eq!(parse_cgroup_v2_cpu_max("max 100000\n"), None);
        assert_eq!(parse_cgroup_v2_cpu_max(&cpu_max(0, 100_000, false)), None);
        assert_eq!(parse_cgroup_v2_cpu_max("garbage"), None);
    }

    #[test]
    fn hierarchy_walk_honors_strictest_cgroup_quota_and_caps_scan_threads() {
        let base = std::env::temp_dir().join(format!("gbrain_cg_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let child = base.join("parent_slice").join("worker_sut");
        std::fs::create_dir_all(&child).unwrap();
        std::fs::write(base.join("parent_slice").join("cpu.max"), cpu_max(600_000, 100_000, true)).unwrap();
        std::fs::write(child.join("cpu.max"), cpu_max(400_000, 100_000, true)).unwrap();

        let eff = detect_effective_vcpus_with_paths(16, Some("0::/parent_slice/worker_sut\n"), &base);
        assert_eq!(eff, 4);
        // 4 vCPU -> max_scan_threads <= 4 - 1 = 3 (1 BM25 + 3 IVF-PQ = 4 <= 4 vCPU!)
        assert_eq!(bounded_scan_threads(eff, 1, 0), 3);
        assert_eq!(bounded_scan_threads(eff, 1, 1), 3);
        assert_eq!(bounded_scan_threads(eff, 2, 1), 1);
        assert_eq!(bounded_scan_threads(eff, 3, 1), 1);

        // Tighter parent quota wins over unlimited child
        std::fs::write(child.join("cpu.max"), "max 100000\n").unwrap();
        std::fs::write(base.join("parent_slice").join("cpu.max"), cpu_max(200_000, 100_000, true)).unwrap();
        let eff2 = detect_effective_vcpus_with_paths(16, Some("0::/parent_slice/worker_sut\n"), &base);
        assert_eq!(eff2, 2);
        assert_eq!(bounded_scan_threads(eff2, 1, 1), 1);

        // 1 vCPU floors safely at 1
        assert_eq!(bounded_scan_threads(1, 1, 1), 1);
        // 8 vCPU caps at 4
        assert_eq!(bounded_scan_threads(8, 1, 1), 4);

        let _ = std::fs::remove_dir_all(&base);
    }
}
