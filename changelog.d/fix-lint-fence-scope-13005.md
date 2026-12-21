---
important: data-loss
---
<!-- behavior-change: lint_fence_preservation_and_classic_scope_13005 -->
**Stop default-ON `lint --fix` from deleting closing Markdown code fences, collapsing blank lines inside code blocks, miscounting unfixable frontmatter issues, or rewriting out-of-scope files on classic brains.**

### Fixed
- Restricted whole-document Markdown wrapper fence detection and unwrapping in `src/commands/lint.ts` and `src/commands/lint-fences.ts` (`lintContent` / `fixContent`) to balanced CommonMark outer wrappers that open the document and remain open through the final closing fence (supporting CRLF, 4+ backticks, and tilde fences), preventing `fixContent` from deleting the closing fence of a normal trailing code block, unwrapping across two separate code blocks, or collapsing blank lines inside fenced code blocks. Reported by @DaCal90 (#13005).
- Separated frontmatter validation rules (`frontmatter-missing-close`, `frontmatter-null-bytes`, `frontmatter-nested-quotes`) from `lint --fix` fixability so frontmatter-only pages are no longer routed into `fixContent`, mutated, committed, or falsely counted toward `total_fixed`, and mixed pages count only the `llm-preamble` / `code-fence-wrap` fixes actually applied.
- Extended sync-scope filtering (`sync.exclude`, source `strategy` including `--strategy code`, `sync.metafile_pages`, reserved `skills/` paths, `.gitignore` including global `core.excludesFile`, and Git submodules) across classic brains (including legacy `sync.repo_path`), managed brains, cycle runs, and Minion `lint`/`lint-fix` handlers while keeping explicit single-file targets lintable and hardening Git listing calls with `HARDENED_GIT_ARGS`.
- Hardened managed `lint --fix` under `sync.write_through=false` to run `fileMatchesSnapshot` unconditionally (refusing stale disk bytes with `file_database_drift`), reject interior symlinked directories and cross-source targets, and avoid initializing missing PGLite clusters during `resolveLintContentSanity`.
