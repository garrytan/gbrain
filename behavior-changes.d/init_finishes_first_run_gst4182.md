---
kind: fix
---
A new brain made by gbrain init no longer lists setup migrations as pending: init runs them itself, with the policy gbrain setup already used, and leaves v0.11.0 for the finishing command only when it would edit an existing host AGENTS.md or OpenClaw cron manifest. Init also checks memory on a throwaway check brain in a temporary home (it saves a note, recalls it and deletes that brain), so your own brain gets no test fact and the quickstart no longer asks you to save one. The readout names the engine, brain path, keys, migrations and memory check, and init --json adds first_value. This adds about five seconds to a new brain's init; existing brains are not touched.
