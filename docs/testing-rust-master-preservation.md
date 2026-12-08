# Rust master preservation

`rust-master-preserved-base.yml` runs `Rust master preserved (base)` on
`pull_request_target` to master. Its YAML and checker come from master. The job
fetches candidate objects as data and never checks out or executes candidate code.
It uses only read-only contents permission and no secrets or package installation.

`rust-master-preserved.yml` keeps `Rust master preserved (advisory)` on
`pull_request`. Candidate YAML controls this extra signal, so it is not the
required-check candidate. The base-branch check takes effect only after this PR is
merged; until then the in-PR job is the only signal.

Both workflows select matching Rust branches or the checker's explicit Rust paths and engine-wiring set.
For addon code, selection covers files matching `src/commands/rust-*` or directly importing
`src/core/rust-engine/addon-loader.ts`. The checker computes direct literal importers from committed
candidate, merge-base and current-master blobs, including type imports, dynamic imports, re-exports, `require` and `require.resolve` calls; it never executes them.
Scanning master also selects deleted or renamed importers and removed imports. Each side's committed
`tsconfig.json` supplies `compilerOptions.paths` and `baseUrl`, including `@/*` to `src/*`.
Exact and single-wildcard aliases resolve before loader matching. Only absent, `.` or `./` baseUrl is supported; other values and unsupported paths shapes fail closed with named errors. Non-object config or compilerOptions also fails closed. `tsconfig.json` is read as JSONC (comments and trailing commas allowed); invalid JSONC/config fails closed.
Named limit: tsconfig `extends` is not resolved. Nonliteral imports and transitive-only importers are outside this bounded rule.
Quoted and backtick literal paths count. Literal loader spellings normalize `.ts`, `.js`, no extension and `/index` forms before matching.
Named limit: the `$&` and `$1` alias fixtures run end to end, but path normalization drops the affected segment, so they cannot tell split/join expansion from `String.replace` token expansion.
Named limit: a single- or double-quoted path that contains a backtick is cut at the backtick, so an alias importer of that form can skip selection. Backtick path support added this gap.
Named limit: a template path with an interpolated segment before `/../` can normalize to the loader and select an unrelated PR (fails safe).
An import path that holds a backslash escape or a line continuation selects inspection, because this text match does not decode escapes.
Named limit: comments between `import`/`from` and the quoted path can bypass this text-based selector.
Named limit: a byte-identical move (same mode and blob at a path the other tree lacks) is not an undo and passes. Moves match one to one among paths the PR touched, so one new copy cannot excuse two removed paths, and a master file the branch merely lacks is no move source. A split into several files, an edited move, a deleted duplicate, an empty file and a deliberate delete stay flagged as `UNLISTED_DELETION`. To record an intended delete, land a row in master's `scripts/master-preserved-allowlist.json` first (candidate rows are ignored after rollout): `{"path":"<path>","masterBlob":"<git rev-parse origin/master:<path>>","masterMode":"100644","headBlob":null,"headMode":null,"masterCommit":"<a master commit at or after the path's last change>","reason":"<why>"}`. The row expires once master changes the path again.
Old content or an old mode restored alone is reported against the commits that changed it.
Named limit: moves are not judged by destination, so a byte-identical move of `package.json` or a workflow passes; review must catch it.
Named limit: a master change does not rerun the check on an unchanged PR head; merging current master before landing reruns it.
Named limit: master history is read into one 128 MiB buffer; past that, selected PRs fail closed until the cap is raised.
The checker compares the merge-base-to-head file list for plain branch names. With criss-cross history (several best merge bases) it routes on what merging the candidate would change in master (`git merge-tree`, every conflicted path included), so an unselected PR still passes; a selected one fails closed with `multiple_merge_bases`.
Other files, including transitive-only addon importers, are outside scope. This is a named limit unless another selector matches.
Conservative import text matches can select comments or strings; this can cause extra inspection, not execution.
Unselected PRs report success without content inspection. Making the base check required is a separate repository setting.

`bun scripts/check-master-preserved.ts` fetches master and inspects committed Git
trees. It validates merge-base and cut-plan history, then compares differing paths
against all master history, including merged branches and rename sources. Only paths changed by the candidate after its merge-base are inspected. Untouched
files pass even when the branch is behind master. A real new Rust edit to a shared file
passes without requiring exact equality with master. A stale copy of an older
master blob fails, and the output names the undone master commits and paths.

The base workflow reads the checker from `origin/master` and treats the PR tree
only as Git data. It executes the checker outside the checkout with environment-file
loading disabled. Only the advisory initial-guard run can use candidate code when master has no
checker. The base workflow has no bootstrap route and fails if its checker is absent.

Exceptions come from master's `scripts/master-preserved-allowlist.json`, not from
the candidate. Each entry names `path`, `masterBlob`, `masterMode`, `headBlob`,
`headMode` and `reason`. Both committed entries must match. An exception is inactive
when master changes its bound path entry. Every exception names a `masterCommit`; a row whose commit is not
an ancestor of master approves nothing and prints `IGNORED_EXCEPTION`. A stale-copy exception covers only the
undone master commits its rows name, one row per `REVERTED` commit. A deletion or modified-resurrection exception
lasts only while master leaves the path unchanged after its `masterCommit`; a later restore of the same pair
does not reactivate it, even when a later merge picks a side that hid the change. Expiry counts every commit
that changed the path after `masterCommit` and merges only where they differ from every parent; an older side
commit that touched the path also expires it. Merges count only for what they change against their first parent, so unrelated merges
keep approvals valid. A merge that kept its first parent over side content still counts as undone when a candidate copies that side content. A deletion needs explicit null `headBlob` and `headMode` values. Reason-only exceptions
and wildcard paths are invalid.
Known limit: reusing a renamed source can reject novel destination content.
Use the existing exact exception mechanism or merge master plainly to clear it.

Unlisted missing files fail as `UNLISTED_DELETION`; stale copies print `STALE_COPY`.
Missing history, failed fetches and invalid trusted policies fail closed.

Run the focused tests with
`bun test test/scripts/check-master-preserved.test.ts test/scripts/rust-master-preserved-workflow.test.ts`.
The script header documents the shared entry point for cut tools.

