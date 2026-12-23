---
surface: config-key
name: derive.max_usd_per_page
replacement: gbrain config set spend.hook '["/full/path/my-hook"]'
owner: garrytan
remove_after: 2027-01-12
---
GBrain stops keeping its own dollar limits, and derive.max_usd_per_page is one of them. Name a program of your own as spend.hook; GBrain asks it before every paid model call, and examples/spend-limits is an unsupported example. It isn't copied to the example program, because the program isn't told which page a call is for. If you do nothing, the setting has no effect after the removal, except that a saved 0 keeps its step off.
