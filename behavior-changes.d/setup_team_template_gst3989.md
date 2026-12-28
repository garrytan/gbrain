---
kind: add
---
New: gbrain setup <harness> --template team sets up a brand-new brain for a team in one run and refuses any brain that already holds notes (team_template_not_fresh). On PGLite the team brain runs as one always-on server: the owner's agent connects over HTTP with its own key, so keep gbrain serve --http running, and move to Postgres before a second computer joins.
