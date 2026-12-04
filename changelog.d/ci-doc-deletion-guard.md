**Pull requests that delete a large share of `CHANGELOG.md` or markdown documentation now fail CI unless the `allow-large-doc-deletion` label is applied.**

### Added
- A GitHub Actions workflow (`.github/workflows/doc-deletion-guard.yml`) running `scripts/ci-doc-deletion-guard.ts` on every pull request into `master` using free `ubuntu-latest` runners. It checks `CHANGELOG.md`, root `*.md` files, and `docs/**/*.md` via rename-aware `git diff --numstat -M` so pure `git mv` renames pass while accidental truncations and bulk doc deletions fail with actionable counts and fix steps unless waived with `allow-large-doc-deletion`.
