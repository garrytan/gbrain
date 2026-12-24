**The stable tag can move to v0.60.886.0: the `rust-next` workflow is back to that release's version for now.**

### For contributors
- The daily stable check moves the tag with GitHub's own Actions token, which can't move a tag to a workflow file that differs from the one on `master`. `rust-next.yml` changed right after v0.60.886.0. The new version of the file comes back once v0.60.886.0 is stable.
