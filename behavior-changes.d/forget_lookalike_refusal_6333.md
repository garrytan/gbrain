---
kind: breaking
exception: data-loss
---

gbrain forget now refuses when it would also remove a different fact whose text differs only in a sign, a comparison or the capitals of a path or code symbol, for example 5ms when you forget -5ms. Before, both facts were removed and could not be saved again. The refusal starts with claim_lookalike and, on the brain host, names the other facts. To remove them all, run gbrain forget <id> --include-lookalikes, or pass include_lookalikes: true over MCP. Copies of the same fact still go together. Facts that differ only in this way are now also kept apart when they are saved, instead of the second one being reported as a duplicate. gbrain learned-undo now refuses when the fact has other active copies; run gbrain repair duplicate-facts first, or forget the fact.
