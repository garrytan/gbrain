---
kind: breaking
exception: data-loss
---
gbrain apply-migrations no longer accepts --skip-verify and now exits 2 (unknown flag) instead of silently ignoring it. The flag was documented as bypassing post-condition migration verification hooks but was never wired into migration execution, which could mislead operators and scripts about whether verification ran on schema or data migrations; remove --skip-verify from any invocation so verification runs explicitly.
