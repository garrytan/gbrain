# Empty-overwrite guard: red on master, red after reopen, one isolated fix

Branch `vorflux/part8-overwrite-guard-fix` = `c4d207b546be1b273e08537532433856ed45d6aa` (pushed, ls-remote checked).
Chain on `0346fe79cf` (`vorflux/part8-overwrite-guard-red`, not moved):

| commit | kind | content |
|---|---|---|
| `5855cd6ff0` | test | native `pages::tests::the_empty_overwrite_guard_trims_like_javascript` (pages.rs:2846-2853) |
| `ed60c9dda6` | test | 6 reopen cases in `test/engine-parity/empty-overwrite-guard.test.ts` (now 11 cases), coverage.tsv 1466/1673 |
| `c4d207b546` | fix (only Rust code commit) | `pages.rs:594-597` `blank()` uses `crate::pg_input::js_trim`; `js_trim` moved from `link_queries.rs` to core `pg_input.rs:38-58`; `link_queries.rs:51` imports it |

Rule matched: `src/core/utils.ts:206-208` `isBlankBody` (`body == null || body.trim() === ''`), used by `src/core/engine-sql/pages.ts:127` and `:133`. Rust `blank()` is used at pages.rs:1326 (incoming body) and :1329 (prior body). Only the refusal check changes. The stored body is not trimmed or rewritten.

Reopen cases: write page, save a version, write original body, reopen, snapshot (body; revision = content_hash, knowledge_revision, updated_at; history = getVersions id/compiled_truth/content_hash/knowledge_revision), try the overwrite, reopen, snapshot again. A refused overwrite must leave the snapshot equal on every arm; a written one must keep the body exactly as sent. Bodies: `\uFEFF`, `\uFEFF `, `\u00A0\u3000\uFEFF` (refuse), `\u0085`, `Text\u0085` (write), `''` (control). No case writes a body with a leading U+FEFF, so the PGLite leading-BOM difference stays out and is a separate item.

| run | addon | DB | result | log |
|---|---|---|---|---|
| untouched master `1cbb948a85` + test file blob `ba4b90b2fc` (uncommitted copy) | `p8-m1cb.node` sha256 9c991c87..., compiled wt-m1cb | gbrain_test_p8g_d | 5 pass / 6 fail; Rust writes the 3 U+FEFF bodies (SQL refuses) and refuses the 2 bare U+0085 bodies (SQL writes); PGLite and Postgres pass | `master/parity-master.log` |
| head red `ed60c9dda6` | `p8-ogf-rev.node` (pre-fix build, attempt 1) | gbrain_test_p8g_c | 5 pass / 6 fail, same 6 cases | `reopen-red-head/reopen-red-head.log` |
| fix `c4d207b546` (gated uncommitted, then committed unchanged) | `p8-ogf2.node` sha256 f0fe45bc..., compiled wt-ogf | gbrain_test_p8g_e | 11 pass / 0 fail, Rust 11 equal | `fix/parity-green.log` |
| revert `blank()` to `text.trim()` | `p8-ogf2-rev.node` sha256 9de4de64... | gbrain_test_p8g_f | 5 pass / 6 fail again; restored after | `fix/parity-revert.log` |
| native green | - | - | pages::tests 32 passed; js_trim 1; link_queries 13; `--test pages` 31 | `fix/native-green-*.log` |
| native revert | - | - | 0 passed / 1 failed (panic pages.rs:2848) | `fix/native-revert.log` |

Arm counts: red master 6 red; red head 6 red; green 0 red; revert 6 red; restored.

Gates at fix: fmt 0; clippy `-p gbrain-store -p gbrain-napi --all-targets --all-features --locked -D warnings` 0; `check-store-boundaries.mjs` 0 (556 files, 8912 imports); `test/rust-engine-store-boundaries.test.ts` 281/0; module-size 0; function-size 0; regen 0; tsc 0. Driver: `fix/ogf2-gates.sh`, output `fix/gates.out`.

Attempt 1 (`attempt1/`): first fix imported `crate::link_queries::js_trim` into pages. Tests and clippy passed, but `check-store-boundaries.mjs` failed: "pages.rs:596 imports `crate::link_queries::js_trim`: pages (pages) -> link_queries (links) crosses a domain boundary". That failing log was overwritten by the later passing run; the text here is copied from the session. The fix moved `js_trim` to core instead. No allowlist row and no check-script edit.

Note: `0346fe79cf` sits on the part 8 line, so master was checked in a separate detached worktree at `1cbb948a85`.
