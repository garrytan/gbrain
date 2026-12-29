---
kind: fix
---
The OpenClaw skill plugin now reads each agent's skill list from OpenClaw's running config on every turn: the agent's own skills list, or agents.defaults.skills if it has none. Skills outside the list are not suggested or shown as pinned. Before, the plugin used the answer OpenClaw gave at the last setup or refresh. An agent with no list works as before. Run gbrain setup openclaw again and restart the OpenClaw gateway once to get the new plugin code.
