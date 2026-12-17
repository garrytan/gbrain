**Detect duplicate brain and sparse checkouts before staging or writing while keeping ordinary code-repo worktrees unblocked, and route unsourced local edits and appends to their canonical source.**

### Fixed

- Refused `gbrain git commit-push` from secondary full or sparse clones sharing a normalized Git origin with a registered canonical checkout, classified out-of-cone writes in standalone sparse checkouts as `commit_paths_skipped` with reason `sparse_out_of_cone` without silently committing out-of-cone tracked files or rolling back in-cone siblings, and stopped flagging clean disk-present out-of-cone tracked files (GST-7048).
- Hardened Git remote URL normalization against credential leaks across slashed passwords, query or fragment characters, embedded `@` signs, and remote-helper prefixes (GST-7048).
- Surfaced sparse-checkout state, disk-present hidden `skip-worktree` or out-of-cone dirty files, and bounded recent unsettled `brain-push.log` failures in `readCheckoutState` and `gbrain doctor` `git_convergence` (GST-7048).
- Extended canonical-source pre-write routing to unsourced local `edit_page`, `append_page`, and `begin_page_upload` calls with fail-closed local writer and grant scoping across `sync_brain`, `gbrain sync`, `gbrain import`, `gbrain append`, and `gbrain call`, while keeping ordinary non-sparse linked code-repo Git worktrees and read-only mirrors unblocked (GST-7048).
