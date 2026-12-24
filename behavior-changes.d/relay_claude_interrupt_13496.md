---
kind: fix
---
In Agent Relay, interrupting a Claude Code turn (gbrain relay session stop --mode interrupt_turn, or steer --mode interrupt_and_steer) now keeps the session open for the next message; before, it ended the session. A Claude Code, Codex or ACP session whose agent exits in the middle of a turn now reads failed with error_code exited_mid_turn instead of completed, also when the exit code is 0. If a script treats completed as success, it now sees these cut-off jobs as failed.
