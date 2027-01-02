**Forgetting a fact takes its repetitions along.**

### Fixed
- When an agent repeats a fact you already have, GBrain saves the repetition with a question to you. Forgetting the fact now
  ends that repetition and its question too, and a purge removes its line from the page. Neither comes back with an edit, a
  nightly run or a sync. A fact in the same words that you told for everyone stays until you forget that one.
- If you forgot such a fact before this version, forgetting it once more takes what is left of the repetition.
- Known, as before: when somebody told the same words for everyone about a bare name that has no page, or the line still has an old
  page name of the person, a purge leaves the repetition's line in the page. Remove that line by hand.
