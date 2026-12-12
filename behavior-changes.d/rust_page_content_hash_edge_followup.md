---
kind: fix
---
On a Rust brain, a page written without a content hash now gets the same hash PGLite and Postgres give it. The hash is computed before the text reaches the Rust store, over the text as JavaScript holds it, so two pages that differ only in a lone surrogate half no longer hash alike. For every other page the hash is unchanged. A Rust brain that purged a page before this change recorded it under the old hash, which turns a lone surrogate half into U+FFFD, sorts tags by UTF-8 bytes and spells a -0 in the frontmatter as -0.0. Writing a page without a hash of its own is now refused when either its stored hash or that old hash is purged, so content purged before this change cannot be saved again. The Rust engine is optional and opt-in.
