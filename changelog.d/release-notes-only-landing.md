**A change to release notes alone no longer needs the full test suites before it lands.**

### For contributors
- `bun scripts/release-notes-only.ts --head <sha>` says whether a pull request changes only `changelog.d/*.md` against current master, and whether every check that reads those files really passed on that commit. Any other file, or any doubt, still means the full suites. Master runs the full suites after the landing, as before.
