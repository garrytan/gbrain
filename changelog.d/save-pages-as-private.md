**Ask for a private page when GBrain saves an answer or an idea.**

<!-- behavior-change: save_pages_as_private -->

### Added

- `gbrain think --save --visibility private`, `gbrain brainstorm --visibility private` and `gbrain lsd --save --visibility private` save a page that only the brain's owner reads. So does a `--resume` of such a run. The label is stored together with the text, so the page is never open in between.
- `gbrain config set dream.drift.visibility private` does the same for new drift reports. A report you set to `visibility: world` stays open.
- On the command line, any value other than `private` is refused before a model is called, and so is the option when no page would be saved. (`gbrain call think` treats an empty `visibility` as left out, like every other optional field.)

Without the option, a page is open to everyone you added to that brain or source, as before. Over MCP, `think` never saves: an agent saves the answer with `put_page` and `visibility: private`. Pinned questions stay the owner's.
