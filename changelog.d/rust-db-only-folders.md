---
important: data-loss
---
**On the opt-in Rust engine, a folder you add to `db_only` in `gbrain.yml` after the move stays out of Git, as on the other engines.**

### Fixed
- **Pages in a folder that `gbrain.yml` names under `db_only` only after `gbrain engine move` are no longer committed or pushed.** The Rust engine knew only the folders that were listed when the brain moved. Now it reads the file for every save and before every commit, also while it runs. A change of a page that Git has already stays in the brain too, and a page stays when you take its file out of Git, also with tens of thousands of others or in a history that was written anew. What you delete or purge with gbrain is gone, also in another brain that follows the same repository.
- While `gbrain.yml` can't be read clearly, that source's saves are kept in the brain and wait, instead of going to Git, and `gbrain doctor` names the reason.
- **The first start of a newer Rust engine no longer puts back an older text of a page.** A brain that was moved with `--where-different page` before 0.60.897.0 still had the copied text of such a page waiting after it was committed, and the next start committed it once more: lines you had taken out since came back.
- On the Rust engine, an open page that is kept out of Git can be deleted and made again, and a private one there can be opened.
- `js-yaml` is 4.3.3, which repairs [GHSA-2xrw-5p2q-h55j](https://github.com/advisories/GHSA-2xrw-5p2q-h55j).
