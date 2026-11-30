**`gbrain onboard --propose` retries a partial history import with the window and folder you agreed to, and counts a conversation as imported only when all its days are in.**

### Fixed
- When a history import you agreed to with `--history-decision` stops partway, the retry command it prints now uses that decision's own `--days` and `--history-dir`, not the defaults of the run that carried it out.
- A conversation that spans several days counts as imported only once every one of its days in the window is archived. Before, one written day was enough, so a run that left an older day for later reported `done` instead of `partial`. The same check applies to `gbrain setup`'s history import.
- A managed Google sync that finds the source's lock held reports `sync_running` and is skipped, instead of failing the Google stage.
- `gbrain propose accept <signal> --expect <signal>@<list>` is refused with `propose_list_changed` when the named list does not include that signal. Before, it recorded the job as found now.
