---
surface: cli-flag
name: gbrain chronicle-backfill --max-usd
replacement: gbrain config set spend.hook '["/full/path/my-hook"]'
owner: garrytan
remove_after: 2027-01-12
---
GBrain stops keeping its own dollar limits. From then on gbrain chronicle-backfill --max-usd only passes the amount to the program you named as spend.hook, which GBrain asks before every paid model call; examples/spend-limits is an unsupported example. Without such a program, GBrain refuses the amount before anything is spent and says why. If you do nothing, runs with this limit stop working after the removal.
