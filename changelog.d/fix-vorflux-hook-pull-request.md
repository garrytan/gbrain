### Vorflux webhook workflow switched to `pull_request`

- Switches `.github/workflows/vorflux-hook.yml` from `pull_request_target` (`types: [closed]`) to `pull_request` (`types: [closed]`) with a same-repository guard (`github.event.pull_request.head.repo.full_name == github.repository`), avoiding GitHub's December 2, 2026 default `pull_request_target` workflow block on public repositories.
- Removes the unused `zizmor: ignore[dangerous-triggers]` comment on that trigger and updates `test/eval/vorflux-hook-workflow.test.ts` to verify same-repo `pull_request` closed events and confirm fork pull request closures do not start the workflow.
- Pull request merge and close notices now ring only for branches in this repository (matching `pull_request_review` and `pull_request_review_comment`); fork pull requests and conflicted closures fall back to Vorflux's hourly check.
