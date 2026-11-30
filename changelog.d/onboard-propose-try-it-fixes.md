**The first job gbrain propose hands you now works in a plain terminal and names the skill the listing recommended.**

### Fixed
- `gbrain skillify scaffold <name> --description "..." --dry-run` outside an agent, where no skills folder is known, no longer stops with `skill_save_dir_unresolved`. It lists the files it would write under `<skills folder>`, says how to name a folder, and exits 0; `--json` reports `skillsDir: null` and `folder_unresolved`. A scaffold that writes still needs a folder.
- `gbrain propose accept` (and `propose_decide`) names the installed skill the listing named for the job in the first-unit brief (`brief.skill`, printed as "Do it with: skill ..."), and its heading now says only the acceptance was saved and no work has started, instead of "accepting sent, wrote and changed nothing".
- The brief marks a command that holds placeholders, such as the `repeat_task` scaffold command, as "Command (replace each <...> first)", so it is not pasted into a shell as is.
- The job proposals guide gives the full `gbrain skills index build` command (it needs `--catalog`) for rebuilding the skill index after adding `gbrain_jobs`.

<!-- behavior-change: skillify_dry_run_no_folder_gst4184 -->
