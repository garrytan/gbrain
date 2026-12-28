---
kind: fix
---
A page write that leaves out facts or takes because they were purged now says so in its receipt. `purged_rows_left_out` gives the row numbers (`fact_rows`, `take_rows`), never the claims, a message, and a fix. When the page itself was purged earlier the fix is `gbrain pages unpurge <slug> --source <id>`, which only the brain's owner can run on the brain host; saving the same content again then keeps the rows. A fact purged on its own stays out, and the receipt says that no command takes that back. What is saved has not changed: purged rows were left out before too, without a word.
