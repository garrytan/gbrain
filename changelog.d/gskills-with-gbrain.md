**A new install also gets GSkills: skills for research, fact checks, saving web pages and book notes that your agent runs when you ask.**

<!-- behavior-change: gskills_with_new_installs -->

### Added
- `gbrain setup claude-code` and `gbrain setup codex` add [GSkills](https://github.com/garrytan/gskills) on a new install, once gbrain is connected. It takes up to a minute, asks nothing, and starts nothing by itself. When it doesn't work, setup still succeeds and one line says how to try again.
- If you already have gbrain, nothing is installed: you get one line, once. `gbrain setup claude-code --gskills` adds the skills and changes nothing else.
- To leave them out: `--no-gskills`, or `gbrain config set gskills.install off`.

### Changed
- The next step `gbrain init` prints is now `gbrain setup claude-code` as in the guides, with its hooks. It said `--no-hooks`, which left out what brings your notes into each session. Where setup ran before, your own hooks choice stays.
- Skill suggestions use `@gskills/core` 1.3.6: "Did my agent really finish what it said it finished?" now gets one. It was taken for a question about the agent's own progress.
