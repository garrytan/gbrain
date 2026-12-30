---
important: regression
---
**Opening the facts of a big page works, stays, and no longer holds up your saves.**

### Fixed
- **Pages with many facts.** `gbrain repair open-facts` changed every fact of a page in one write, which ran into the time limit on a page with hundreds of facts, so none of them opened. It changes at most 100 per write now, and your saves get in between. A page made private halfway keeps the rest of its facts private. Contributed by @joelsartain (#11880).
- **Opened facts that closed again.** A fact from a conversation, a capture hook or a connector that also stood in a page's facts table was opened in the database only, and the page's next save made it private again. It is opened in the table too. If you opened such facts with an older version, preview and apply that class once more. Contributed by @joelsartain (#14900).
- **Saves refused while conversation facts are stored.** Storing the facts of one conversation read the whole facts table three times while other writes waited, and one batch could carry the facts of ten conversations. It reads only the facts of that page now, stores at most 100 per batch unless one conversation has more, and adds facts with vectors in smaller steps. Reported by @onchito-walks (#11880).
