---
kind: fix
---
gbrain rules retire now also ends the fact saved with the rule on a brain with managed writes. Before, it retired the rule page and then ended with an error, and the fact stayed active, so the rule could go on deciding what an agent may send. If you saw that error, run the same command once more. While policy.enforcement is enforced, a saved send rule still applies until you let it go with gbrain policy release, as before; the command now says so.
