**`gbrain sync` now names a committed file whose name has no letter or digit (such as `🎉.md`) instead of skipping it without a word.**

### Fixed
- Managed Git sync dropped a Markdown file whose name gives an empty page slug: the run exited 0, `sources status` showed nothing pending, and the page never appeared. The file is now listed as `Refused invalid_params: <path> has no letter or digit to build a page slug from; sync skipped it.` with a rename hint, through the same per-file refusal lines sync already prints. The rest of the sync is unchanged.
