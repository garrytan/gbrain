**Skip unnecessary macOS CI runs on PR-less merge-train shadow branches and align ship-policy history with squash landings.**

### Changed
- Allow `workflow_dispatch` runs on PR-less `refs/heads/gbrain-train/*` branches in `.github/workflows/test.yml` and `.github/workflows/macos-validation.yml` to diff `master...HEAD` through the GitHub compare API instead of always running macOS cells when no open pull request exists.
- Keep fail-closed macOS gating on macOS-relevant diffs, compare or API errors, non-ahead or empty compares, diffs at or above the 300-file compare cap, gate-input drift, and all non-`gbrain-train/*` PR-less refs, while preserving existing pull request, push, schedule, and merge-queue behavior.
- Update `.gstack/ship-policy.json` from `"history": "merge-only"` to `"history": "no-rewrite"` and sync `docs/RELEASING.md`, `docs/ci-event-parity.md`, and `docs/TESTING.md`.
