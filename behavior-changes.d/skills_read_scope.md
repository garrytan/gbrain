---
kind: add
---
A connection can now be granted published skills and nothing else. The new skills-reader client profile grants the new skills_read scope: it opens list_skills, get_skill and get_skill_asset in the granted sources with schema_version 2 and the current revision named exactly, and every other tool answers scope_insufficient. It is off by default: a skills_read connection sees no skill and no skill tool until the brain owner sets mcp.skills_only_access to true, with mcp.publish_skills on as well. list_skills takes if_view_token to skip an unchanged catalog, get_skill takes expected_content_digest, and get_skill_asset takes expected_sha256; each is optional, and existing connections keep the access they had.
