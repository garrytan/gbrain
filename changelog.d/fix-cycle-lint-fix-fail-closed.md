---
type: fix
---
Fail closed on unreadable or unknown `cycle.lint_fix` values and honor `cycle.lint_fix` in `lint` (`fix: true`) and `lint-fix` Minion jobs so automated lint stays report-only without failing or retrying while manual `gbrain lint --fix` still repairs.
