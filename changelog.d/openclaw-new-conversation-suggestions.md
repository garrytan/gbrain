**In OpenClaw, the same question in a new conversation finds the right skill again.**

### Fixed
- After `/new`, `/reset`, or OpenClaw's daily or idle reset, GBrain still remembered which skills it had offered in the old conversation. A question asked again got no skill, or the next best one. GBrain now starts fresh with each conversation, and a session brief comes again after a daily or idle reset too. Run `gbrain setup openclaw` with the flags you installed with, then restart the gateway once.
