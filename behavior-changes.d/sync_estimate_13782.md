---
kind: fix
---
The cost estimate that gbrain sync makes before it embeds now counts changed notes it used to leave out: notes in a source that is a folder inside a repository, and notes that arrive with the run's own pull. A sync that used to show $0.00 can now go above sync.cost_gate_min_usd ($0.50 by default). It then asks first, or, without a terminal, imports the notes and leaves the embedding for later. To embed without the question, raise sync.cost_gate_min_usd.
