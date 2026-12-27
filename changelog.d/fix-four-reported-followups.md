---
important: data-loss
---
**Your notes in saved chats and calls stay where you put them, and a move to a free local model works with a limit of 0 again.**

### Fixed
- A note you wrote under a message that an earlier version had saved with `<REDACTED:user-pattern>` in it stays under that message when the chat is imported or archived again. The message was there twice before, and the note ended up inside the first one.
- `gbrain import <folder> --calls` brings back a call whose page you deleted, with who may read it as before. It stopped with "an expected revision is required". What was on the deleted page stays among its saved versions. A call you didn't touch is now reported as unchanged, not as kept.
- `gbrain migrate embeddings --max-cost-usd 0` works again for a model that costs nothing, also after `--no-embed`. A paid model is still refused at 0.
- `--max-usd off` works for `gbrain skillopt --all` and `gbrain embed --held`. Skills whose estimate is above what is left of `--brain-wide-max-cost-usd` now start and stop at that limit, and the screen gives the reason when a skill can't run.
- The nightly cycle again folds a page that holds only a name into that person's or company's page when the name has a sign in it, such as `# Harbor & Sons` or `# "Nico"`. A page that says anything more still stays.
- `gbrain learned` no longer names your own page as one that says too little.
- `sync.exclude` as a JSON list with a path added behind it, such as `["private/"],latest.md`, keeps out everything it names. Only the added path counted before.
- The notice about a step that was switched on in an earlier version also appears for the values `yes`, `1` and `on`.
- A correction you save with `remember` ends the older fact on the person's page again when a brain still holds many copies of that fact, such as the ones conversation extraction made before 0.60.398. Copies on other pages, or private ones, took all the places the save looks at, and the old fact could stay current beside the new one.

Contributed by @DaCal90, who found and described all of these.
