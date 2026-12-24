**With pinned skills on OpenClaw, Claude keeps its earlier thinking when OpenClaw continues a chat by itself.**

### Fixed
- When a background command finishes, OpenClaw sends Claude a turn of its own. GBrain's skill plugin left the pinned skills and the operator rule out of that turn, so the system prompt changed and Claude lost all its earlier thinking in that chat. Such a turn now keeps what the last user turn got. On a chat the owner shares with others, a turn that belongs to someone else never gets the owner's rule or pins. Run `gbrain setup openclaw` again and restart the OpenClaw gateway once to get the new plugin code; `gbrain doctor` says so.

<!-- behavior-change: openclaw_follow_ups_keep_pins -->
