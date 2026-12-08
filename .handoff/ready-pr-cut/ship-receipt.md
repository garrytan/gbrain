```gstack-ship-receipt
{
  "schema_version": 1,
  "head": "a381535e580e73da7f14ff3d9afc3834e327b70e",
  "version": "0.60.823.0",
  "base": "master",
  "gate": {
    "status": "passed",
    "head": "a381535e580e73da7f14ff3d9afc3834e327b70e",
    "parity": {
      "tested_head": "57fd0ad9c3edefe5fd4bc023af26a056d43641de",
      "carry_forward": "Native/core adapter/shadow paths unchanged; product patch byte-identical across merge; merge-affected tests passed.",
      "pglite": {
        "passed": 3216,
        "failed": 0,
        "baseline": 3216,
        "lc_collate": "C",
        "lc_ctype": "C.UTF-8"
      },
      "pglite_rust": {
        "passed": 609,
        "failed": 0,
        "baseline": 609,
        "sql_reference_lc_collate": "C"
      },
      "postgres": {
        "passed": 3245,
        "failed": 0,
        "baseline": 3245,
        "lc_collate": "en_US.utf8"
      },
      "postgres_rust": {
        "passed": 610,
        "failed": 0,
        "baseline": 610,
        "lc_collate": "en_US.utf8",
        "run_seconds": 728,
        "timed_out_files": 0
      }
    },
    "guards": {
      "passed": 118,
      "failed": 0,
      "base_passed": 118,
      "base_failed": 0,
      "base": "37c3d2c1fa968a0791f30a1715ed0747c8f674c7"
    },
    "typecheck": {
      "head": "a381535e580e73da7f14ff3d9afc3834e327b70e",
      "exit_code": 0
    },
    "workspace": {
      "tested_head": "57fd0ad9c3edefe5fd4bc023af26a056d43641de",
      "passed": 3555,
      "failed": 0,
      "ignored": 24,
      "carried_forward": true
    },
    "store": {
      "tested_head": "57fd0ad9c3edefe5fd4bc023af26a056d43641de",
      "passed": 3494,
      "failed": 0,
      "ignored": 24,
      "carried_forward": true
    },
    "merge_affected_tests": {
      "head": "a381535e580e73da7f14ff3d9afc3834e327b70e",
      "files": 8,
      "passed": 326,
      "failed": 0
    },
    "former_regression_cases": {
      "passed": 8,
      "failed": 0,
      "full_files_passed": 310
    },
    "native_reviewers": {
      "completed": 4,
      "blocking_findings": 0
    },
    "limits": [
      "GPT second-model review unavailable after provider safety-filter refusal; not a pass and not retried.",
      "Earlier documentation audit ended blocked on two items; commit 12f9350dcc fixed those items line by line; no further documentation audit ran.",
      "TypeScript Rust provisioning remains unsupported; managed restore refuses; carry of publication-enabled input refuses.",
      "Native owner registration has no confirming read; timeout advice: re-run is safe."
    ]
  },
  "session_kind": "interactive",
  "head_tree": "7c9b4592a14a13748795cad0f634acc1427cf597",
  "product_patch_id": "d8ea7308aa01f2d48ee4ae3088799d0017de90f7",
  "gstack_version": "1.109.1.0",
  "review_depth": {
    "depth": "full",
    "class": "code",
    "runtime_lines": 6396,
    "rules": "81dbe6d226e4212a",
    "base": "37c3d2c1fa968a0791f30a1715ed0747c8f674c7",
    "registry": "37c3d2c1fa968a0791f30a1715ed0747c8f674c7",
    "gate_scan": {
      "tagged": 0,
      "head": "a381535e580e73da7f14ff3d9afc3834e327b70e"
    },
    "reasons": [
      "risk:money",
      "risk:security",
      "risk:data",
      "runtime=6396"
    ],
    "risk": [
      "money",
      "security",
      "data"
    ],
    "mode": "panel"
  },
  "gate_dispositions": [],
  "review_targeted": {
    "classes": [
      "money"
    ],
    "rules": "28a7f7bb37a3f1bd",
    "brief_sha": "11e787e14e2e0f793358c8486a66dac20358dde9a875fc139d63a6d909143892",
    "product_patch_id": "d8ea7308aa01f2d48ee4ae3088799d0017de90f7",
    "status": "done",
    "findings": 0,
    "raised_by": "targeted"
  },
  "outside_voice": {
    "status": "unavailable",
    "provider": "codex-cli",
    "model": "gpt-6.2-sol",
    "family": "openai",
    "native_family": "anthropic",
    "reason": "Provider safety-filter refusal on prior receipt attempt. User prohibits retry. No second-model review on final head; named missing-coverage limit, not a pass."
  },
  "review_exclude": {
    "source": "origin/master@37c3d2c1fa96",
    "patterns": [
      "docs/**",
      "rust/docs/**",
      "test/fixtures/goldens/**",
      "rust/crates/gbrain-store/tests/fixtures/english_stem.tsv",
      "rust/crates/gbrain-store/tests/fixtures/ts_parse.json",
      "rust/crates/gbrain-store/tests/fixtures/tsearch.json"
    ],
    "applied": [
      "rust/docs/**"
    ],
    "excluded": 1,
    "excluded_bytes": 13697,
    "kept": 6,
    "gate_tagged": [],
    "patterns_sha256": "e4a9dfe0e9af98e9f3fb4f2d9d13b8844a380f3ea2b8fd4d1cd94f6e4c57b297",
    "list_sha256": "eb34a8ea69ef24a5f60e41e601890e1019142b73a46a7d29e83fb1559a02eb0e",
    "digest": "3ee57d162c022133b1701bb74ee7abc3730d59ffa8aa46e52321f6110ba9405d"
  }
}
```
