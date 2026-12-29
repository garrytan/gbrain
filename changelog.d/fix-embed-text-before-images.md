**With image embedding on, `gbrain embed --stale` embeds your text first, and images can no longer hold it up.**

### Fixed

- `gbrain embed --stale` with `GBRAIN_EMBEDDING_MULTIMODAL=true` embeds the text first and then the images, inside one time budget (`GBRAIN_EMBED_TIME_BUDGET_MS`, 30 minutes by default). Images used to run first and without a limit, so a slow or failing image service kept new notes out of search by meaning for as long as there were images. A run that stops among its images exits with status 11 and says how many are left and which command finishes them. A run that stops there starts at another image next time, so one bad image doesn't use up every run.
- A short command such as `gbrain search` now saves the Decide receipts and spend it was still preparing when it ended. They are what `gbrain decide status` counts.
