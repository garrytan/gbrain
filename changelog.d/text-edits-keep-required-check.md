**Editing a pull request's title or description no longer blocks it from merging.**

### For contributors
- The fix-wave gate skipped its job on a text edit, and GitHub then stopped counting the earlier passed `contributor-gate` check. The gate no longer starts on edits. After moving a pull request to `master` from another base branch, push a commit or reopen it to start the check.
