---
kind: fix
---
When a correction withdraws a fact, and its rule is private or for one person, the withdrawn fact now records only "corrected" as its reason. Until now it quoted the rule, and everybody who may read the fact could read it with include_expired. Agents that members run on one machine no longer read each other's write and correction receipts. An agent started with --stdio-member also no longer sees receipts written without it; the terminal still shows them. Reasons stored before this stay as they are.
