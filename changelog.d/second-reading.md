---
important: data-loss
---
<!-- behavior-change: figure_back_at_an_earlier_value_13840 -->
**A figure that goes back to an earlier value is saved again: 50, then 40, then 50 are three readings, not two.**

### Fixed
- **The third reading was thrown away as a repeat.** You told GBrain a weight, a price or a monthly revenue, later another value, and later the first value again. The last one is worded like the first, so GBrain took it for a copy, and your agent went on naming the value in between as the latest. This happened with `remember`, in notes, in live chats and imported conversations, and in the facts table of a page. Now it is a new reading when the figure held another value in between. Saying the same value twice in a row still saves one fact.
- **A private fact you later shared with every agent disappeared for them after a night.** When you saved the same words again with `visibility: world`, the nightly run kept only the private row. Both stay now.
- On a brain without a folder, a figure from a note was saved without its value, so `find_trajectory` showed nothing. It's saved with it now.
- A shoe or clothing size that an agent took from a tool's text no longer hides the one you told GBrain, when your profile reads two pages. Both show.
- `gbrain repair duplicate-facts` no longer offers such a reading as a duplicate.

**Do you get back what was lost?** A shared fact that disappeared comes back by itself on the first night after the upgrade, and so does a reading that stands in a page's facts table. A reading GBrain answered with `duplicate`, or left out of a note or a conversation, was never saved: tell it once more.

Contributed by @DaCal90.
