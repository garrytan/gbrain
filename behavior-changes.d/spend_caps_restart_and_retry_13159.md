---
kind: fix
---
An embedding backfill whose worker restarts now continues with what is left of its cap instead of ending with a $0 cap, and a restart no longer counts the whole cap as spent. A stopped worker holds the most its calls so far could have cost, and a free embedding model is never stopped by a used-up backfill cap. Chat calls under a spend cap retry a 429, a 5xx or a lost connection up to two times on the same model, each attempt reserved within the cap. A model without a known price keeps the old limits until its rate is registered, and a capped call whose highest cost cannot be known is still not retried.
