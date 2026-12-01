**Contributors can check a PR description before they post it: `bun run scripts/pr-body-check.ts --body-file <body.md>` lists each problem, with its line number where it has one.**

### Added
- `scripts/pr-body-check.ts`, an opt-in check that is not part of CI. It reports banned internal words anywhere in the description (URLs are skipped), more than three lines before the first collapsed section, approval lines that do not use the dated "YYYY-MM-DD owner go-ahead" form, and a missing line that says which agent opened the PR through the sandbox's GitHub login. `--words-file <path>` adds private words from a file that stays out of the repository, and `--body-file -` reads standard input. It exits 1 when it finds a problem.
