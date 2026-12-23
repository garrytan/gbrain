**GBrain's skill suggestions in OpenClaw now follow the agent's current skill list.**

### Fixed
- The OpenClaw skill plugin reads the agent's skill list from OpenClaw's running config on every turn: the agent's own `skills`, or `agents.defaults.skills` if it has none. Skills outside the list are not suggested or shown as pinned. Before, the plugin used the answer OpenClaw gave at the last setup or refresh. An agent with no list works as before. Run `gbrain setup openclaw` again and restart the OpenClaw gateway once to get the new plugin code.

<!-- behavior-change: openclaw_current_skill_list -->
