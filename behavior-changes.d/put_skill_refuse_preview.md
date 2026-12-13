---
kind: fix
---
put_skill now rejects dry_run requests with invalid_params instead of publishing a skill. This includes --dry-run on gbrain call put_skill and gbrain put-skill. Check a staged folder with gbrain skills check or preview a team proposal with gbrain skills share --dry-run. Neither check publishes the skill.
