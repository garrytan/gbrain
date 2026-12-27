//! Multi-seed runner printing one-line `GBRAIN_SIM_SEED=<n>` repro commands on failure.

use std::panic::{AssertUnwindSafe, catch_unwind};

/// Environment variable overriding execution to a single seed.
pub const ENV_SEED: &str = "GBRAIN_SIM_SEED";
/// Environment variable overriding seed count.
pub const ENV_SEEDS: &str = "GBRAIN_SIM_SEEDS";
/// Environment variable overriding starting seed.
pub const ENV_BASE: &str = "GBRAIN_SIM_BASE";

fn env_u64(name: &str) -> Option<u64> {
    std::env::var(name).ok().and_then(|v| v.trim().parse().ok())
}

/// Computes the seed list to execute based on environment overrides or `default_count`.
pub fn seeds(default_count: u64) -> Vec<u64> {
    if let Some(s) = env_u64(ENV_SEED) {
        return vec![s];
    }
    let base = env_u64(ENV_BASE).unwrap_or(0);
    let n = env_u64(ENV_SEEDS).unwrap_or(default_count);
    (base..base + n).collect()
}

/// Formats a copyable single-seed reproduction command.
pub fn repro_line(seed: u64, command: &str) -> String {
    format!("{ENV_SEED}={seed} {command}")
}

/// Runs `f(seed)` across all selected seeds, panicking with the repro line on first failure.
pub fn run_seeds<F>(command: &str, default_count: u64, f: F)
where
    F: Fn(u64) -> Result<(), String>,
{
    for seed in seeds(default_count) {
        let outcome = catch_unwind(AssertUnwindSafe(|| f(seed)));
        let failure = match outcome {
            Ok(Ok(())) => continue,
            Ok(Err(msg)) => msg,
            Err(payload) => payload
                .downcast_ref::<String>()
                .cloned()
                .or_else(|| payload.downcast_ref::<&str>().map(ToString::to_string))
                .unwrap_or_else(|| "panic".to_owned()),
        };
        let line = repro_line(seed, command);
        eprintln!("simulation failed: {failure}\nrepro: {line}");
        panic!("simulation failed at seed {seed}: {failure}\nrepro: {line}");
    }
}
