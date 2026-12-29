---
kind: action
---
If one core.hooksPath serves all your repositories, the post-commit hook that gbrain sources harden installs now pushes only repositories set up with gbrain sources harden. In any other repository it pushes nothing and writes one line to the push log; before, on an install without managed sources, it pushed there too. If you last ran gbrain sources harden before 0.60.185.0, run gbrain sources harden <source-id> once more: that older hook pushes on its own until it is replaced. To push another repository through GBrain by hand, use gbrain git commit-push --push-only --path <folder>.
