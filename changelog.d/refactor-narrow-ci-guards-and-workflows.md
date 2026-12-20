**Narrow the CI doc-deletion guard to CHANGELOG.md protection and tighten low-signal GitHub Actions workflows.**

### Changed
- Narrow `scripts/ci-doc-deletion-guard.ts` to guard `CHANGELOG.md` moves, binary replacements, and large truncations while allowing routine `docs/**/*.md` and root Markdown pruning without a waiver label.
- Path-scope `.github/workflows/readme-quickstart.yml` on pull requests to `README.md`, runtime sources, bundled assets, and quickstart CI scripts while keeping pushes to `master` and manual dispatch unconditional.
- Add `paths-ignore` and a job-level same-repository guard to `.github/workflows/harness-check.yml` while retaining the in-step fork refusal as defense-in-depth.
- Reduce `.github/workflows/eval-gates-pin.yml` from an every-3-hour schedule to once daily at 06:17 UTC.
- Remove the no-op `dynamic-ci` job from `.github/workflows/scale-tier.yml` where `scale` was pinned to always run.
