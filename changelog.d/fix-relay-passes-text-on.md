**A relay session passes on what an agent says, also when it looks like a key.**

### Changed
- One key-shaped text in an answer blanked the rest of that answer, and a prompt, approval or artifact that held one was refused. The relay now blocks only what belongs to its own host: GBrain's tokens, webhook secrets and relay keys, the logins of the worker's gateways, the keys and logins in GBrain's own files (`config.json`, `credentials.json`, `mounts.json`, `env`), the values of its secret environment variables, and its credential paths. Peer mail, relay grants and git handoffs still refuse text shaped like a key.
- Known limit: copy the relay database before you go back to an older version. That version hides such text again, and replaces it with `[redacted]` for good when it compacts a long session.

<!-- behavior-change: relay_sessions_pass_text_on -->
