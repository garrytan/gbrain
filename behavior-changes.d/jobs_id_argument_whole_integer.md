---
kind: breaking
exception: data-loss
---
`gbrain jobs delete`, `jobs cancel`, `jobs retry`, `jobs get` and `agent logs` refuse a job id that is not a positive integer written in full. They used to read the leading digits, so `gbrain jobs delete 9b1deb4d-...` deleted job 9 and `gbrain jobs cancel 12,34` cancelled job 12. A script that passes one id per command is unaffected; one that passes a list runs the command once per id.
