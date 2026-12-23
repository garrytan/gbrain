**A relay session passes on what an agent says, also when it looks like a key.**

### Changed
- One key-shaped text in an answer blanked the rest of that answer, and a prompt, approval or artifact that held one was refused. The relay now blocks only what belongs to its own host: GBrain's tokens and webhook secrets, the values of its secret environment variables, and its credential paths. Peer mail, relay grants and git handoffs still refuse text shaped like a key.

<!-- behavior-change: relay_sessions_pass_text_on -->
