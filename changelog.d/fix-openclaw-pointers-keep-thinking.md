**Claude keeps its earlier thinking on OpenClaw while GBrain adds page pointers and Live Context each turn.**
<!-- behavior-change: openclaw_claude_keeps_thinking -->

### Fixed
- With Claude on OpenClaw's own runner, every question used to make Claude lose the thinking from all earlier ones, because GBrain's text moved to the newest question each time. GBrain now adds each question's context once, in front of that question, and leaves it there. No setting or hook permission is needed.
- In two 20-question chats with Opus 5.6 and invented data, thinking blocks lost went from 19 of 19 and 17 of 17 to none, and cost fell by 38% and 39%. In one 50-question chat it went from 40 of 40 to none, and cost fell by 58%. Correct answers were the same. A long chat where Claude thinks on every step can cost more, up to 18% in a cost model of 50 questions, because GBrain's text stays in the chat.
- A page that is deleted, purged or made private during a chat is taken out of the chat at the next question, with the thinking that followed it. If the brain can't be asked in time, the text is left out for that question.

### Known limits
- Earlier thinking is still lost once after a gateway restart, a fold or compaction, a removed page, a changed access rule for Core Memory, or a Core Memory read that timed out.
- Not tested: sign-ins and proxies where OpenClaw trims old thinking or tool results itself.
