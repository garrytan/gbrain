---
kind: fix
---
On a Rust brain, the error for writing an empty body over a page that has content now counts the stored size in UTF-16 characters (so a page with an emoji reports one more than before) and uses the long dash in its message, the same text PGLite and Postgres give. Only the wording of the message changed; the code empty_overwrite and the refusal are the same.
