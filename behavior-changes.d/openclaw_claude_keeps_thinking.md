---
kind: default
---
With Claude on OpenClaw's own runner, GBrain now adds each question's Live Context, page pointers and notices once, as a message in front of that question, and leaves it there on every later request. Before, that text moved to the newest question each time, which made Claude lose the thinking from all earlier questions. No setting or hook permission is needed, and the text is still not written to OpenClaw's transcript. A page that is deleted or made private during a chat is taken out at the next question. Other models, CLI runners and promptCacheMode "legacy" work as before.
