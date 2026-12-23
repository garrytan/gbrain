**The refusal text for a label edit moved to its own file; nothing behaves differently.**

### Changed
- `labelEditRefused` moved from `page-prepare.ts` to `label-edit.ts` unchanged. `page-prepare.ts` was exactly at its 1,500-line limit, so any change that added a line there failed the size check, also when the change itself was within the limit.
