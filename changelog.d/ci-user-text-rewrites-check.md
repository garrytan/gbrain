### For contributors
- A new build check, `bun run check:user-text-rewrites`, fails when new code rewrites a file a person also edits without the shared exact reader, or erases a page instead of hiding it. Existing places are listed with a reason in `scripts/user-text-rewrites-baseline.tsv`, and that list can only shrink. Part of #13615.
