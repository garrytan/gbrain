---
kind: fix
---
On a Rust brain, a link walk that meets a page record the store cannot resolve by its id (a damaged or old store) now fails with the error rust_store_unreadable, reason store_corrupt, and a message naming the page id. Before, the store panicked and the call failed with the generic error internal_error. A healthy brain is not affected; for a damaged one, restore a backup.
