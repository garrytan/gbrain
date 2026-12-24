<!-- readme-edit: benchmark rows name the search setup, tools and settings they were measured with -->
**Benchmark numbers in the README and proof page say how the test differed from a new install.**

### Documentation
- Where gbrain searched for an answer, it had paid embeddings and a reranker (except in the standing-question refresh), and the agent saw tools that `gbrain setup claude-code` doesn't list. A new install starts without the first two. The numbers don't change; how they look on a new install hasn't been measured.
- In the LongMemEval-S comparison gbrain used a reranker and plain Postgres didn't.
- The renamed-entities loss now leads with fact extraction off, gbrain's default (7.7 points behind). The 6.2 points shown before needed opt-in fact extraction.
- "Role-scoped permissions" is now "Private pages": the test shows that pages marked private stay hidden from other agents. It didn't test access by role or person.
