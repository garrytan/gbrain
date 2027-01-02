---
important: data-loss
---
**GBrain no longer blacks out links, page names and ordinary words when it saves your chats.**

### Fixed
- **Links and page names with `pa-` in them** (`https://news.example.com/pa-house-votes-on-the-new-budget`, `springfield-pa-home-inspection`, `…-pa-svenska-…`). GBrain took everything from `pa-` on for a Voyage key and put `<REDACTED:voyage>` in its place: in saved chats, in search results, and in notes it pushed with Git. Now a part after `pa-` counts as a key only when it is made of random characters, as a real one is. Real keys are still hidden.
- **A word that stood after a password label once.** `POSTGRES_PASSWORD: postgres` in one message took "postgres" out of the whole chat, also out of the middle of longer words. Now a word, name or page name after a password or login label is hidden right there and nowhere else. Generated passwords (also app passwords of small letters alone), keys, tokens, bearer values and cookies are still hidden wherever the chat repeats them.

**What this means for your passwords:** if your password is made of words or reads like one (`sunflower2024`, or a short password of random letters that happens to sound like a word), and you use it again in a sentence, it stays readable in that sentence of the saved chat.

**Chats you already have:** when a chat goes on or is imported again, GBrain puts the links back from the program's own log. Update before your program deletes its old logs (Claude Code does after 30 days by default). Words that were taken out of a whole chat earlier mostly stay hidden where they were; new messages keep them.

**If you use the `rust-next` engine:** it still saves chats with the old rules, so it hides there what it hid before. It follows in a later release.

<!-- behavior-change: chats_keep_ordinary_words_13618 -->

Contributed by @DaCal90 and @helsinglight.
