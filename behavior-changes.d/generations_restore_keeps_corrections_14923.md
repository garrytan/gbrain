---
kind: fix
---
`gbrain repair generations --since` (the command doctor prints) no longer brings back by default a fact that the page has corrected, struck out, ended, made private or dropped since its facts table ended up inside a code block. Those are listed as `ambiguous` and come back only with `--include-ambiguous`. In 0.60.896.0 and 0.60.897.0 the restore added them back next to the corrected ones: if you ran it there, show the user the facts tables of the pages it named. A preview saved before this update has to be made again.
