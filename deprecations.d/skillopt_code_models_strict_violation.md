---
surface: exit-code
name: models_strict_violation
replacement: nothing; the skill optimizer that returns it goes too
owner: garrytan
remove_after: 2027-01-12
---
Only `gbrain skillopt` and `run_skillopt` return `models_strict_violation`, and it goes away with them. A script that checks for it can drop the check then.
