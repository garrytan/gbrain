---
kind: add
---
New: gbrain skills save-dir prints the folder an agent should save a new skill in (only the folder on stdout), and gbrain skills saves --json lists the skills GBrain's skill-creator and skillify saved, from a local, owner-only log of folder, name, SKILL.md hash and file list (never file contents). Neither opens a brain. gbrain config set skills.save_dir <absolute folder> sets the folder used when no project folder applies. Guide: docs/guides/skill-development.md#where-agent-saved-skills-go.
