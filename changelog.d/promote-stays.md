---
important: data-loss
---
<!-- behavior-change: promoted_person_keeps_facts_14227 -->
**What you said about your sister stays on her page after `gbrain people promote`, also when a chat is read again.**

### Fixed
- **A promoted person lost facts again.** Promote moves everything your chats say about "my sister" to her page. When one of those chats got another message, GBrain read it again and saved its facts under "my sister", so her page lost them one chat at a time. They now go to the same page, in the same words or in others, as long as every fact of that name in the chat was moved. A name that stands for two people, an undone promote, a line the assistant said, and a shared fact when her page is private stay as they were. So does what you said about yourself and only mentions her.

**Do you get back what her page lost?** Yes, by promoting the name once more. `gbrain people promote relationship/sister --into people/dana-example --dry-run` shows the facts it would move, and the same command with `--expect <digest>` moves them. They were saved all along, only without her page.

Contributed by @DaCal90.
