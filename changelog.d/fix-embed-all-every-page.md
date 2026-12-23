**`gbrain embed --all` now goes through every page, and a stopped run continues without paying for the finished pages again.**

### Fixed
- **Every page is read (#13396).** `gbrain embed --all` took one list of the 100,000 most recently changed pages, reported success, and sent the same pages to the provider again on the next run. It now walks all pages. If pages are left at the end, the run fails and says how many. Contributed by @DaCal90.
- **A stopped run continues.** Run the same command again to embed only the pages that are left. The price question first says that it continues a run, when that run began, and how many pages are done and left. A finished run, another embedding model or dimension, another `--source`, or seven days without activity starts from the beginning.
- **An approval covers one run.** When you approve the rest of a run, the approved command names that run with `--continue-run`. If the run has finished in the meantime, nothing is embedded or paid for. The commands printed after a stop or a failure name the run and its source in the same way.
- **A job for every page keeps its cost cap.** `gbrain jobs submit embed --params '{"all":true}' --yes` queued the job without the cap it had just printed. The job now stops at that cap.
- **A background `embed --all` job isn't repeated after it left pages behind.** It fails, names the reason and prints the command that continues with those pages.
- **New `--start-over`** makes `gbrain embed --all` ignore a stopped run and embed every page again.
- **Two runs at once don't pay twice.** A second `gbrain embed --all` embeds nothing, says that another run is active, and exits with an error.
- `gbrain advisor` now recommends `gbrain embed --stale` when pieces are missing, because `--all` pays for every page again.

<!-- behavior-change: embed_all_continues_13396 -->

If you ran `gbrain embed --all` on a brain with more than 100,000 pages, some pages may still have no embedding. `gbrain embed --stale --dry-run` counts them without paid calls, and `gbrain embed --stale` embeds only those.
