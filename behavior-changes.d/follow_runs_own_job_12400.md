---
kind: fix
---
gbrain jobs submit <name> --follow and gbrain doctor --remediate now run only the job they submitted and its children. They used to run every job already waiting in the queue first. If a script relied on --follow to empty the queue, run gbrain jobs work instead; it can run paid jobs, so ask the user first.
