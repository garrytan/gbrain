### Fixed
- **Chats without times whose answer is a timed plan with text under each item.** GBrain read the items of the plan as the speakers and left out what you had written. A chat between You and ChatGPT, or User and Assistant, keeps its messages now. A page that was set aside is read again with `gbrain extract-conversation-facts --slug <page> --force`.
- **Doctor names an exclusion list that can't be read** as the reason why saved pages wait for their facts, and the atoms backlog no longer counts pages that the list leaves out.

Contributed by @DaCal90.
