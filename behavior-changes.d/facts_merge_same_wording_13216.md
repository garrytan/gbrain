---
kind: fix
---
Saving a page and the nightly dream consolidate step now merge two saved facts only when they have the same words, in every language. Before, facts whose embeddings were close were merged, so two different facts such as "takes her pill before breakfast" and "takes her pill after breakfast" could become one and the other was lost. Reworded duplicates now stay as separate facts. Setting facts.dedup_veto to off brings the old merging back, with its losses.
