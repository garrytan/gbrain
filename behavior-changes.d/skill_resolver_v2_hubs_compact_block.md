---
kind: fix
---
The skill resolver now uses ranker v2 (tokenizer gbrain-skill-lex-v2), indexes bounded symlink-confined references/*.md files inside skill folders, lifts per-skill bounds to 12 KB bodies and 256 triggers/routing rows, indexes triggers and routing rows in both D and T catalog variants with sub-linear long-field length dampening, and compacts OpenClaw <relevant_skills> blocks to stay within 150 tokens for 3-skill suggestions while keeping full loadable paths and untrusted-data framing. Existing v1 skill indexes are flagged as ranker_changed (skill_index_incompatible) and rebuild automatically on the hook lane and OpenClaw worker, or on demand with gbrain skills index build.
