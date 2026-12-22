---
kind: add
---
A connection can now be granted published skills and nothing else. The new skills-reader client profile grants the new skills_read scope: it opens list_skills, get_skill and get_skill_asset in the granted sources with schema_version 2 and the current revision named exactly, and every other tool answers scope_insufficient. The brain owner must still turn on mcp.publish_skills. list_skills takes if_view_token to skip an unchanged catalog, get_skill takes expected_content_digest, and get_skill_asset takes expected_sha256; each is optional, and existing connections keep the access they had.
