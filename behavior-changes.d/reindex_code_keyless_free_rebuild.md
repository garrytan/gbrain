---
kind: fix
---
On a brain set up keyless (gbrain init --no-embedding), gbrain reindex-code now rebuilds code chunks and symbols without vectors, as --no-embed does, and says so on stderr, instead of stopping on "This brain has no explicit embedding model" or asking for paid approval. A sync tool that runs reindex-code after a code sync and pins the checkout afterwards no longer fails on a keyless brain. A brain with embeddings on is unchanged: re-embedding is still paid and still needs --yes, --max-cost or a preapproval.
