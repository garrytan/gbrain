---
kind: fix
---
A fact or take whose text contains <br>, or starts and ends with ~~, now reads back from its page exactly as you saved it. Before, <br> came back as a line break, so the next edit of the page made a second fact and a forgotten one stayed listed, and a fact inside ~~ was lost when the brain was rebuilt from its files. In the page's file, <br> in a fact is now stored as &#60;br> and ~~ at its start as &#126;~; both look the same when displayed.
