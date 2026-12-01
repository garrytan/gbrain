---
kind: default
---
gbrain skillopt now promotes a rewrite only when its gains on individual benchmark cases outweigh twice its losses, never lets a case the skill already passes drop by more than 0.1, keeps lines marked [pinned], and refuses any candidate that weakens a confirmation, untrusted-input, secret-handling or owner-only rule. Some rewrites an earlier version accepted are now refused; the run receipt says why. Each run also appends its attempts to skills/<name>/skillopt/opt-memory.jsonl (redacted) and reads them back on the next run.
