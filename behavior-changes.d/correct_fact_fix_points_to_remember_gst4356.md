---
kind: fix
---
Fixed: when an agent calls correct to fix a fact (fact_id and corrected_fact) without the standing rule the user stated, the refusal now carries the remember call that replaces the fact (fact plus replaces), so the agent fixes the fact instead of retrying correct or inventing a rule. correct's tool text says rule is required and is the user's own words. entity called with name and an empty names list now returns the single card instead of refusing.
