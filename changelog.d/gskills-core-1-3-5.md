**Asking whether your scheduled jobs run now brings up a skill, and "follow through on that item now" no longer suggests an unrelated one.**

### Fixed

- GBrain's skill suggestions use `@gskills/core` 1.3.5 instead of 1.3.4. "Are my scheduled jobs running?" was taken for a question about the agent's own progress and got no suggestion. "Follow through on that item now", with nothing before it, could suggest two unrelated skills from the GSkills set; it now suggests none.
