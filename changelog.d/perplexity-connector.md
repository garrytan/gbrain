**Perplexity threads can now be brought in, with every source an answer cites: by a connector like the ones for ChatGPT and Claude, or from your own browser.**

### Added
- `gbrain connectors auth perplexity --cookie -` and `gbrain connectors sync perplexity`: a preview, a sample, your whole library, and a daily sync if you turn it on. Perplexity's terms don't allow automatic reading, so this is your decision, and GBrain says so before you sign in. It was written from what public tools show of Perplexity's answers, and has not been tried on a live account.
- The Perplexity sign-in is only saved encrypted. Without `gbrain custody` nothing is saved, and GBrain says what to do.
- Each answer is followed by its sources with their links. The page keeps the thread's link and its Space.
- Pages another program made from Perplexity threads are recognised by either form of the thread's link. A page that has the answers but not the sources stays as it is, and GBrain saves the sources on a page of its own.
- `gbrain transcripts ingest` reads Perplexity threads saved from your browser. The [guide](docs/guides/chat-connectors.md#perplexity) has the script.

### Fixed
- After an import in the web admin, the command that saves conversations of an archived source again now names the service and the source, so it runs as shown. Contributed by @DaCal90.
- Stop, refused because the import was started in a terminal, no longer suggests Stop as the way out. Contributed by @DaCal90.
