---
kind: breaking
exception: security
---
Rust stores copied from another database now require verified source text-matching metadata for fact withdrawals. Seeded stores with unknown text rules refuse use until a verified non-destructive reseed into a new store. Existing data remains intact. Older addons refuse stores that require the new metadata. Fresh native stores keep native text rules. The default engine does not change.
