**Add a contributor guide for reporting and fixing GBrain bugs with a coding agent, and document how small outside fixes are handled.**

### For contributors
- Added `docs/guides/reporting-bugs-with-an-agent.md` and linked it from `AGENTS.md`, `CONTRIBUTING.md`, `.github/PULL_REQUEST_TEMPLATE.md`, `.github/ISSUE_TEMPLATE/bug_report.md`, and `llms.txt`, removing duplicated report instructions from those templates and docs.
- Updated `CONTRIBUTING.md`, `.github/PULL_REQUEST_TEMPLATE.md`, `docs/RELEASING.md`, and the outside pull request welcome comment in `scripts/fix-wave-gate.ts` to explain that small fixes (at most 50 changed lines of ordinary GBrain source, plus the test) may be copied onto our own branch after checks with author credit and our own tests, while larger and sensitive changes are still rebuilt by us and outside pull requests remain closed, not merged.
