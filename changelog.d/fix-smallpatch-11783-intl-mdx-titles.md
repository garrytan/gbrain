**Fallback titles built from file names now capitalize Unicode words cleanly and strip `.mdx` extensions.**

### Fixed
- Pages without a frontmatter title or `# Heading` derive their title from the file name. Accented and non-Latin file names such as `über-cool.md`, `résumé-draft.md`, and decomposed macOS Unicode names now capitalize each word start instead of capitalizing mid-word letters after accents or combining marks, and `.mdx` extensions are stripped case-insensitively alongside `.md` (#11783, contributed by @Barack-zero-to-one).
