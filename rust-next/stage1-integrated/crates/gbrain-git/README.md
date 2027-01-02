# gbrain-git

Brings confirmed saves into a source's Git repository, and says what Git has that the store doesn't. It knows paths and bytes, and nothing about pages, facts or who may read them. Opt-in and not used by anything yet.

| File | What it does |
|---|---|
| `pass.rs` | One pass: everything that waits and can go to Git goes there, in one commit unless a file has two versions |
| `files.rs` | Changes files that a person may be editing. The old and the new one swap places in one step, so an edit made just then isn't lost |
| `repo.rs` | Commits, the index, the branch, what changed since a commit, and pushing |
| `run.rs` | Runs `git`, 2.40 or newer, with everything it writes on disk before it answers. A folder or commit that can't be read is an error, and not a file that is gone |

**In which order:** the commits are made on no branch, then the files are swapped, then the index and the branch together. A crash in between leaves files that the next pass knows as its own.

**What a person notices:**
- What he has staged or edited is never committed for him and never overwritten. Saves to such a file wait.
- If he saves a file while a pass replaces it, his edit goes back into its place, also if his editor writes into the file itself and isn't done yet. If the file has been saved again by then, by him or by the next pass, the newer text stays in it and his edit is in `.git/gbrain/kept`.
- `git add` and `git commit` work while a pass runs. Git's index is locked only for the swap, and a lock of his own is waited for.
- While he writes a commit's message, saves wait. Git would refuse his commit if the branch had moved meanwhile. If he gives up, nobody can tell, so they wait for up to ten minutes. They are confirmed and readable all that time.
- New files that the repository ignores wait until he commits them, and so do files with a filter in `.gitattributes`.
- A save is in Git only if Git's own merge finds nothing of it that is still missing. If it can't be told, the save is held and nothing is dropped.
- Hooks for commits don't run (`Repo::skipped_hooks` names them). `pre-push` does, and can refuse.
- On a Mac, Git shows a file as new if its name has a letter and its accent as two characters. The file is in Git, and `git add -A` would add it again under the composed name.

| Test | What it does | More of it |
|---|---|---|
| `saves` | What a pass does to a repository, and what it leaves alone | |
| `kills` | The process dies at every step | `TWICE=1` also at every step after the restart |
| `race` | A person edits and commits the same files as fast as he can while the process is killed with every Git it started | `SECONDS=300` |
