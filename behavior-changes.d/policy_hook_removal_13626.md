---
kind: fix
---
gbrain setup claude-code --remove, gbrain setup codex --remove and gbrain bootstrap uninstall now also remove the agent policy hooks that belong to the gbrain folder being removed. Before, those hooks stayed in the harness's settings. When your agent policy may be enforced you type a code first, in your own terminal; --yes does not replace it. Without the code, setup --remove removes the rest, keeps the hooks and exits 1, and bootstrap uninstall stops before it removes anything. A script that removes gbrain without a terminal is only affected if a policy hook is installed and the policy may be enforced. gbrain setup claude-code --remove --dry-run shows what would happen.
