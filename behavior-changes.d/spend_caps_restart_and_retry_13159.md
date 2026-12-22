---
kind: fix
---
An embedding backfill whose worker restarts now continues with what is left of its cap instead of ending with a $0 cap, and three restarts no longer turn automatic embedding off for a day. A stopped worker holds only what its sent calls could have cost, and a free embedding model is never stopped by a used-up backfill cap. Chat calls under a spend cap retry a 429, a 5xx or a lost connection up to two times, each attempt reserved within the cap. A model without a known price keeps the old limits until its rate is registered, and a capped call whose highest cost cannot be known is still sent once.
