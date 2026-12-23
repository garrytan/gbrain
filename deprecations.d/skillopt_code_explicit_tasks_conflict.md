---
surface: exit-code
name: explicit_tasks_conflict
replacement: nothing; the skill optimizer that returns it goes too
owner: garrytan
remove_after: 2027-01-12
---
Only `gbrain skillopt` and `run_skillopt` return `explicit_tasks_conflict`, and it goes away with them. A script that checks for it can drop the check then.
