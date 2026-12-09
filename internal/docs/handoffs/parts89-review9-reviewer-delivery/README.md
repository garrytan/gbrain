# Part 9 ownership-scoped review delivery

Frozen ref: `vorflux/parts89-review9` at `be27296ae5890fcd68cedce03e5f8b4fad1fb0f9`.
Merge base: `05ec8436a9bde6ae72a18e6aea8e06f931b1a721`.

Use `source-owned-whole-files.patch` and `test-owned-whole-files.patch` for practical review. They include only paths whose changed lines are canonically whole-file owned by Parts 9.1–9.4.

Shared hubs are intentionally not full-file patched, because doing so would bring inherited neighboring hunks into review. Instead, `source-shared-hub-line-ledger.json` and `test-shared-hub-line-ledger.json` enumerate each exact Parts 9.1–9.4-owned line with its path, side, line number, text, ownership reason, and prerequisite reference when applicable.

`*-patch-scope.json` lists included whole-file paths and deliberately excluded shared hubs. `REVIEW-PACKET.md` has frozen-head provenance, raw range separately from ownership counts, and the BLOCKED trial status.
