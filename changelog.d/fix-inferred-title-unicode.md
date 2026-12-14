**A page titled from its file name now capitalizes accented words correctly and drops a `.mdx` extension.**

### Fixed
- A page with no frontmatter title and no `# Heading` takes its title from the file name. `über-cool.md` was titled "üBer Cool" and `élodie-example.md` "éLodie Example", because only ASCII letters counted as the start of a word; `foo-bar.mdx`, which sync imports, was titled "Foo Bar.Mdx". The first letter of each word is now capitalized for any alphabet, and `.mdx` is stripped like `.md`. ASCII names are titled exactly as before.
