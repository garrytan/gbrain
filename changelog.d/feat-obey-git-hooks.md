**gbrain obeys your own Git hooks.**

<!-- behavior-change: obey_user_git_hooks_295631 -->

### Fixed
- A `pre-commit` or `pre-push` hook you put into a brain repository now runs wherever gbrain commits or pushes there. Page writes and `--keep-checkout` pushes used to skip it. When the hook refuses, gbrain stops, shows what the hook said (`git_hook_refused`), keeps your pages and commits, and doesn't try again by itself.
