**Clarify GBrain's open-source contribution model across contributor docs, templates, and the outside-PR welcome comment.**

### Changed
- Update `CONTRIBUTING.md`, `.github/PULL_REQUEST_TEMPLATE.md`, `.github/ISSUE_TEMPLATE/config.yml`, `docs/RELEASING.md`, and the automated `scripts/fix-wave-gate.ts` welcome comment to state clearly that responsiveness is open while the code supply chain is closed.
- Explain that issues, minimal reproductions, failing tests, and production bug reports are the highest-leverage contributions, and that external pull requests are warmly welcomed as reference implementations, repros, and design proposals whose accepted code fixes are re-implemented and verified internally with full contributor attribution.
- Remove the retired 48-hour small-fix merge target and cherry-pick language while preserving the `#welcome-prs` and `#how-an-outside-pull-request-is-handled` links and limiting rare direct external merges to narrowly scoped, mechanically verified typo or human-readable documentation fixes or trusted maintainers.
