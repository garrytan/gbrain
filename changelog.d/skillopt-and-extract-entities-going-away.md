**SkillOpt and `extract_entities` go away on or after January 12, 2027; your agent can do both jobs, and the guides now say how.**

<!-- behavior-change: skillopt_and_extract_entities_going_away -->

### Deprecated
- **SkillOpt:** `gbrain skillopt`, the `run_skillopt` tool, the nightly `skillopt` step, the `skillopt` background job, the `skillopt.*` and `cycle.skillopt.*` settings and the `skill-optimizer` skill. Your skill files, benchmarks and `skillopt/` folders stay. Change any script or cron job that calls it before that date. Instead: [Improve a skill with your agent](docs/guides/skill-development.md#improve-a-skill-with-your-agent).
- **Guessing who deserves a page:** the `extract_entities` tool and `gbrain extract-entities`. Pages it made stay, and `extraction_pending` and `extraction_review` keep working. Instead: [Deciding who gets a page](docs/guides/entity-detection.md#deciding-who-gets-a-page).
- Both work as before until then. Each use says so with the `feature_going_away` notice (over MCP at most once a session).
