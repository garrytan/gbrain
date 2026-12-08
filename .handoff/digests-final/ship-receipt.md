```gstack-ship-receipt
{
  "schema_version": 1,
  "head": "57fd0ad9c3edefe5fd4bc023af26a056d43641de",
  "version": "0.60.823.0",
  "base": "master",
  "session_kind": "interactive",
  "head_tree": "f8405e43826d1e8d4dbb196f9aab9a5b6ec6ac3e",
  "product_patch_id": "d8ea7308aa01f2d48ee4ae3088799d0017de90f7",
  "gstack_version": "1.109.1.0",
  "review_depth": {
    "depth": "full",
    "class": "code",
    "runtime_lines": 6396,
    "rules": "81dbe6d226e4212a",
    "base": "fc230935d6c07712f6d236e37d4236230dbe9fea",
    "registry": "fc230935d6c07712f6d236e37d4236230dbe9fea",
    "gate_scan": {
      "tagged": 0,
      "head": "57fd0ad9c3edefe5fd4bc023af26a056d43641de"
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
    "source": "origin/master@fc230935d6c0",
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
