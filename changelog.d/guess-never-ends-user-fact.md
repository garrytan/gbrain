**What you told your agent stays saved when the agent later guesses something else.**

<!-- behavior-change: guess_never_ends_user_fact -->

### Fixed
- An agent's own conclusion (`inferred`), a tool's text (`tool_output`) or a save that doesn't say where it came from no longer replaces a note that is `user_said` or has no origin. Until now, a guess about a supplier's bank account or a price could end the note you had dictated. Both notes stay current, `recall` marks them as disagreeing, and the reply tells the agent so. On a brain without embeddings, `recall` doesn't mark them. An unmarked save still replaces a note it names with `replaces`.
- An agent that updates a fact without saying who said it now leaves two current facts. For what you said yourself it should pass `content_origin: user_said`, or name the old fact with `replaces`.
- Your own correction (`user_said`) still replaces the old value at once. It now also ends a guess that stood beside it, and works when an agent had already saved the same value as a guess.
- The same rule holds for facts taken from mail, for a page write marked as a guess that changes the `## Facts` table, for the nightly consolidation, and for the "corrected by" label in search.
