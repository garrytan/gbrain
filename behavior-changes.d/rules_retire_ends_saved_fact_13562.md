---
kind: fix
---
gbrain rules retire now also ends the fact saved with the rule on a brain with managed writes. Before, it retired the rule page and then ended with an error, and the fact stayed active, so the rule could go on deciding what an agent may send. If you saw that error, run the same command once more. While policy.enforcement is enforced, it asks for your code for the saved send rule too, before anything changes.
