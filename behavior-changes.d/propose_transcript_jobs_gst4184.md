---
kind: add
---
gbrain propose and gbrain onboard --propose can now suggest two more jobs from your archived agent conversations, with no Google account and no model call: repeat_task, when three or more conversations opened with the same request, and repasted_context, when the same block of 200 or more pasted characters went into two or more conversations. They count conversations rather than day pages, read only pages whose speaker marker the archive wrote for you (a headless or scripted session counts as nobody's), and save none of the text. repeat_question now reads only those pages too. Turn either new job off with gbrain config set propose.signals.off repeat_task,repasted_context.
