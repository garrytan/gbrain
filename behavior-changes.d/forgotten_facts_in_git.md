---
kind: fix
---
A forgotten fact now also gets a small file in the source's Git repository, under `.gbrain/withdrawals/`, so a brain built again from Git still refuses it. The file names the page and holds a fingerprint of the fact, never its text. The next sync writes the files for everything forgotten so far in one local commit; `gbrain sources git-gap <source>` shows beforehand how many. This applies to sources where GBrain commits pages. Facts forgotten on or from private pages that aren't in Git stay in the database only. Nothing to run, and don't delete these files.
