# Part 8 evidence 16: index

| item | branch = SHA | result | detail |
|---|---|---|---|
| batch3 clippy | `vorflux/part8-batch3` `1d6f26df16` | clippy 0 | `logs/b3clippy/` |
| r2red / r2fix | `e98a8ba990` / `8c889ddcd7` (frozen) | see STATUS | `logs/rawvalue/r2red/`, `logs/rawvalue/r2fix/` |
| paths | `719e8d859c` | see STATUS (gap line corrected) | `logs/rawvalue/paths/STATUS.md` |
| MF-1 paths2 | `vorflux/part8-rawvalue-paths2` `5814a029cc` (tests) + `af30876132` (fix) | native 0/4 -> 10/0; parity 2 red -> 59/0; revert red again | `logs/rawvalue/paths2/STATUS.md` |
| decoder audit | at `af30876132` | 4 named gaps reached by part 8 | `logs/rawvalue/paths2/AUDIT.md` |
| MF-2 mf2red | `vorflux/part8-rawvalue-mf2red` `32c33772cc` | 2 pass / 2 fail, Rust refuses | `logs/rawvalue/mf2red/STATUS.md` |
| key_registry | `vorflux/part8-batch3` `1d6f26df16` -> `ed9c27411a` | red -> 2/0; both mutations fail | `logs/b3kr/STATUS.md` |
| overwrite guard red | `vorflux/part8-overwrite-guard-red` `0346fe79cf` | SQL 5/0; three arms 3/2, Rust red on U+FEFF and U+0085 | `logs/overwrite-guard/STATUS.md` |
| final-red | `vorflux/part8-rawvalue-final-red` `470a4f704d` | SQL 6/0; three arms 1/5; case 5 green on Rust | `logs/rawvalue/final-red/STATUS.md` |

Item 1 (keep direction of `kept()`): the None direction is asserted directly at r2fix `jsonb_exact_tests.rs:287` and `:307` (the second one separates the c219 fix). No test asserts the Some direction directly with a reserved key; only output is checked (`seed/exact_numbers_tests.rs:630`: "1.50", the 309-digit max, "hello"). `kept()` is at jsonb_exact.rs:247. Incomplete; goes to Minder with the blocked check.

Item 4 (content_hash fallback): Rust `pages.rs:1351-1354` calls `content_hash` (pages.rs:608); TS `contentHash` is `src/core/utils.ts:144-172`. No part 8 commit touches these lines, and part 8 adds no production content_hash / putPage call. Sweep item.

Branches not moved: part8-rawvalue `633e8c4f0e`, floatrt `fd1b9af1c8`, r2red `e98a8ba990`, floatrt-r2red `580bf1f2c5`, paths `719e8d859c`, r2fix `8c889ddcd7`, part8 and part8-links `7cae05f87a`, bytecount `61c3dabfd3`. No join branch exists.
