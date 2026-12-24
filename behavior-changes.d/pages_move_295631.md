---
kind: add
---
`gbrain pages move <slug...> --from <source> --to <source>` moves pages to another source of the same brain with their file, facts, links, history and vectors. It shows what would move first and changes nothing until you add `--apply --expect <hash>`. A private page stays private, and a page that leaves a private source is marked private unless you pass `--open`. Links from pages in a private source (`gbrain sources set-private`) to pages in the default source are now kept.
