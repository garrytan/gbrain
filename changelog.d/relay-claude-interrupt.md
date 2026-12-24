**Interrupting Claude Code through Agent Relay stops the current turn and keeps the session, and an agent that dies halfway no longer reads as finished.** `gbrain relay session stop <session_id> --mode interrupt_turn` and `gbrain relay session steer <session_id> --mode interrupt_and_steer` both ended the whole Claude Code session. It read as `completed` with exit code 0, the next message was refused or never answered, and nothing said why.

### Fixed
- Interrupting a turn now asks Claude Code to stop it instead of sending a signal that makes the program exit. The session stays open with everything said so far, and Claude Code answers the next message (#13496).
- If Claude Code, Codex or an ACP agent exits in the middle of a turn, the session reads `failed` with `exited_mid_turn`, also when the exit code is 0. A session you stop yourself reads as before.
- An ACP agent that answers after Relay gave up on its silent turn no longer loses that answer: it's saved in the session like any other.

<!-- behavior-change: relay_claude_interrupt_13496 -->
