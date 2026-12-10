---
kind: default
---
gbrain remote ping now performs a read-only whoami connectivity check by default so it succeeds on read-only grants and repo-less brains; pass --sync to queue a remote sync job on admin git-backed hosts. Remote submit_job calls clamp queue to default and priority to 10 so remote callers cannot target unserviced queues or preempt host priority-0 maintenance, capability discovery excludes uncallable cliOnly operations across OAuth and legacy tokens, and host-only thin-client commands emit structured Agent Operator v1 requires_local_engine refusals.
