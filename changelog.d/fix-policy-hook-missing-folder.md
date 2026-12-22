**Deleting gbrain's folder no longer switches off an agent policy you enforce, and no longer locks you out of Claude Code or Codex when you don't.**

### Fixed

- gbrain's policy hooks live in the harness's own settings, so they stay behind when gbrain's folder is deleted. What happened then depended on the machine's `/bin/sh`. With dash (Debian, Ubuntu) every tool call was blocked, even if the policy was never enforced. With bash every call went through, even if it was. Now the hook's own command says whether enforcement is on. With enforcement on, a missing folder or hook script blocks the call, and the message names the settings file and how to get out. Otherwise the call goes through, with one line on stderr. (#13626)
- With enforcement on, a call the policy covers is now also blocked when gbrain's launcher or gbrain itself can't be started. Before, it went through.
- `gbrain policy setup`, `gbrain policy enforce` and the owner session keep the hooks on that machine up to date when enforcement changes, and Codex keeps trusting them. `gbrain doctor` warns with `policy_hook_outdated` when a hook says something else than the brain.

A hook written by an older gbrain behaves as before until you run `gbrain policy setup --harness claude-code` (or `codex`) again. If the policy isn't enforced, setup asks for a code to turn it on; leave that empty to refresh the hook and keep enforcement off. Then start a new session.

<!-- behavior-change: policy_hook_missing_folder_13626 -->
