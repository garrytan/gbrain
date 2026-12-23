---
kind: default
---
Relay v2 sessions no longer withhold text for being shaped like a key, a signed token, a cookie or a password. Before, one such text in an agent's answer blanked the rest of that answer in the event stream, and a prompt, approval or artifact holding one was refused with `relay_secret_blocked`. Whoever may read a session now reads what the agent wrote. Still blocked everywhere: the relay's own tokens and webhook secrets, the values of the relay host's secret environment variables, and credential paths such as `~/.ssh`. Peer mail, relay grants and git handoffs still refuse text shaped like a key, because it may reach another person or a git remote.
