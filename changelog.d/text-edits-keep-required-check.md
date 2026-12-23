**Editing a pull request's title or description no longer blocks it from merging.**

### For contributors
- The fix-wave gate skipped its job on a text edit, and GitHub then stopped counting the earlier passed `contributor-gate` check. The gate no longer starts on edits. It now runs on pull requests to every base branch, so its result is already there when one moves to `master`.
