# Reporting and fixing GBrain bugs with a coding agent

Give this page to your agent before it searches for bugs or writes a fix.

**Before you file**

First check your open PRs against the newest `master`, and tell us which are already fixed.

1. Say who gets hurt and how you know: seen on a real brain, reproduced in a test setup, or only read in the code.
2. Search open and closed issues and pull requests for the same cause, and test on the newest `master`; name the commit. File one report per cause and add new cases to it.
3. Send at most ten a week, worst first. Lost data and security problems don't count toward the ten. Report security problems privately, as [SECURITY.md](../../SECURITY.md) says.
4. Send a pull request if you have a fix, or an issue if you don't. Never both. You can have at most 20 pull requests open, drafts included.

**Before you send a fix**
5. Find every other place with the same fault: command line, MCP, sync, full sync, import, connectors, managed and unmanaged brains, PGLite and Postgres. Fix them, or list the ones you left out.
6. Try to break your fix: stop it halfway, run it twice, fill the disk, run two processes, use symlinks and non-English text, and start from data the bug already damaged.
7. Never delete or overwrite a file because its name or location looks like ours. Without proof that GBrain wrote it, keep it.
8. Make the smallest change that fixes the cause. Ask before you add a setting or change what a feature does.
9. Include a test that fails without the fix and passes with it. Run it on both databases if the fix touches stored data. Run the neighboring tests, the type check and `bun run verify`, and say what you didn't run.
10. Leave out changelog entries, version numbers and raised size limits. Name any generated files that need rebuilding.

**In the report, in this order:** what the user sees, how to reproduce it, the cause, the fix, what it doesn't cover, and what you ran. Keep it to one page plus the diff and test.

**After we fix it:** try our version before it's released and put everything you find in one comment.
