---
kind: breaking
exception: data-loss
---
`gbrain jobs prune` refuses arguments it used to misread or ignore, because it then deleted job history nobody asked it to: `--older-than 1y` ran as one day, and `--status`, `--queue`, `--name` and positional arguments were dropped. `--older-than` takes whole days only (`30` or `30d`). A script or cron line that passes anything else to `jobs prune` now gets `invalid_params` and deletes nothing until it is changed.
