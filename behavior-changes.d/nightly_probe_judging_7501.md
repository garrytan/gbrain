---
kind: fix
---
The nightly quality probe grades answers the way they were asked. Its judges now see the date each question was asked, so a relative date such as last month is checked against that day instead of today. A short clause that an answer needs, such as the date it is anchored to, no longer counts as padding. Nightly question 5 now uses the label harbor-city-example instead of a name that read as an unfilled placeholder, so the probe's fixture hash changes once. A probe that failed correct answers on these points can now pass; doctor's nightly_quality_probe_health reads the next run as usual.
