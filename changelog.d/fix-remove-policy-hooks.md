**Removing gbrain now takes its agent policy hooks out too, and asks you for a code first when your policy may be enforced.**

### Fixed

- `gbrain setup claude-code --remove`, `gbrain setup codex --remove` and `gbrain bootstrap uninstall` now also remove the policy hooks of the gbrain folder they remove. Before, the hooks stayed in the harness's settings, and once the folder was gone you had to delete them by hand. (#13626)
- If your policy is enforced, or the hook is from an older gbrain and doesn't say, you type a code first in your own terminal. `--yes` doesn't replace it, and an agent session can't give it. Without the code, `setup --remove` keeps the hooks working, exits 1 and prints the command to run, and `bootstrap uninstall` stops before it removes anything.
- Another gbrain folder's hook stays. So do the hooks while another `gbrain setup` connection still uses the same folder.
- Codex keeps trusting your own hooks that came after gbrain's in `hooks.json`. If that can't be done safely, nothing is changed and the message says so.

<!-- behavior-change: policy_hook_removal_13626 -->
