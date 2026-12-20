**Unblock non-runtime pull requests on the required `keyless` harness check by moving path filtering inside the job.**

### Fixed
- Removed workflow-level `on.pull_request.paths-ignore` from `.github/workflows/harness-check.yml` so GitHub always triggers the required `keyless` check on pull requests instead of deadlocking non-runtime branches.
- Added a fail-open in-job `scope` step that skips the heavy Docker and harness build quickly when every changed file and rename origin matches non-runtime paths, while running in full on runtime, nested Markdown, workflow, or incomplete-diff pull requests.
