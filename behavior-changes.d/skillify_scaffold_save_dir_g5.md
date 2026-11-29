---
kind: default
---
gbrain skillify scaffold now picks its folder the way gbrain skills save-dir does. A skills/ folder above the current folder counts only when it holds RESOLVER.md or AGENTS.md, or its parent holds one; a bare skills/ folder is passed over instead of failing with no_resolver. Inside Claude Code or Codex, ~/.openclaw/workspace is skipped. When no project folder applies, scaffold saves into skills.save_dir or the harness's own folder (~/.claude/skills, ~/.agents/skills) and writes only the skill's SKILL.md, script stub and routing-eval.jsonl there, with no test/ stub and no resolver row. New files are created exclusively, so two scaffolds of one name never overwrite each other. Pass --skills-dir to choose the folder yourself.
