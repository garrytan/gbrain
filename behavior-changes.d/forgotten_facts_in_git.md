---
kind: fix
---
A forgotten fact now also gets a small file in the source's Git repository, under `.gbrain/withdrawals/`, so a brain built again from Git still refuses it. The file names the page and holds a fingerprint of the fact, never its text. The next sync writes the files for everything forgotten so far in one local commit; `gbrain sources git-gap <source>` shows beforehand how many. On a `canonical: git` source, facts forgotten on or from private pages stay in the database only. Nothing to run, and don't delete these files.
