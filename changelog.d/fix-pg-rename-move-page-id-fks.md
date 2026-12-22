---
kind: fix
---
Relocate all remaining durable `pages(id)` foreign-key references (takes, synthesis evidence, tags, raw data, entity identities, link relationships, transitions, edge proposals, wanted links, guest promotions, chronicle and atom extraction state, label guards, spend and embedding budgets, publication clocks, and retrieval timestamps) during fallback rename reconciliation, and enforce a schema drift guard against `pg_constraint` on both PGLite and PostgreSQL.
