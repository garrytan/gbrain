<!-- behavior-change: saved_task_one_person_brain -->
**gbrain saves an active task on disk only for a brain that serves one person.**

### Changed
- `gbrain serve` saves the active task in its home folder only while it can confirm that the brain serves one person. Otherwise it saves nothing and removes a task it saved before. It checks each time it saves a task, and at every server start once the database is open.
- A one-person brain keeps its saved task across server restarts, as long as that brain still holds the task as active.
- Only a task of the brain's current owner is saved. `gbrain access owner set` and `gbrain access owner clear` remove the previous owner's saved task from the gbrain home they run in. In any other home it is removed at the next server start.
- A server opened on a mounted brain leaves the saved task of the home's own brain alone.
