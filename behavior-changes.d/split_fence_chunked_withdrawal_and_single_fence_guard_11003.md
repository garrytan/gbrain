---
kind: fix
---
Withdrawal and purge discovery now verify facts fences larger than 16,384 rows (or 8 MiB of rows) in bounded batches instead of refusing withdrawal_capacity with reason split_fence_rows and asking you to split a page into multiple facts fences. Each page section keeps a single canonical facts fence, and if a stored page already holds repeated facts fence markers in one section, extract_facts and fence generation publication now hold with FACTS_FENCE_REPEATED_MARKER instead of silently expiring rows from the second fence, while remote put_page preserves private rows across stored blocks. If a single facts fence exceeds the 24 MiB single-fence read limit, copy older facts onto a separate page and verify them there before removing them from the original page.
