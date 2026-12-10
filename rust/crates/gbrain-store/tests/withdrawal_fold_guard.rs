//! The withdrawal, purge and claim-match code folds text only through `WithdrawalMatcher`, so an en-US store
//! never matches a claim in the native fold. This test reads the source and fails on a native lowering
//! (`pg_lower_char`) or a folding `like(.., true)` in those modules.

use std::fs;
use std::path::{Path, PathBuf};

fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).expect("src is readable") {
        let path = entry.expect("dir entry").path();
        if path.is_dir() {
            rust_files(&path, out);
        } else if path.extension().is_some_and(|e| e == "rs") {
            out.push(path);
        }
    }
}

fn guarded(path: &Path) -> bool {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    name.contains("withdrawal")
        || name.contains("purge")
        || name == "memory_mutation_reads.rs"
        || name == "forget.rs"
}

/// The source of `fn name` up to the next `pub fn` (or the file's end).
fn function<'a>(text: &'a str, name: &str) -> &'a str {
    let start = text
        .find(&format!("fn {name}("))
        .expect("function is in the file");
    let rest = &text[start..];
    let end = rest[1..].find("pub fn ").map_or(rest.len(), |i| i + 1);
    &rest[..end]
}

/// The native folds in `text`: each `pg_lower_char`, and each `like(` call whose last argument is `true`.
fn native_folds(text: &str) -> Vec<String> {
    let mut found = Vec::new();
    for (n, line) in text.lines().enumerate() {
        let code = line.split("//").next().unwrap_or("");
        if code.contains("pg_lower_char") {
            found.push(format!("line {}: {}", n + 1, line.trim()));
        }
    }
    let mut at = 0;
    while let Some(i) = text[at..].find("like(") {
        let open = at + i + "like(".len();
        let preceded = text[..at + i]
            .chars()
            .last()
            .is_some_and(|c| c.is_alphanumeric() || c == '_');
        let mut depth = 1;
        let mut end = open;
        for (j, c) in text[open..].char_indices() {
            match c {
                '(' => depth += 1,
                ')' => depth -= 1,
                _ => {}
            }
            if depth == 0 {
                end = open + j;
                break;
            }
        }
        if !preceded
            && text[open..end]
                .trim_end()
                .trim_end_matches(',')
                .trim_end()
                .ends_with("true")
        {
            found.push(format!("like({})", &text[open..end]));
        }
        at = open;
    }
    found
}

#[test]
fn withdrawal_purge_and_claim_match_code_never_folds_natively() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    rust_files(&src, &mut files);
    let mut hits = Vec::new();
    let mut scanned = 0;
    for path in files.iter().filter(|p| guarded(p)) {
        scanned += 1;
        let text = fs::read_to_string(path).expect("readable source");
        for hit in native_folds(&text) {
            hits.push(format!("{}: {hit}", path.display()));
        }
    }
    let site = fs::read_to_string(src.join("chunk_queries/site_reads.rs")).expect("site_reads");
    for hit in native_folds(function(&site, "list_withdrawal_chunks")) {
        hits.push(format!("site_reads.rs list_withdrawal_chunks: {hit}"));
    }
    assert!(
        scanned >= 20,
        "the guard found only {scanned} files to scan"
    );
    assert!(
        hits.is_empty(),
        "native folds in withdrawal code:\n{}",
        hits.join("\n")
    );
}

#[test]
fn the_guard_sees_a_native_fold() {
    assert_eq!(
        native_folds("let l: String = t.chars().map(pg_lower_char).collect();").len(),
        1
    );
    assert_eq!(native_folds("if like(&text, pattern, true)? {").len(), 1);
    assert!(native_folds("if like(&lowered, pattern, false)? {").is_empty());
    assert!(native_folds("// pg_lower_char is the native fold").is_empty());
    assert!(native_folds("fn unlike(a, true)").is_empty());
}

#[test]
fn raw_fingerprint_functions_stay_private_and_native_shim_is_test_only() {
    let text =
        fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("src/trust/fingerprint.rs"))
            .unwrap();
    let production = text.split("pub(crate) mod native {").next().unwrap();
    for name in ["fact_normalize", "fact_fingerprint", "fact_fingerprint_v1"] {
        assert!(production.contains(&format!("\nfn {name}(")));
        assert!(!production.contains(&format!("pub(crate) fn {name}(")));
        assert!(!production.contains(&format!("pub fn {name}(")));
    }
    assert!(text.contains("#[cfg(test)]\npub(crate) mod native"));
}
