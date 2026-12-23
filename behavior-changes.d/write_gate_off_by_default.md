---
kind: default
---
gbrain no longer scans saved text for wording that reads like instructions to an agent. `write_gate.external_mode` and `write_gate.agent_mode` are now `off` unless you set them, so nothing new is flagged "unconfirmed" for its wording and nothing waits in `gbrain trust review` for it. Labels that say where a text came from ("written by an agent", "external, untrusted") are unchanged. If you set either mode, or `trust.agent_activation suppress`, it keeps working. To turn the flags back on, run `gbrain config set write_gate.external_mode flag` and `gbrain config set write_gate.agent_mode flag`. `correct` now saves a rule in the user's words whatever they are, and `correct_instruction_refused` is no longer returned.
