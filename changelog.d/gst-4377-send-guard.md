**OpenClaw hosts can now make an agent ask before it sends, spends, deletes or publishes anything, or let only the owner's own turns through without asking. It is off until you turn it on.**

### Added
- `gbrain setup openclaw --send-guard ask` makes every call of a listed outbound tool pause and ask through OpenClaw's approval card (allow once or deny, two minutes). A deny, a timeout, a cancelled run or no approval route blocks the call. `--send-guard owner-direct` lets a user turn from a verified owner sender (`--owner-sender`) through and asks on every other turn, judged only from what OpenClaw itself reports about the sender, never from message text. `--send-guard off` is the default and changes nothing.
- `--send-guard-allow <tool>` lets cron and heartbeat runs use one listed tool without asking, so a scheduled job never needs the guard switched off.
- The list of tools that ask ships inside the plugin with a version and a digest, so it only changes with a gbrain release. OpenClaw's `message` tool asks by action, and a reply into the conversation the turn came from passes.
- An agent that once had the guard on keeps asking if the plugin's state file goes missing or cannot be read.
- `gbrain setup openclaw --status --json` lists each agent's guard, its allow list, the list version and digest, and whether the gateway runs plugin code that enforces it.
- Turning the resolver off refuses with `skill_resolver_send_guard_set` while any agent still has the guard on, and a run that asks for the guard but has to skip an agent fails and names it, so a guard never goes missing without a message.
- Doctor warns with `skill_resolver_send_guard_outdated` when a guard is set but the plugin code in the gateway predates it.

### Changed
- The OpenClaw skill-resolver plugin code is now version 12. Rerun the `gbrain setup openclaw` command you installed with and restart the gateway to load it.
