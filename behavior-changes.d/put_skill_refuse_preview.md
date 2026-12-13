---
kind: fix
---
gbrain call now refuses --dry-run before dispatch instead of ignoring the flag. JSON dry_run remains specific to each operation. For example, put_page supports it but put_skill now returns invalid_params instead of publishing a skill. Check a staged folder with gbrain skills check or preview a team proposal with gbrain skills share --dry-run.
