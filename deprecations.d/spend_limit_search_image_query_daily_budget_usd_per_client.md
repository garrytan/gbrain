---
surface: config-key
name: search.image_query.daily_budget_usd_per_client
replacement: gbrain config set spend.hook '["/full/path/my-hook"]'
owner: garrytan
remove_after: 2027-01-12
---
GBrain stops keeping its own dollar limits, and search.image_query.daily_budget_usd_per_client is one of them. Name a program of your own as spend.hook; GBrain asks it before every paid model call, and examples/spend-limits is an unsupported example. If you had set an amount, the first command on each machine copied it into the example program and told you. If you do nothing, the setting has no effect after the removal, except that a saved 0 keeps its step off.
