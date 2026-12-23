---
kind: default
---
GBrain now asks before an embedding run only when its estimate is above sync.cost_gate_min_usd ($0.50 unless you changed it) or unknown. Until now gbrain embed, jobs submit embed, features --auto-fix, doctor --remediate and onboard --auto asked every time, however small the amount; now they start by themselves at or below it when embedding is all they pay for, or when they pay for nothing. If you had set this amount for gbrain sync, it now counts for these commands too. To be asked every time: gbrain config set sync.cost_gate_min_usd 0. To never be asked: gbrain config set sync.cost_gate_min_usd off. gbrain embed --all and embed --held always ask.
