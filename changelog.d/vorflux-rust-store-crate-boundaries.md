**The Rust store now has a written plan for splitting into eight domain crates, and a CI check that stops new imports across those boundaries.**

### Added
- `docs/designs/RUST_STORE_CRATE_BOUNDARIES.md` names the eight domains of the Rust store, what each one owns and may import, the order of the split, and where each of today's 680 cross-domain module pairs goes after it. The split itself waits until the Rust engine branch is on master.
- The Rust engine workflow runs `rust/scripts/check-store-boundaries.mjs` first. It fails when a store file adds an import across a planned boundary that the allowlist does not list. It needs only Node and takes under a second. The allowlist covers every import on the Rust engine branch and on master today, so the PRs that bring the branch to master pass unchanged.
