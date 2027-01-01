---
important: data-loss
---
**Conversations you exclude stay away from every automatic model call, and imported chats and podcasts keep all their messages and episodes.**

### Fixed
- **Your exclusion list now holds everywhere.** `dream.synthesize.exclude_patterns` kept a conversation out of dream synthesis only. Automatic facts, conversation facts, atoms, dream patterns and the life chronicle still sent it to their model. Every step that reads conversations on its own follows the list now, for session files, saved pages and conversation pages. A plain list (`gbrain config set dream.synthesize.exclude_patterns "acme-example, widget-co"`) works like the JSON form. A list that can't be read is refused when you set it, and one that is already saved stops these steps until it's fixed, instead of counting as "nothing is excluded". Pages you save meanwhile wait and are read then. The run summaries say how many pages were left out. Standing questions and the search a dream uses while it writes can still find a saved page.
- **`cycle.conversation_facts_backfill.types` keeps to the types you named.** It takes a plain list (`meeting, email`) as well. A list that can't be read no longer widens to every type: setting it is refused, and from one that is already saved only the types GBrain knows are read.
- **Chats keep their messages when an answer lists times.** One line such as `- **Lunch with Alice** (12:30)` made GBrain read the whole chat as another layout: the messages above it were dropped, the ones below became one message by "Lunch with Alice", and the page was set aside as having nothing to extract. Nothing was lost from the page itself.
- **Every episode of a podcast gets its page.** When a feed gives many items one link (the show's home page in every episode, or one page with an anchor per entry), `published-works` kept a single page and wrote each item over the one before. The missing episodes come in with your next `gbrain sync`, as long as the feed still lists them.
- **Names in any script match.** A solo feed is no longer held because its owner's Cyrillic, Greek or Japanese name "does not match" itself, and people and companies with such names are linked.

**To get back what was missed:** a chat that was set aside is read again with `gbrain extract-conversation-facts --slug <page> --force`; in a Markdown folder, `grep -rlE '^ *- +\*\*.+\*\* +\(.*[0-9]:[0-9]{2}.*\) *$' .` finds the pages with such a line. If an earlier version left one page for a whole show and that page has a transcript, it stays beside the new pages, because the transcript can be another episode's; `gbrain works remove <slug> --source <id>` removes it. Facts that were already taken from an excluded conversation stay until you `gbrain forget` them.

<!-- behavior-change: conversation_exclusions_hold_13603 -->
<!-- behavior-change: imported_items_kept_13604 -->

Contributed by @DaCal90.
