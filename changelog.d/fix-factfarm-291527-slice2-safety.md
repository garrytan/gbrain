---
bump: patch
important: data-loss
---

**Undoing a learned fact no longer erases every copy of it, forgetting a fact no longer takes a similar-looking one with it, and facts that differ only in a sign or comparison are no longer merged.**

### Fixed
- `learned_undo` on a fact that has active duplicate copies is now refused. Before, it removed every copy and blocked the claim from being learned again. A copy saved while the undo is running is noticed too. A remote caller is not told which copies there are. Undoing a fact that has a single copy works as before.
- `forget` is now refused when it would also remove a different fact whose text differs only in a sign, comparison or path case. Forgetting `-5ms` used to remove `5ms` as well. To remove both, run `gbrain forget <id> --include-lookalikes` (MCP `include_lookalikes: true`).
- The dry run of `gbrain forget <id> --purge` now names facts it would remove that only look like the one you asked for.
- Facts whose text differs only in a sign, a comparison or the capitals of a path or code symbol, such as `-5ms` and `5ms`, are kept apart when they are saved, recalled and repaired. Other differences in capitals, such as `TEA` and `tea`, still count as one fact.
- `learned` no longer lists the same fact several times, or lists a claim that a newer one has already ended. Keeping all listed facts also settles the copies each one stands for.

### Known limits
- Purging a page or a fact blocks its wording without signs, comparisons and capitals. If a purged page said `-5ms` and another page says `5ms`, the second fact goes when that page is extracted again.
- When two pages state the same fact, GBrain still stores it under only one of them. If that page is deleted, the fact disappears until the page is restored or the fact is extracted again from the other page. If that page is purged, the claim stays blocked even when the other page is extracted again. This release does not change either behavior.
- An event that happens every year in the same words, such as an annual audit, is still one fact. Saving the 2026 audit after the 2025 one is reported as a duplicate, as before.

<!-- behavior-change: forget_lookalike_refusal_6333 -->
