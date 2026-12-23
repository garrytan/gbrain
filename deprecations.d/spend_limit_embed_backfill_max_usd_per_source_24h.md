---
surface: config-key
name: embed.backfill_max_usd_per_source_24h
replacement: gbrain config set spend.hook '["/full/path/my-hook"]'
owner: garrytan
remove_after: 2027-01-12
---
GBrain stops keeping its own dollar limits, and embed.backfill_max_usd_per_source_24h is one of them. Name a program of your own as spend.hook; GBrain asks it before every paid model call, and examples/spend-limits is an unsupported example. If you had set an amount, the first command on each machine copied it into the example program and told you. After the removal GBrain doesn't count this amount itself. If it is still set and your program has no copy of it, the paid work it limits stops with a message until you add it there or unset it. A saved 0 keeps its step off.
