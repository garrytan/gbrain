# Part 8 evidence 17: index

| item | branch = SHA | result | detail |
|---|---|---|---|
| 3 guard (first, isolated fix) | `vorflux/part8-overwrite-guard-fix` `c4d207b546` (fix) on `ed60c9dda6` + `5855cd6ff0` (tests) | master 1cbb948a85: Rust 6 red; head red 6; fix 11/0 on 3 arms; revert 6 red | `logs/overwrite-guard-fix/STATUS.md` |
| 1 + 4 paths2 | `vorflux/part8-rawvalue-paths2` `96d5a87a98` | jsonb_param fix: 48/0, revert 2 red; native checkpoint 13/0, revert 4 red | `logs/rawvalue/paths2-jp/STATUS.md` |
| 2 addon-key | `vorflux/part8-addon-key` `661b367b79` | red only: Rust 18/54, 33/39 with paths2 fix | `logs/addon-key/STATUS.md` |
| 5 + 6 final-red-ext, audit gaps | `vorflux/part8-rawvalue-final-red` `f2b57b495e` | head 11/34, base 10/35, SQL 45/0 | `logs/rawvalue/final-red-ext/STATUS.md` |
| kept() Some | `vorflux/part8-rawvalue-final-red` `198ac38045` | 16/0 | `logs/rawvalue/final-red-kept/STATUS.md` |
| 7 key_registry | - | scan cuts persistence.rs at its first `#[cfg(test)] mod lane_head_tests;` (line 94): pre-existing limit. FACT 0x12 test is a base red (facts.rs:187 `const WRITE_TOKEN: u8 = 0x12;`) | - |

Build hazard: all worktrees share one cargo target dir (symlink). Builds in this round ran through `logs/overwrite-guard-fix/fix/cg.sh` (holds a lock, touches the worktree's own Rust sources), and each build log shows "Compiling gbrain-store (<own worktree>)". Older addons were built without that guard: `p8-paths.node` (addon-key red), `p8-8c88.node` (byte-identical to `p8-r2fix.node`).

Branches not moved: part8-rawvalue `633e8c4f0e`, floatrt `fd1b9af1c8`, r2red `e98a8ba990`, floatrt-r2red `580bf1f2c5`, paths `719e8d859c`, r2fix `8c889ddcd7`, part8 and part8-links `7cae05f87a`, bytecount `61c3dabfd3`, overwrite-guard-red `0346fe79cf`, batch3 `ed9c27411a`. No join branch. Nothing merged.
