---
kind: fix
---
Skill suggestions in Claude Code, Codex, Hermes, OpenClaw and Pi now rank better: "Mirror this book" suggests book-mirror first instead of its follow-up skill. Suggestions far behind the best one are dropped, and a message that matches a skill by one word only may now get none; naming the skill always works. An existing skill index keeps working and is rebuilt once in the background, so there is nothing to do in Claude Code, Codex and Hermes. For OpenClaw and Pi, run your gbrain setup command again, then restart the OpenClaw gateway.
