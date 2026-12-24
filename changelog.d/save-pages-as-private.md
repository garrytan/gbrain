**You can ask GBrain to save an answer or idea as private, and a page or loop you closed stays closed when GBrain writes it again.**

<!-- behavior-change: save_pages_as_private -->

### Added

- `gbrain think --save --visibility private`, `gbrain brainstorm --visibility private` and `gbrain lsd --save --visibility private` save a page that only the brain's owner reads. So does a `--resume` of such a run. The label is stored together with the text, so the page is never open in between.
- `gbrain config set dream.drift.visibility private` does the same for new drift reports. A report you set to `visibility: world` stays open, unless its new text comes from something private.
- On the command line, any value other than `private` is refused before a model is called, and so is the option when no page would be saved. (`gbrain call think` treats an empty `visibility` as left out, like every other optional field.)

### Fixed

- A label stays when GBrain writes the page again. This covers a drift report on the same day, a repeated `gbrain think --save` and `gbrain brainstorm --resume`.
- A loop hidden with `gbrain loops hide <id>` stays hidden when GBrain reads its thread again and finds the same loop. If the quoted sentence changes, it can still come back as a new loop.

As before, a page made from something private is saved private without the option, and a page made only from open ones is open to everyone you added to that brain or source. Over MCP, `think` never saves: an agent saves the answer with `put_page` and `visibility: private`. Pinned questions stay the owner's.
