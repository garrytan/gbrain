**With pinned skills on OpenClaw, Claude keeps its earlier thinking when OpenClaw continues a chat by itself.**

### Fixed
- When a background command finishes, OpenClaw sends Claude a turn of its own. GBrain's skill plugin left the pinned skills and the operator rule out of that turn, so the system prompt changed and Claude lost all its earlier thinking in that chat. Such a turn now keeps what the last user turn got. On a chat the owner shares with others, a follow-up that belongs to someone else, or whose answer goes to someone else's chat, does not get the owner's rule or pins. Still without them, so Claude can lose its thinking there: OpenClaw's own turns before the first message after a gateway restart, results of work started before that restart, generated images and videos, goal steps on a session the owner shares with others, and scheduled jobs after someone else has written in the chat. Run `gbrain setup openclaw` again and restart the OpenClaw gateway once to get the new plugin code; `gbrain doctor` says so.

<!-- behavior-change: openclaw_follow_ups_keep_pins -->
