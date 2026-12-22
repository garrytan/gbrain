---
important: data-loss
---
**Accepting or undoing a "this fact replaces that one" proposal no longer changes a fact that moved to another person or source, or became more visible, in the meantime.**

### Fixed
- `gbrain decide proposals accept` and `undo`, and the owner's accept of a contested fact (`gbrain trust confirm`), check both facts again under lock in the transaction that changes them, on managed and unmanaged brains. If a fact's person, source, visibility, dates, page, row or provenance changed after the proposal was checked, or a fact ended meanwhile, you get "The proposal or its facts changed during preparation" and nothing is written. Before, the old fact could be ended and linked to a fact it no longer belonged with (#12003).
- `undo` also refuses when a fact moved to another person, source or page, or changed visibility, after the accept, prints both facts as they are now, and says how to save the old one again. Moving both facts to one new person, as renaming their page does, does not block it for a fact that is only in the database. Proposals accepted before this release can still be undone unless that could bring back a fact that now belongs to someone else or became more visible.
- If you confirm the old fact while an accept is being prepared or queued, a less trusted fact no longer replaces it without asking you. The accept changes nothing and says `confirmation_required`, and running it again shows the current trust levels to confirm.
- The commands `gbrain decide proposals` prints for a proposal now name the brain, so running one acts on the brain it came from. The advice after a refused undo saves a fact again as private, so following it doesn't share a private one.
- On a managed brain, accepting a proposal whose fact was deleted marks it `stale` instead of refusing every time.
- Two actions on the same facts in opposite roles no longer deadlock on Postgres. If an accept or undo still meets a deadlock with another command, the message says nothing changed and to run it again.

Contributed by @Masashi-Ono0611.
