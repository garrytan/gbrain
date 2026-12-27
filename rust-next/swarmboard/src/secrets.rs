//! Refuses text that is shaped like a key, before anything is stored. The
//! patterns follow `src/core/secret-scan.ts`, which the Relay v2 mailbox uses.

use regex_lite::Regex;
use std::sync::OnceLock;

const SHAPES: &[&str] = &[
    r"-----BEGIN [A-Z ]*PRIVATE KEY-----",
    r"MC4CAQAwBQYDK2V[uw]BCIEI[A-Za-z0-9+/]{43}",
    r"\bgbrain_(?:[a-z0-9]{2,4}_)?[0-9a-f]{32,}",
    r"\bsk-(?:ant|proj|svcacct|None|or-v1)-[A-Za-z0-9_-]{16,}",
    r"\bsk-[A-Za-z0-9]{20,}",
    r"\bgithub_pat_[A-Za-z0-9_]{22,}",
    r"\bgh[pousr]_[A-Za-z0-9]{36,}",
    r"\bglpat-[A-Za-z0-9_-]{20,}",
    r"\bxox[baprs]-[A-Za-z0-9-]{10,}",
    r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b",
    r"\bAIza[0-9A-Za-z_-]{35}",
    r"\b[sr]k_(?:live|test)_[0-9a-zA-Z]{20,}",
    r"\bwhsec_[A-Za-z0-9+/=_-]{20,}",
    r"\bsb_secret_[A-Za-z0-9_-]{20,}",
    r"\bsbp_[a-f0-9]{40}\b",
    r"\bnpm_[A-Za-z0-9]{36}\b",
    r"\bhf_[A-Za-z0-9]{30,}",
    r"\btskey-[a-z]+-[A-Za-z0-9-]{16,}",
    r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}",
    r#"\b[a-z][a-z0-9+]*://[^\s:/@"']{0,128}:[^\s@"'/?#$<{*]{3,256}@"#,
];

pub fn looks_like_a_secret(text: &str) -> bool {
    static COMPILED: OnceLock<Vec<Regex>> = OnceLock::new();
    COMPILED
        .get_or_init(|| {
            SHAPES
                .iter()
                .map(|shape| Regex::new(shape).expect("a fixed pattern"))
                .collect()
        })
        .iter()
        .any(|shape| shape.is_match(text))
}

#[cfg(test)]
mod tests {
    use super::looks_like_a_secret;

    #[test]
    fn keys_are_caught_and_ordinary_text_passes() {
        let hex = "0123456789abcdef".repeat(4);
        for secret in [
            format!("use gbrain_sb_{hex} please"),
            format!("gbrain_{hex}"),
            format!("sk-{}-{}", "ant", "a1".repeat(12)),
            format!("{}_{}", "ghp", "a1".repeat(18)),
            format!("-----BEGIN {} KEY-----", "PRIVATE"),
            format!("postgres://app:{}@db.example.com/x", "hunter2hunter2"),
        ] {
            assert!(looks_like_a_secret(&secret));
        }
        for text in [
            "Fix the failing test in src/core/search.ts, see https://github.com/acme-example/app/pull/12",
            "The task-based approach and the ask-first rule stay.",
            "postgres://app:$PASSWORD@db.example.com/x",
            "commit 0123456789abcdef0123456789abcdef01234567",
        ] {
            assert!(!looks_like_a_secret(text), "{text}");
        }
    }
}
