**Deleting gbrain's folder no longer switches off an agent policy you enforce, and no longer locks you out of Claude Code or Codex when you don't.**

### Fixed

- gbrain's policy hooks live in the harness's own settings, so they stay behind when gbrain's folder is deleted. What happened then depended on the machine's `/bin/sh`. With dash (Debian, Ubuntu) every tool call was blocked, even if the policy was never enforced. With bash every call went through, even if it was. Now the hook's own command says whether enforcement is on. With enforcement on, a missing folder or hook script blocks the call, and the message names the settings file and how to get out. Otherwise the call goes through, with one line on stderr. (#13626)
- With enforcement on, a call the policy covers is now also blocked when gbrain's launcher or gbrain itself can't be started. Before, it went through.
- With enforcement on, a copy of the policy that is missing, says "not enforced" or belongs to another brain no longer decides that a call isn't covered. The hook asks gbrain, and if `gbrain serve` for that brain isn't running, the call asks (Codex blocks).
- `gbrain policy setup` now says a harness is protected only after it has read the hook back, and only if `served.json` was written and the hook covers every tool. It keeps another hook that shares gbrain's group, and it never turns a hook back on that you turned off in Codex.
- `gbrain policy enforce <mode> --dry-run` now only shows what would change. Before, it applied the change.
- `gbrain policy setup`, `gbrain policy enforce` and the owner session keep the hooks on that machine up to date when enforcement changes, and Codex keeps trusting them. `gbrain doctor` warns with `policy_hook_outdated` when a hook says something else than the brain, or is from an older gbrain. A brain that isn't enforced can't switch off or take over a hook you enforced for another one.

A hook written by an older gbrain behaves as before until you run `gbrain policy setup --harness claude-code` (or `codex`) again. If the policy isn't enforced, setup asks for a code to turn it on; leave that empty to refresh the hook and keep enforcement off. Then start a new session.

<!-- behavior-change: policy_hook_missing_folder_13626 -->
