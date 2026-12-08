---
kind: breaking
exception: security
---
GBRAIN_HOOKS=0 now turns off only gbrain's memory hooks; the agent policy hook keeps gating tool calls while enforcement is on (turn it off with gbrain policy enforce advisory). A served.json policy copy more than a day old now makes the hook ask about a mapped call in every mode, not only when the copy said enforced, because a copy nobody refreshed may hide enforcement turned on elsewhere. Start gbrain serve or run gbrain policy show to refresh it.
