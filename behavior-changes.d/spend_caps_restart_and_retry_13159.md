---
kind: fix
---
An embedding backfill whose worker restarts now continues with what is left of its cap instead of ending with a $0 cap, and a restart no longer counts the whole cap as spent. A stopped worker holds the most its calls so far could have cost, and a free embedding model is never stopped by a used-up backfill cap. Chat calls under a spend cap send a request the provider refused (429, 503 or 529) up to two more times on the same model, each attempt reserved within the cap. A 500, a 504 or a lost connection may have billed and is still not retried under a cap. A model without a known price keeps the old limits until its rate is registered.
