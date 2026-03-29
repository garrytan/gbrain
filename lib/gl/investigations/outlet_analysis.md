# Outlet Analysis

Analyze a news outlet's coverage patterns, writer quality, and bias trends.

## Steps

1. **Get outlet overview:** `bin/gl call outlet_profile '{"publication": "<slug>"}'`
2. **Find problematic articles:** `bin/gl call search_articles '{"publication": "<slug>", "min_quality": 0, "limit": 50}'` — sort by lowest quality
3. **Profile top writers:** For each writer in the rankings, run `bin/gl call writer_profile '{"name": "<name>", "publication": "<slug>"}'`
4. **Fact-check flagged articles:** For articles with high violation counts, run `bin/gl call fact_check_article '{"url": "<url>"}'`
5. **Cross-reference with RAG:** `bin/gl call search_knowledge '{"query": "<outlet name> coverage patterns"}'`
6. **Roll up findings:** Synthesize patterns across writers — shared violations, topic blind spots, sourcing gaps
