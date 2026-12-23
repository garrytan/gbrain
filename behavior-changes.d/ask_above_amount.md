---
kind: default
---
GBrain now asks before an embedding run only when its estimate is above sync.cost_gate_min_usd ($0.50 unless you changed it) or unknown. Until now gbrain embed --stale and features --auto-fix asked every time, however small the amount; now they start by themselves at or below it. If you had set this amount for gbrain sync, it now counts for these two as well. doctor --remediate and onboard --auto no longer ask when every step is free. To be asked every time: gbrain config set sync.cost_gate_min_usd 0. To never be asked: gbrain config set sync.cost_gate_min_usd off. gbrain embed --all, embed --held and queued embedding jobs always ask.
