**Choosing another model for reading facts no longer makes GBrain read old text again.**

### Changed
- When you change `facts.extraction_model`, that alone never makes a page due again: the new model gets what is written or changed from then on. Before, the next change to a page over 1 MB sent all of its text to the new model again, up to the limit in `derive.max_usd_per_page` (2 dollars by default, no limit with `spend.posture tokenmax`). A conversation that was only half read when you switched also started over. A piece the earlier model failed on still goes to the new one. To have a large conversation read again by the new model, run `gbrain extract-conversation-facts --source-id <source> --slug <page> --force`.
