---
kind: fix
---
`gbrain claims check` and the `check_claims` tool now read numbers the way the text writes them, such as `8,5 %`, `1.250.000`, `2,5 Millionen` and `3億円`. Before, a draft saying `85 %` was approved by an allowed line saying `8,5 %`. A number that can be read two ways, such as `1.250` in a Spanish sentence, is no longer approved: it comes back `not_found` with a new `unclear` field that holds both readings and the line. English sentences get the same answers as before. If you approved a draft with numbers in another language, check it again.
