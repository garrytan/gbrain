---
kind: fix
---
Conversation fact extraction now keys each page's extraction generation on the state of every extracted row on the page, not only on the newest row. After this upgrade, a conversation extraction batch that was frozen or still pending on the older release no longer matches its page: it is skipped as a revision conflict and the page is extracted again on the next run, which can cost one extra model pass per affected page. A page that was blocked from extraction after repeated failed batches is tried once more for the same reason. Superseded and retired facts now stay expired when a facts reconcile runs while the forget is still writing the page.
