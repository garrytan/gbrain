**Everyday requests find GBrain's own skills more often, and `gbrain setup` no longer says that an uninstalled GSkills is still there.**

### Changed
- 48 of GBrain's skills have everyday phrasings among their triggers: "remind me to", "I took a photo", "did I ever reply to", "that's not right", "look through my notes". Your agent is offered the right skill for more of the ways people ask, and the test messages that need no skill bring one up slightly less often than before.
- The descriptions of 20 skills are less than half as long and say what you get and when to use the skill. Claude Code lists every skill's description on each request, so a shorter list leaves more room for the rest.

- New installs get GSkills v1.9.0. Skill suggestions use `@gskills/core` 1.3.8: questions about the agent itself, such as "Did my jobs do what they were for?", find the skill that answers them, and "Remind me on Thursday to call the plumber" no longer brings up a skill only because its name has "task" in it.

### Fixed
- With suggestions turned on for timed jobs in OpenClaw (`gbrain setup openclaw --suggest-in owner,conversation,cron`), a job is matched by its own request alone. The text OpenClaw puts around it no longer brings up skills that don't fit.
- `gskills uninstall` keeps one small file, your choice about usage counts. `gbrain setup claude-code` and `gbrain setup codex` took that file for an installed GSkills. They now say that GSkills was removed and name the command that adds it again: `gbrain setup claude-code --gskills` (or `codex`). Setup doesn't put it back by itself, and an upgrade doesn't mention it.
