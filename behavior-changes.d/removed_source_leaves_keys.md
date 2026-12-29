---
kind: fix
---
Removing a source (gbrain sources remove, sources purge, or the cleanup of an expired archive) now also takes it out of every live token and OAuth client that names it, and prints each key it changed. A key that could write to the removed source, or read nothing else, has no source left until you give it one: gbrain auth rescope --token <name> --sources <ids>. If you remove a source and add it again under the same name, give your keys access to it again. Keys are changed only when a source is removed from now on; gbrain access check --token <name> shows what a token reads, and gbrain auth clients the sources of each OAuth client.
