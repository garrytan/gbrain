**A federated `think` keeps the takes of two sources that share a slug and cites each take with its own source.**

### Fixed
- Takes of two pages with the same slug in two sources can share `slug#row`, and the keyword and vector take streams were fused on that pair, so one of the two takes never reached the prompt. A take citation also took the source of a same-slug gathered page, or none when the take's page was not gathered. Takes are now fused on their id, a take citation carries the source of the gathered take it names, and two gathered takes with the same `slug#row` warn `CITATION_SOURCE_AMBIGUOUS`.
