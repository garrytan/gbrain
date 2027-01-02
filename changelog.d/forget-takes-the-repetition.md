**Forgetting a fact takes its repetitions along.**

### Fixed
- When an agent repeats a fact you already have, GBrain saves the repetition with a question to you. Forgetting the fact now
  ends that repetition and its question too, and a purge removes its line from the page. Neither comes back with an edit, a
  nightly run, a sync or a new brain from the same folder. A fact in the same words that you told for everyone stays until you
  forget that one.
- If you forgot such a fact before this version, forgetting it once more takes what is left of the repetition.
- Such a repetition stays as it was saved when its page is deleted and restored, when a new brain reads the folder, and when an
  agent repeats a line that GBrain hasn't read from the page yet. If you open it and later set its row to private, it closes;
  before, the save could fail. Contributed by @DaCal90.
- `remember` now refuses words you took back also when they are told of somebody without a page. Before, it answered `inserted`
  for a fact that was gone at once. Tell it in new words instead.
- On the Rust engine, a fact stays forgotten while its page waits to be merged because somebody changed something else in it.
  Contributed by @DaCal90.
- Known: if you delete the row of a repetition you had opened, `recall` gives the fact until you answer the question you then
  get. After an import, a repetition is kept private without a question. As before, when somebody told the same words for
  everyone about a bare name that has no page, or the line still has an old page name of the person, a purge leaves the
  repetition's line in the page. Remove that line by hand. The purge of such a
  repetition can also remove an old, ended line in the same words about a name without a page; the dry run lists it.
