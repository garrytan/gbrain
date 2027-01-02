---
surface: exit-code
name: benchmark_rule_check_bad_arg
replacement: nothing; the skill optimizer that returns it goes too
owner: garrytan
remove_after: 2027-01-12
---
Only `gbrain skillopt` and `run_skillopt` return `benchmark_rule_check_bad_arg`, and it goes away with them. A script that checks for it can drop the check then.
