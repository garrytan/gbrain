---
kind: default
---
New, on by default: gbrain setup for a harness now writes a short owner card beside the brain-first block in that harness's user-scope instruction file (for example ~/.claude/CLAUDE.md or Codex's AGENTS.md), naming the brain owner's name, aliases, email addresses and owner page so the agent knows whom it works for. It never includes phone numbers, never goes into a project or repository file, and is removed (or never written) for hosted or remote brains and brains that serve several people. Setup prints one line naming the file. Leave it out with gbrain setup <harness> --instructions-only --no-owner-card (remembered; --owner-card opts back in); --no-instructions and --remove remove it too. Existing installs get it on their next gbrain setup run, not on upgrade.
