**Install pinned Semgrep 1.170.0 from PyPI via checksum-verified uv in GitHub Actions so the required Semgrep SAST check no longer fails on Docker Hub anonymous pull 429 rate limits.**

### Fixed
- Replaced the Docker Hub container pull in `.github/workflows/semgrep.yml` across both the required `semgrep` pull-request gate and the weekly `semgrep-full` SARIF job with a SHA-pinned `astral-sh/setup-uv` setup (with checksum verification enabled) and a SHA-256-verified PyPI wheel install of `semgrep==1.170.0` using `--no-build` and `--exclude-newer`.
- Preserved the required `Semgrep` workflow name, `semgrep` job name, triggers, permissions, baseline-commit PR diff scan flags, and weekly SARIF upload intact, and added a workflow contract test in `test/scripts/semgrep-workflow.test.ts`.
