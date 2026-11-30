---
kind: add
---
gbrain propose and gbrain onboard --propose can now suggest two more jobs from your archived agent conversations, with no Google account and no model call: repeat_task, when three or more conversations opened with the same request, and repasted_context, when the same block of 200 or more pasted characters went into two or more conversations. They count conversations rather than day pages, read only the messages the archive labels as yours, and save none of the text. Turn either off with gbrain config set propose.signals.off repeat_task,repasted_context.
