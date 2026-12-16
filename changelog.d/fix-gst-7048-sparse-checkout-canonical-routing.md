**Detect wrong-source and sparse checkouts before staging or writing, and route unsourced local edits and appends to their canonical source.**

### Fixed

- Refused `gbrain git commit-push` from secondary full or sparse clones sharing a normalized Git origin with a registered canonical checkout, even when tracked `scripts/brain-commit-push.sh`, `gbrain.sourceRoot`, or an explicit `--path` is present, and classified out-of-cone writes in standalone sparse checkouts as `commit_paths_skipped` with reason `sparse_out_of_cone` on both real runs and `--dry-run` (GST-7048).
- Surfaced sparse-checkout state, disk-present hidden `skip-worktree` or out-of-cone dirty files, and bounded recent unsettled `brain-push.log` failures in `readCheckoutState` and `gbrain doctor` `git_convergence` (GST-7048).
- Extended canonical-source pre-write routing to unsourced local `edit_page`, `append_page`, and `begin_page_upload` calls with zero cross-source existence oracle on remote callers, threaded implicit-source tiers through cold `gbrain append` and `gbrain call`, and added non-canonical duplicate-origin checkout preflight across local CLI writes, `gbrain sync`, and `gbrain import` (GST-7048).
