---
kind: default
---
GBrain now asks before an embedding run only when its estimate is above sync.cost_gate_min_usd ($0.50 unless you changed it) or unknown. Until now gbrain embed --stale and features --auto-fix asked every time, however small the amount; now they start by themselves at or below it. Such a run has no limit unless you set one with --max-usd <usd>. If you had set this amount for gbrain sync, it now counts for these two as well. To be asked every time: gbrain config set sync.cost_gate_min_usd 0. To never be asked: gbrain config set sync.cost_gate_min_usd off. gbrain embed --all, embed --held, queued embedding jobs, doctor --remediate and onboard --auto still ask every time.
