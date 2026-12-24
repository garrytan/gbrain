---
kind: fix
---
remember answers "duplicate" only when the saved fact already says everything your agent stated: the text and also the start date, the end date and the claim fields. The same sentence about another month or with another number is saved as its own fact, and a date or number the saved fact lacked is added to it. Before, both were dropped with the answer "already knew this". Figures lost that way were never stored, so tell your agent again if one is missing. The claim_ignored field is gone from the reply, because no claim is ignored any more. forget still withdraws the whole sentence; its reply now lists the other facts that ended with it in also_expired.
